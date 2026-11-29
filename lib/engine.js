/**
 * The sync engine: one place that decides what a push and a pull would do,
 * executes them, and keeps a durable last-sync record so "what changed since I
 * last synced" has an answer that survives a restart.
 *
 * Design decisions worth stating, because they are the ones users feel:
 *
 * - **Push is additive and idempotent.** A file whose content hash already
 *   matches the vault manifest is skipped, so pushing twice uploads nothing.
 * - **Pull never clobbers a live session.** Writing a log under a session the
 *   Host currently holds open would race the writer, so a live session is staged
 *   and reported instead of installed.
 * - **Append-only history is resolved by length.** Two copies of one session are
 *   a prefix and a longer prefix; the longer one wins without a prompt, and only
 *   a genuinely divergent log becomes a conflict.
 * - **Every overwrite is backed up first.** Pull takes a copy into
 *   `storages/qiniu-sync/backups/` before replacing any existing file.
 *
 * @module dsh-qiniu-sync/engine
 */

import { copyFile, readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { layout, toForwardSlashes } from './paths.js'
import {
  compareSessionLogs,
  collectVault,
  decryptBytes,
  encryptBytes,
  mergeWorkspaceRegistry,
  parseManifest,
  readWorkspaceDocument,
  remoteSessionHeader,
  scanLocalSessions,
  sessionInstallProject,
  skillRoots,
} from './vault.js'
import { decodeLog, parseHeader } from './session-log.js'
import { MANIFEST_PATH } from './s3.js'
import { contentId, ensureDir, exists, nowIso, readJson, remove, token, walk, writeFileAtomic, writeJsonAtomic } from './util.js'

/** Vault-relative path of the manifest. */
const MANIFEST = MANIFEST_PATH

/** Default preferences; every field is user-editable in Settings. */
export const DEFAULT_PREFERENCES = {
  endpoint: '',
  region: 'cn-east-1',
  bucket: '',
  prefix: 'dsh-qiniu-sync/',
  pathStyle: true,
  autoPullOnStart: true,
  autoPushOnIdle: false,
  sections: {
    sessions: true,
    skills: true,
    workspaces: true,
    presets: true,
    plugins: true,
    files: false,
    prompt: false,
    credentials: false,
    attachments: false,
  },
  /** Directories whose files are archived under files/<device>/… */
  fileRoots: [],
  /**
   * Path mapping between the cloud's canonical workspace paths and this
   * machine's: {from: '<原机器路径>', to: '<本机路径>'}. Empty means every
   * path is used as-is.
   */
  pathMap: [],
  keepBackups: 10,
  deviceLabel: '',
  /** Scheduled background sync: off by default, opt-in per device. */
  schedule: {
    enabled: false,
    /**
     * How the next run is chosen. `interval` is a plain timer; `daily` targets a
     * wall-clock time, which is what "凌晨两点跑一次" actually means — an interval
     * anchored to whenever the app happened to start drifts a little every launch.
     */
    kind: 'daily',
    intervalMinutes: 30,
    dailyTime: '02:00',
    /** IANA zone for dailyTime; an empty string means this machine's zone. */
    timeZone: '',
    catchUp: true,
    mode: 'push',
    onlyWhenIdle: true,
  },
  lastSyncAt: null,
  lastCommit: null,
  lastDirection: null,
}

/**
 * Merge a stored document over the defaults.
 *
 * Extracted because both `load()` and `save()` need the identical result: two
 * merge expressions that drift apart are how a partial write starts erasing a
 * configured value.
 * @param {unknown} stored parsed file contents, possibly undefined
 * @param {object} fallback value to keep when the file has no such field
 */
function mergePreferences(stored, fallback = DEFAULT_PREFERENCES) {
  if (stored === undefined || stored === null || typeof stored !== 'object' || Array.isArray(stored)) {
    return {
      ...DEFAULT_PREFERENCES,
      ...fallback,
      sections: { ...DEFAULT_PREFERENCES.sections, ...(fallback.sections ?? {}) },
      schedule: { ...DEFAULT_PREFERENCES.schedule, ...(fallback.schedule ?? {}) },
    }
  }
  return {
    ...DEFAULT_PREFERENCES,
    ...fallback,
    ...stored,
    sections: { ...DEFAULT_PREFERENCES.sections, ...(fallback.sections ?? {}), ...(stored.sections ?? {}) },
    schedule: { ...DEFAULT_PREFERENCES.schedule, ...(fallback.schedule ?? {}), ...(stored.schedule ?? {}) },
  }
}

/**
 * Durable preferences + last-sync record, separate from the plugin's Config so
 * the save path never has to rewrite the profile patch.
 */
export class PreferencesStore {
  constructor(paths, log) {
    this.paths = paths
    this.log = log ?? (() => {})
    this.value = { ...DEFAULT_PREFERENCES }
    this.listeners = new Set()
    /**
     * Serializes every load and save. Both operations read the file and then
     * assign derived state, so letting them interleave means one publishes a
     * document computed from bytes the other already replaced.
     */
    this.chain = Promise.resolve()
    this.ticket = 0
  }

  /**
   * Observe committed saves.
   *
   * The timer needs this: a user who changes the interval in Settings must not
   * wait out the previous interval before the new one applies.
   * @param {() => void} listener
   * @returns {() => void}
   */
  subscribe(listener) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Run one operation after every previously queued one has settled. */
  enqueue(operation) {
    const run = this.chain.then(operation, operation)
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  load() {
    return this.enqueue(async () => {
      const stored = await readJson(this.paths.preferencesFile)
      this.loaded = true
      this.value = mergePreferences(stored, this.value)
      return this.value
    })
  }

  /**
   * Commit a partial patch.
   *
   * The base is read from DISK, not memory: a `save()` can arrive before the
   * first `load()` ever completed, and merging into the in-memory default would
   * then write a document whose unmentioned fields are defaults.
   */
  save(patch) {
    return this.enqueue(async () => {
      this.ticket += 1
      const onDisk = await readJson(this.paths.preferencesFile)
      const base = mergePreferences(onDisk, this.value)
      const next = {
        ...base,
        ...patch,
        sections: { ...base.sections, ...(patch?.sections ?? {}) },
        schedule: { ...base.schedule, ...(patch?.schedule ?? {}) },
      }
      this.value = next
      this.loaded = true
      await writeJsonAtomic(this.paths.preferencesFile, next, 0o600)
      const saved = { ...next, sections: { ...next.sections }, schedule: { ...next.schedule } }
      for (const listener of [...this.listeners]) {
        try {
          listener(saved)
        } catch (error) {
          this.log(`偏好变更监听失败：${error?.message ?? error}`)
        }
      }
      return saved
    })
  }
}

/** A device identity that is stable per install but never a hardware fingerprint. */
export async function ensureDevice(paths) {
  const stored = await readJson(paths.deviceFile)
  if (stored?.id !== undefined) return stored
  const device = { id: token(8), createdAt: nowIso(), host: process.env.DSH_DEVICE_LABEL ?? '' }
  await writeJsonAtomic(paths.deviceFile, device, 0o600)
  return device
}

/** Human summary of a session for the UI table. */
function describeSession(session) {
  return {
    id: session.header?.id ?? session.dir,
    title: session.header?.title ?? session.header?.agentPreset ?? session.dir,
    cwd: session.header?.cwd ?? '',
    project: session.project,
    dir: session.dir,
    events: session.eventCount,
    lastSeq: session.lastSeq,
    lastTime: session.lastTime,
    size: session.size,
    path: session.relative,
  }
}

/**
 * Build the diff between this device and the vault.
 *
 * Pure reading: it fetches the manifest and the session artifacts it needs,
 * performs no writes, and reports counts so a caller can decide before acting.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function planSync(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const vault = options.vault
  const state = await vault.headTree()
  const manifestBytes = state.entries.has(MANIFEST) ? await vault.blob(state.entries.get(MANIFEST)) : undefined
  const manifest = manifestBytes === undefined ? undefined : parseManifest(manifestBytes)
  const local = await scanLocalSessions({ home: paths.home })
  const remoteBySession = new Map()
  for (const entry of manifest?.sessions ?? []) {
    remoteBySession.set(entry.id, entry)
  }
  const localById = new Map()
  for (const session of local.sessions) {
    if (session.header?.id !== undefined) localById.set(session.header.id, session)
  }

  const pull = []
  const push = []
  const conflicts = []

  for (const [id, remote] of remoteBySession) {
    const mine = localById.get(id)
    if (mine === undefined) {
      pull.push({ id, kind: 'new', remote: { events: remote.events, cwd: remote.cwd, lastTime: remote.lastTime, size: remote.size, path: remote.file } })
      continue
    }
    if (remote.sha256 === mine.hash) continue
    const remoteBytes = await vault.blob(state.entries.get(remote.file))
    const verdict = compareSessionLogs(mine.bytes, remoteBytes, remote.file.endsWith('.zstd') ? 'zstd' : 'none')
    if (verdict === 'remote-superset') {
      pull.push({ id, kind: 'ahead', remote: { events: remote.events, localEvents: mine.eventCount, lastTime: remote.lastTime, path: remote.file } })
    } else if (verdict === 'local-superset') {
      push.push({ id, kind: 'ahead', localEvents: mine.eventCount, remoteEvents: remote.events, path: mine.relative })
    } else if (verdict === 'divergent') {
      conflicts.push({
        id,
        kind: 'session-divergent',
        localEvents: mine.eventCount,
        remoteEvents: remote.events,
        localTime: mine.lastTime,
        remoteTime: remote.lastTime,
        localPath: `sessions/${mine.relative}`,
        remotePath: remote.file,
      })
    }
  }

  for (const [id, mine] of localById) {
    if (remoteBySession.has(id)) continue
    push.push({ id, kind: 'new', localEvents: mine.eventCount, localTime: mine.lastTime, path: mine.relative })
  }

  // Non-session sections are compared as whole documents: they are small, and a
  // field-level merge would invent policy the Host itself does not have.
  const document = (await readWorkspaceDocument(paths))?.document
  const otherSections = []
  const remoteBySection = new Map()
  for (const path of state.entries.keys()) {
    if (path === MANIFEST || path.startsWith('sessions/')) continue
    const section = path.split('/')[0]
    remoteBySection.set(section, (remoteBySection.get(section) ?? 0) + 1)
  }
  const localBySection = await countLocalSections(paths, document, options.config)
  for (const section of new Set([...remoteBySection.keys(), ...localBySection.keys()])) {
    otherSections.push({ section, local: localBySection.get(section) ?? 0, remote: remoteBySection.get(section) ?? 0 })
  }

  const counts = {
    pullNew: pull.filter((item) => item.kind === 'new').length,
    pullAhead: pull.filter((item) => item.kind === 'ahead').length,
    pushNew: push.filter((item) => item.kind === 'new').length,
    pushAhead: push.filter((item) => item.kind === 'ahead').length,
    conflicts: conflicts.length,
    localSessions: local.sessions.length,
    remoteSessions: (manifest?.sessions ?? []).length,
  }
  return {
    vault: {
      manifest: manifest === undefined
        ? null
        : {
            pushedAt: manifest.pushedAt,
            device: manifest.device,
            counts: manifest.counts,
            sections: manifest.sections,
            files: Array.isArray(manifest.files) ? manifest.files.length : 0,
          },
      commit: state.commit,
      branch: vault.branch,
      repo: vault.repo,
    },
    local: { root: paths.sessionsRoot, sessions: local.sessions.length },
    pull,
    push,
    conflicts,
    otherSections,
    counts,
    checkedAt: nowIso(),
  }
}

/** Local item count per vault section, for the "同步内容" panel. */
export async function countLocalSections(paths, document, config = {}) {
  const out = new Map()
  if (await exists(paths.workspaceFile)) {
    out.set('storages', Object.keys((await readWorkspaceDocument(paths))?.document?.tables?.workspaces ?? {}).length)
  }
  for (const root of skillRoots(paths, document, config?.pathMap)) {
    if (root.label !== 'user' && root.label !== 'agents') continue
    const listed = await walk(root.dir, { maxFiles: 400 })
    out.set('skills', (out.get('skills') ?? 0) + listed.length)
  }
  const presets = await walk(paths.presets, { maxFiles: 400 })
  if (presets.length > 0) out.set('presets', presets.length)
  let profileFiles = 0
  for (const name of ['package.json', 'cordis.patch.yml']) {
    if (await exists(join(paths.profileDir, name))) profileFiles += 1
  }
  if (profileFiles > 0) out.set('profile', profileFiles)
  if (await exists(join(paths.home, 'prompt-inject.md'))) out.set('customization', 1)
  if (await exists(paths.credentials)) out.set('credentials', 1)
  const attachments = await walk(paths.attachments, { maxFiles: 1000 })
  if (attachments.length > 0) out.set('attachments', attachments.length)
  const roots = Array.isArray(config?.fileRoots) ? config.fileRoots : []
  if (roots.length > 0) {
    let total = 0
    for (const root of roots) {
      if (typeof root?.path !== 'string') continue
      total += (await walk(root.path, { maxFiles: 500, skip: (relative, entry) => entry?.isDirectory?.() === true && /^(node_modules|\.git|dist|build|out|\.next|\.venv|__pycache__)$/.test(entry.name) })).length
    }
    out.set('files', total)
  }
  return out
}

/**
 * Push this device's selected sections to the vault.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function pushNow(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const device = await ensureDevice(paths)
  const sections = { sections: options.config?.sections, fileRoots: options.config?.fileRoots, pathMap: options.config?.pathMap }
  const previous = await readRemoteManifest(options.vault)

  /**
   * Is this push a real no-op? The manifest carries a timestamp, so it differs
   * from the stored one on every call. Deciding "nothing changed" has to ignore
   * the manifest and compare the payload hashes against the vault manifest;
   * otherwise every push — including an automatic one after a restart that
   * changed nothing — would upload and make "did my second device pick anything
   * up?" impossible to read from the log.
   */
  const collect = (pushedAt) =>
    collectVault({
      config: sections,
      device: { ...device, label: options.deviceLabel ?? device.id },
      home: paths.home,
      profile: paths.profile,
      ...(pushedAt === undefined ? {} : { pushedAt }),
      encryptor: options.passphrase === undefined ? undefined : (plaintext) => encryptBytes(plaintext, options.passphrase),
    })

  const draft = await collect(previous.manifest?.pushedAt)
  const head = await options.vault.headTree()
  const changes = []
  for (const [path, bytes] of draft.files) {
    if (path === MANIFEST) continue
    if (head.entries.get(path) !== contentId(bytes)) changes.push(path)
  }
  const payloadWouldChange = changes.length > 0

  if (options.dryRun === true) {
    return {
      dryRun: true,
      files: draft.files.size,
      manifest: draft.manifest,
      warnings: draft.warnings,
      planned: [...draft.files.keys()].slice(0, 200),
      wouldChange: payloadWouldChange,
      changes: changes.slice(0, 200),
    }
  }
  if (!payloadWouldChange) {
    return {
      commit: head.commit ?? null,
      written: [],
      skipped: [...draft.files.keys()],
      removed: [],
      manifest: draft.manifest,
      warnings: draft.warnings,
      sections: draft.manifest.sections,
      noChanges: true,
    }
  }

  const { files, manifest, warnings } = await collect()
  const message = options.message ?? `sync: push from ${device.id} (${manifest.counts.sessions ?? 0} sessions)`
  const result = await options.vault.pushFiles(files, message)
  return { ...result, manifest, warnings, sections: manifest.sections, noChanges: result.written.length === 0 }
}

/**
 * One file write destination for a pulled vault path, with the guards a pull
 * needs: never overwrite a live session, always back up what it replaces.
 */
async function installPath(paths, vaultPath, bytes, options) {
  if (vaultPath === MANIFEST) return { status: 'skipped', reason: 'manifest is local-only' }
  if (vaultPath.startsWith('sessions/')) {
    const parsed = parseSessionPath(paths, vaultPath)
    if (parsed === undefined) return { status: 'skipped', reason: 'unrecognized session path' }
    if (options.liveSessionIds?.has(parsed.id) === true) {
      const staged = join(paths.stagingDir, parsed.id, parsed.fileName)
      await writeFileAtomic(staged, bytes, 0o600)
      return { status: 'staged', reason: '该会话正在本机运行，已写入暂存目录，关闭会话后重新拉取即可安装', staged }
    }
    // Which local workspace directory this session belongs in. Without a path
    // map this is exactly the directory it was filed under in the vault; with
    // one, the session lands under the mapped local workspace so the sidebar
    // lists it there.
    const project = options.pathMap?.length > 0
      ? sessionInstallProject(readSessionHeader(bytes, parsed.compression), parsed, options.pathMap)
      : parsed.project
    const target = join(paths.sessionsRoot, project, parsed.dir, parsed.fileName)
    if (await exists(target)) {
      const existing = await readFile(target)
      const verdict = compareSessionLogs(existing, bytes, parsed.compression)
      if (verdict === 'identical') return { status: 'unchanged', project, mapped: project !== parsed.project }
      if (verdict === 'local-superset' && options.force !== true) return { status: 'skipped', reason: '本机版本更长，保留本机', project, mapped: project !== parsed.project }
      await backupFilePath(target, paths, options.backupsDir)
    }
    await writeFileAtomic(target, bytes, 0o644)
    return { status: 'written', target, project, mapped: project !== parsed.project }
  }
  if (vaultPath.startsWith('skills/')) {
    const parts = vaultPath.split('/')
    const [, label, ...rest] = parts
    const relative = rest.join('/')
    const dir = options.skillDirs?.get(label)
    if (dir === undefined) {
      const staged = join(paths.stagingDir, 'skills', label, relative)
      await writeFileAtomic(staged, bytes, 0o600)
      return { status: 'staged', reason: '本机没有对应的技能目录，已写入暂存目录', staged }
    }
    const target = join(dir, relative)
    if (await exists(target)) {
      const current = await readFile(target)
      if (current.equals(bytes)) return { status: 'unchanged' }
      if (options.force !== true) {
        const staged = join(paths.stagingDir, 'skills', label, relative)
        await writeFileAtomic(staged, bytes, 0o600)
        return { status: 'conflict', reason: '本机也改过这个技能文件，已写入暂存目录；需要覆盖请再次拉取并勾选「覆盖本机」', staged, target }
      }
      await backupFilePath(target, paths, options.backupsDir)
    }
    await writeFileAtomic(target, bytes, 0o644)
    return { status: 'written', target }
  }
  if (vaultPath.startsWith('files/')) {
    return { status: 'skipped', reason: '产出文件只在云端归档：请在「云端内容」里按需下载' }
  }
  if (vaultPath.startsWith('credentials/')) {
    if (typeof options.passphrase !== 'string' || options.passphrase === '') {
      return { status: 'skipped', reason: '需要口令才能解密凭据，本次未安装' }
    }
    let plaintext
    try {
      plaintext = decryptBytes(bytes, options.passphrase)
    } catch (error) {
      return { status: 'failed', reason: error?.message ?? String(error) }
    }
    const target = paths.credentials
    if (await exists(target)) await backupFilePath(target, paths, options.backupsDir)
    await writeFileAtomic(target, plaintext, 0o600)
    return { status: 'written', target }
  }
  const target = localPathForVaultPath(paths, vaultPath)
  if (target === undefined) return { status: 'skipped', reason: 'unknown section' }
  if (vaultPath === 'storages/workspace.json' && (await exists(target)) === false) {
    // No local registry yet: still route the incoming paths through the map, or
    // the first pull would hand a fresh machine the other device's drive letters.
    const result = mergeWorkspaceRegistry(Buffer.from('{}', 'utf8'), bytes, options.pathMap)
    await ensureDir(join(target, '..'))
    await writeFileAtomic(target, result.bytes, 0o600)
    return { status: 'written', target, workspacesAdded: result.added, workspacesMerged: result.merged }
  }
  if (await exists(target)) {
    const current = await readFile(target)
    if (current.equals(bytes)) return { status: 'unchanged' }
    if (options.backup !== false) await backupFilePath(target, paths, options.backupsDir)
    // The vault's profile manifest omits machine-specific `link:`/`file:`
    // dependencies because they cannot resolve on another device. Overwriting
    // this device's manifest wholesale would therefore DELETE its own local
    // plugins — so the incoming dependency block is merged into the existing one.
    if (vaultPath === 'profile/package.json') {
      const merged = mergeProfileManifest(current, bytes)
      await writeFileAtomic(target, merged, 0o600)
      return { status: 'written', target, merged: true }
    }
    // The workspace registry is the sidebar. Overwriting it would replace this
    // device's workspaces with the other device's absolute paths, so it is
    // merged through the path map instead.
    if (vaultPath === 'storages/workspace.json') {
      const result = mergeWorkspaceRegistry(current, bytes, options.pathMap)
      if (result.bytes.equals(current)) return { status: 'unchanged' }
      await writeFileAtomic(target, result.bytes, 0o600)
      return { status: 'written', target, workspacesAdded: result.added, workspacesMerged: result.merged }
    }
  }
  await writeFileAtomic(target, bytes, 0o600)
  return { status: 'written', target }
}

/**
 * Merge a pulled profile manifest into the local one.
 *
 * Rules, in the order they matter:
 * - dependencies present locally but absent from the vault survive (they are
 *   this device's own `link:` installs, which the vault deliberately omits);
 * - vault dependencies are added, and a differing portable spec is updated;
 * - bundle selection is the union, because a bundle absent from the vault is
 *   either local-only or freshly installed here, and dropping it would disable a
 *   working plugin;
 * - any other top-level field keeps the local value unless the vault has a value
 *   the local file lacks.
 * @param {Buffer} localBytes
 * @param {Buffer} vaultBytes
 * @returns {Buffer}
 */
export function mergeProfileManifest(localBytes, vaultBytes) {
  let local
  let incoming
  try {
    local = JSON.parse(localBytes.toString('utf8'))
    incoming = JSON.parse(vaultBytes.toString('utf8'))
  } catch {
    // An unparsable side cannot be merged field by field; the vault copy is the
    // only coherent document and the caller has already backed up the old one.
    return vaultBytes
  }
  if (typeof local !== 'object' || local === null || typeof incoming !== 'object' || incoming === null) return vaultBytes
  const dependencies = { ...(incoming.dependencies ?? {}), ...(local.dependencies ?? {}) }
  // A portable spec from the vault wins over a stale local pin of the same
  // package; only local `link:` entries (which the vault never carries) stay.
  for (const [name, spec] of Object.entries(incoming.dependencies ?? {})) {
    const currentSpec = local.dependencies?.[name]
    if (typeof currentSpec === 'string' && (currentSpec.startsWith('link:') || currentSpec.startsWith('file:'))) continue
    dependencies[name] = spec
  }
  const localBundles = local?.dsh?.profile?.bundles ?? []
  const incomingBundles = incoming?.dsh?.profile?.bundles ?? []
  const bundles = [...incomingBundles, ...localBundles.filter((name) => !incomingBundles.includes(name))]
  return Buffer.from(
    JSON.stringify(
      {
        ...local,
        ...incoming,
        dependencies,
        dsh: {
          ...local.dsh,
          ...incoming.dsh,
          profile: { ...local?.dsh?.profile, ...incoming?.dsh?.profile, bundles },
        },
      },
      undefined,
      2,
    ) + '\n',
    'utf8',
  )
}

/** The parsed header of one session artifact, or undefined when unreadable. */
function readSessionHeader(bytes, compression) {
  try {
    return parseHeader(decodeLog(bytes, compression))
  } catch {
    return undefined
  }
}

/** `sessions/<project>/<dir>/<file>` → the pieces a write needs. */
function parseSessionPath(paths, vaultPath) {
  const parts = vaultPath.split('/')
  if (parts.length < 4) return undefined
  const [, project, dir, ...rest] = parts
  const fileName = rest.join('/')
  if (!fileName.startsWith('session.')) return undefined
  const id = dir
  return {
    id,
    project,
    dir,
    fileName,
    compression: fileName.endsWith('.zstd') ? 'zstd' : 'none',
    absolute: join(paths.sessionsRoot, project, dir, fileName),
  }
}

/** Map a non-session vault path onto this DSH home. */
function localPathForVaultPath(paths, vaultPath) {
  const parts = vaultPath.split('/')
  const [section, ...rest] = parts
  const tail = rest.join('/')
  switch (section) {
    case 'storages':
      return join(paths.storages, tail)
    case 'presets':
      return join(paths.presets, tail)
    case 'profile':
      return join(paths.profileDir, tail)
    case 'customization':
      return join(paths.home, tail)
    case 'attachments':
      return join(paths.attachments, tail)
    default:
      return undefined
  }
}

/** Copy a file into the backups directory and record its original path. */
async function backupFilePath(target, paths, backupsDir) {
  await ensureDir(backupsDir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  // The flat name is one filename, so the separators and the Windows-illegal
  // characters in an absolute path have to go -- keeping them produces a name
  // the filesystem refuses, which turned "back up before overwriting" into a
  // failed pull.
  const flat = toForwardSlashes(target)
    .replace(/^\/+/, '')
    .split('/')
    .slice(-3)
    .join('_')
    .replace(/[\\/:*?"<>|]/g, '_')
  const base = join(backupsDir, `${stamp}__${flat}`)
  await copyFile(target, base)
  // The flat name is lossy by design, so the original absolute path travels
  // beside it; a restore that guessed from the name would write the file back
  // into the wrong directory.
  await writeJsonAtomic(`${base}.meta.json`, { source: target, at: nowIso() }, 0o600)
  return base
}

/** Delete the oldest backups beyond the retention count, with their metadata. */
export async function pruneBackups(backupsDir, keep = 10) {
  let entries = []
  try {
    entries = await readdir(backupsDir)
  } catch {
    return 0
  }
  const files = []
  for (const entry of entries) {
    // The sidecar keeps the original path next to its blob; deleting them as
    // separate units would either leak metadata or drop a restore target.
    if (entry.endsWith('.meta.json')) continue
    const absolute = join(backupsDir, entry)
    try {
      const info = await stat(absolute)
      if (info.isFile()) files.push({ entry, absolute, time: info.mtimeMs })
    } catch {
      // Raced with another prune; not an error.
    }
  }
  files.sort((left, right) => right.time - left.time)
  let removed = 0
  for (const file of files.slice(Math.max(0, Math.floor(keep)))) {
    await remove(file.absolute)
    await remove(`${file.absolute}.meta.json`)
    removed += 1
  }
  return removed
}

/**
 * Pull the vault into this DSH home.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function pullNow(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const plan = options.plan ?? (await planSync(options))
  const state = options.state ?? (await options.vault.headTree())
  const backupsDir = options.backupsDir ?? paths.backupsDir
  await ensureDir(backupsDir)
  await ensureDir(paths.stagingDir)
  const live = new Set(options.liveSessionIds ?? [])
  const installed = []
  const staged = []
  const skipped = []
  const failed = []
  const conflicts = []

  const document = (await readWorkspaceDocument(paths))?.document
  // The path map may arrive as its own option (tests, tools) or inside the
  // section config the routes pass; both mean the same thing.
  const pathMap = options.pathMap ?? options.config?.pathMap
  const skillDirs = new Map()
  for (const root of skillRoots(paths, document, pathMap)) skillDirs.set(root.label, root.dir)

  const sectionSet = new Set([...Object.entries(options.config?.sections ?? {})
    .filter(([, value]) => value === true)
    .map(([key]) => key), 'manifest'])
  const allow = (path) => {
    if (path === MANIFEST) return false
    const section = path.split('/')[0]
    if (section === 'sessions') return options.config?.sections?.sessions !== false
    if (section === 'storages') return options.config?.sections?.workspaces !== false
    if (section === 'skills') return options.config?.sections?.skills !== false
    if (section === 'files') return false
    if (section === 'profile') return options.config?.sections?.plugins !== false
    if (section === 'presets') return options.config?.sections?.presets !== false
    if (section === 'customization') return options.config?.sections?.prompt === true
    if (section === 'credentials') return options.config?.sections?.credentials === true
    if (section === 'attachments') return options.config?.sections?.attachments === true
    return sectionSet.has(section)
  }

  // Session artifacts first, longest copy wins.
  const manifestBytes = state.entries.has(MANIFEST) ? await options.vault.blob(state.entries.get(MANIFEST)) : undefined
  const manifest = manifestBytes === undefined ? undefined : parseManifest(manifestBytes)
  const reported = { sessions: 0, staged: 0 }
  for (const entry of manifest?.sessions ?? []) {
    if (allow(entry.file) === false) continue
    const sha = state.entries.get(entry.file)
    if (sha === undefined) continue
    const bytes = await options.vault.blob(sha)
    const result = await installPath(paths, entry.file, bytes, { ...options, pathMap, liveSessionIds: live, backupsDir, skillDirs })
    if (result.status === 'written') {
      installed.push({ path: entry.file, ...result })
      reported.sessions += 1
    } else if (result.status === 'staged') {
      staged.push({ id: entry.id, path: entry.file, staged: result.staged, reason: result.reason })
      reported.staged += 1
    } else if (result.status === 'failed') {
      failed.push({ path: entry.file, reason: result.reason })
    } else if (result.status === 'skipped') {
      skipped.push({ path: entry.file, reason: result.reason })
    } else if (result.status === 'conflict') {
      conflicts.push({ path: entry.file, reason: result.reason, staged: result.staged, target: result.target })
    }
  }

  // Everything else in the vault that belongs to an enabled section.
  let archivedFiles = 0
  for (const [path, sha] of state.entries) {
    if (path.startsWith('sessions/') || path === MANIFEST) continue
    if (path.startsWith('files/')) {
      // Output files are an archive, not a mirror: pulling them back over a
      // working directory is the one action this plugin must never take on its
      // own, and downloading every object just to skip it wastes the transfer.
      archivedFiles += 1
      continue
    }
    if (allow(path) === false) continue
    const bytes = await options.vault.blob(sha)
    const result = await installPath(paths, path, bytes, { ...options, pathMap, liveSessionIds: live, backupsDir, skillDirs })
    if (result.status === 'written') installed.push({ path, ...result })
    else if (result.status === 'staged') staged.push({ path, staged: result.staged, reason: result.reason })
    else if (result.status === 'skipped') skipped.push({ path, reason: result.reason })
    else if (result.status === 'failed') failed.push({ path, reason: result.reason })
    else if (result.status === 'conflict') conflicts.push({ path, reason: result.reason, staged: result.staged, target: result.target })
  }
  if (archivedFiles > 0) {
    skipped.push({ path: 'files/', count: archivedFiles, reason: '产出文件只在云端归档：请在「云端内容」里按需下载' })
  }

  const pruned = await pruneBackups(backupsDir, options.keepBackups ?? 10)
  return {
    ...reported,
    installed,
    staged,
    skipped,
    failed,
    conflicts,
    prunedBackups: pruned,
    backupsDir,
    manifest: manifest === undefined ? null : { pushedAt: manifest.pushedAt, device: manifest.device, counts: manifest.counts },
    planCounts: plan.counts,
    pulledAt: nowIso(),
  }
}

/**
 * Resolve one saved conflict.
 *
 * The vault never holds a merge: a session log is append-only, so a divergent
 * pair has no common continuation. The honest choices are "keep mine" (re-push
 * it over the vault copy) or "keep theirs" (install the vault copy locally).
 * @param {object} options
 */
export async function resolveConflict(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const { conflict, choice } = options
  if (conflict?.id === undefined) throw new Error('缺少冲突会话 id')
  if (choice !== 'local' && choice !== 'remote') throw new Error('choice 只能是 local 或 remote')
  const local = await scanLocalSessions({ home: paths.home })
  const mine = local.sessions.find((session) => session.header?.id === conflict.id)
  if (mine === undefined) throw new Error(`本机找不到会话 ${conflict.id}`)
  const state = await options.vault.headTree()
  if (choice === 'remote') {
    const sha = state.entries.get(conflict.remotePath)
    if (sha === undefined) throw new Error(`云端找不到 ${conflict.remotePath}`)
    const bytes = await options.vault.blob(sha)
    await ensureDir(paths.backupsDir)
    await backupFilePath(join(paths.sessionsRoot, mine.relative), paths, paths.backupsDir)
    await writeFileAtomic(join(paths.sessionsRoot, mine.relative), bytes, 0o644)
    return { id: conflict.id, kept: 'remote', path: conflict.remotePath }
  }
  // Re-push only the chosen session; the next normal push rewrites the manifest.
  const result = await options.vault.pushFiles(new Map([[conflict.localPath, mine.bytes]]), `sync: keep local copy of ${conflict.id}`)
  return { id: conflict.id, kept: 'local', commit: result.commit, path: conflict.localPath }
}

/** Read the vault's manifest for a read-only status panel. */
export async function readRemoteManifest(vault) {
  const state = await vault.headTree()
  const sha = state.entries.get(MANIFEST)
  if (sha === undefined) return { manifest: null, commit: state.commit }
  const bytes = await vault.blob(sha)
  return { manifest: parseManifest(bytes) ?? null, commit: state.commit, raw: bytes.length }
}

/** Sessions the Host currently holds open, read through the live agent registry. */
export function liveSessionIds(ctx) {
  const ids = new Set()
  try {
    const sessions = ctx.get('sessions')
    for (const session of sessions?.list?.() ?? []) ids.add(String(session.id))
  } catch {
    // No session store in this composition: nothing is live.
  }
  return ids
}

export { describeSession, remoteSessionHeader }
