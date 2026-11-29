/**
 * What travels between devices, and how one device's vault is assembled.
 *
 * The vault is a flat object namespace under one prefix; its layout mirrors a
 * DSH home:
 *
 *   vault.json                          manifest (files, hashes, counts, device)
 *   sessions/<projectKey>/<id>/…        the shipped JSONL artifacts
 *   skills/user/…                       $DSH_HOME/skills
 *   skills/agents/…                     <agentsHome>/skills
 *   skills/project-<key>-dsh/…          <workspace>/.dsh/skills
 *   skills/project-<key>-agents/…       <workspace>/.agents/skills
 *   storages/workspace.json             workspace registry document
 *   presets/**                          ~/.dsh/.agent-presets
 *   profile/package.json                profile dependency + bundle selection
 *   profile/cordis.patch.yml            profile patch layer
 *   files/<deviceId>/<root>/…           workspace output files, per device
 *   customization/prompt-inject.md      optional user prompt layer
 *   credentials/…                       opt-in only, encrypted client-side
 *
 * Every section is independently switchable, because they are not equally
 * sensitive: sessions are history, `credentials/` is secret material, and output
 * files can be gigabytes.
 *
 * @module dsh-qiniu-sync/vault
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { decodeLog, parseHeader, summarizeLog } from './session-log.js'
import { canonicalPath, isCanonicalRoot, isLocalRoot, layout, localPathFor, normalizePath, pathKey, projectKey, relativeTo, safeLabel, toForwardSlashes, toNativeSlashes } from './paths.js'
import { sha256, walk } from './util.js'

/** Bumped when the vault layout changes incompatibly. */
export const VAULT_VERSION = 2

/** Section identifiers and their defaults. */
export const SECTIONS = {
  sessions: { default: true, label: '会话与消息历史' },
  skills: { default: true, label: 'Skills 技能' },
  workspaces: { default: true, label: '工作区分组与置顶' },
  presets: { default: true, label: 'Agent 预设' },
  plugins: { default: true, label: '插件清单与启用配置' },
  files: { default: false, label: '产出文件（工作区）' },
  prompt: { default: false, label: '自定义提示词层（prompt-inject.md）' },
  credentials: { default: false, label: 'API 凭据（加密）' },
  attachments: { default: false, label: '附件对象' },
}

/** Resolve the enabled section set for one configuration. */
export function enabledSections(config = {}) {
  const enabled = new Set()
  for (const [key, meta] of Object.entries(SECTIONS)) {
    const configured = config.sections?.[key]
    if (configured === undefined ? meta.default : configured === true) enabled.add(key)
  }
  return enabled
}

/** Files larger than this are skipped with a recorded reason, never silently. */
const MAX_SECTION_FILE_BYTES = 24 * 1024 * 1024
/** Ceiling for one push's output files, so a project tree cannot stall a sync. */
const MAX_FILES_TOTAL_BYTES = 768 * 1024 * 1024
const MAX_FILES_COUNT = 4000
/** Artifact suffixes the session backend recognizes. */
const LOG_NAMES = new Set(['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.v3.jsonl.zstd', 'session.v3.jsonl'])

/** Directories a workspace sync never walks into. */
const FILES_EXCLUDES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  'target',
  '.gradle',
  '.idea',
  '.DS_Store',
])

/**
 * Describe every stored session artifact on this device.
 * @param {{home?: string}} options
 * @returns {Promise<{root: string, sessions: object[], skipped: object[]}>}
 */
export async function scanLocalSessions(options = {}) {
  const paths = layout(options)
  const root = paths.sessionsRoot
  const sessions = []
  const skipped = []
  let projectDirs = []
  try {
    projectDirs = await readdir(root, { withFileTypes: true })
  } catch {
    return { root, sessions, skipped }
  }
  for (const project of projectDirs) {
    if (!project.isDirectory()) continue
    const projectPath = join(root, project.name)
    let sessionDirs = []
    try {
      sessionDirs = await readdir(projectPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue
      const dirPath = join(projectPath, sessionDir.name)
      let files = []
      try {
        files = await readdir(dirPath, { withFileTypes: true })
      } catch {
        continue
      }
      const log = files.find((file) => file.isFile() && LOG_NAMES.has(file.name))
      if (log === undefined) {
        skipped.push({ project: project.name, dir: sessionDir.name, reason: 'no session log in directory' })
        continue
      }
      const absolute = join(dirPath, log.name)
      let bytes
      try {
        const info = await stat(absolute)
        if (info.size > MAX_SECTION_FILE_BYTES) {
          skipped.push({ project: project.name, dir: sessionDir.name, reason: `log exceeds ${MAX_SECTION_FILE_BYTES} bytes` })
          continue
        }
        bytes = await readFile(absolute)
      } catch (error) {
        skipped.push({ project: project.name, dir: sessionDir.name, reason: `unreadable: ${error?.message ?? error}` })
        continue
      }
      const compression = log.name.endsWith('.zstd') ? 'zstd' : 'none'
      const summary = summarizeLog(bytes, compression)
      sessions.push({
        project: project.name,
        dir: sessionDir.name,
        fileName: log.name,
        relative: `${project.name}/${sessionDir.name}/${log.name}`,
        bytes,
        size: bytes.length,
        compression,
        header: summary.header,
        eventCount: summary.eventCount,
        lastSeq: summary.lastSeq,
        lastTime: summary.lastTime,
        hash: sha256(bytes),
      })
    }
  }
  sessions.sort((left, right) => (right.lastTime ?? 0) - (left.lastTime ?? 0))
  return { root, sessions, skipped }
}

/** Read the workspace registry document, if present. */
export async function readWorkspaceDocument(paths) {
  try {
    const bytes = await readFile(paths.workspaceFile)
    return { bytes, document: JSON.parse(bytes.toString('utf8')) }
  } catch {
    return undefined
  }
}

/** Every workspace path recorded by the sidebar. */
export function workspacePaths(document) {
  const out = []
  for (const entry of Object.values(document?.tables?.workspaces ?? {})) {
    if (typeof entry?.path === 'string' && entry.path !== '') out.push(entry.path)
  }
  return out
}

/**
 * Every local skill root, with the vault label it is stored under.
 *
 * The label encodes where the skill came from, so a pull can put it back: user
 * and agent roots have one location per machine, project roots are derived from
 * the workspace path's hash — which means two devices keeping a project at the
 * same absolute path agree, and a device keeping it elsewhere gets the staged
 * copy instead of a write into an unrelated directory.
 * @param {object} paths layout()
 * @param {object} [document] parsed workspace registry
 */
export function skillRoots(paths, document, map) {
  const roots = [
    { label: 'user', dir: paths.skills, skip: (relative) => relative.startsWith('.') || relative === '.system' || relative.startsWith('.system/') },
    { label: 'agents', dir: join(paths.agentsHome, 'skills'), skip: () => false },
  ]
  for (const workspace of workspacePaths(document)) {
    // Two devices that keep one project at different absolute paths agree only
    // when both sides key it by its canonical path.
    const key = pathKey(canonicalPath(workspace, map))
    roots.push({ label: `project-${key}-dsh`, dir: join(workspace, '.dsh', 'skills'), workspace, skip: () => false })
    roots.push({ label: `project-${key}-agents`, dir: join(workspace, '.agents', 'skills'), workspace, skip: () => false })
  }
  return roots
}

/**
 * Which directory one session belongs in, on the vault side.
 *
 * The vault key is the canonical workspace path, so a session pushed from
 * machine A and one pushed from machine B (where the project lives elsewhere)
 * land on the same key instead of forking the history into two namespaces.
 * @param {{project: string, header?: object}} session scanned session
 * @param {Array<{from: string, to: string}>|undefined} map
 */
export function sessionVaultProject(session, map) {
  const cwd = session.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') {
    const canonical = canonicalPath(cwd, map)
    // A local path the map rewrites is filed under its canonical key.
    if (canonical !== cwd) return projectKey(canonical)
    // A session that was pulled onto this machine keeps the original cwd and is
    // therefore already canonical: it must push back to that same key instead of
    // forking a second namespace under the local directory name.
    if (isCanonicalRoot(cwd, map)) return projectKey(cwd)
    // Only trust the header when it already agrees with the directory the
    // session is filed under; a legacy directory name wins otherwise.
    if (projectKey(cwd) === session.project) return session.project
  }
  return session.project
}

/**
 * Which local directory a pulled session should be installed into.
 *
 * Symmetric with {@link sessionVaultProject}: without a mapping the vault path is
 * used as-is, so a device that never configured one behaves exactly as before.
 * @param {object|undefined} header parsed session header
 * @param {{project: string}} parsed pieces from the vault path
 * @param {Array<{from: string, to: string}>|undefined} map
 */
export function sessionInstallProject(header, parsed, map) {
  const cwd = header?.cwd
  if (typeof cwd === 'string' && cwd !== '') {
    const local = localPathFor(cwd, map)
    if (local !== cwd) return projectKey(local)
    // The session was created on this machine, so its cwd is already local.
    if (isLocalRoot(cwd, map)) return projectKey(cwd)
  }
  return parsed.project
}

/** Collect skill bundles into the vault. */
async function collectSkills(paths, document, map, files, warnings, counts) {
  const roots = skillRoots(paths, document, map)
  let included = 0
  const index = []
  for (const root of roots) {
    const listed = await walk(root.dir, { maxFiles: 800, skip: (relative, entry) => entry?.isDirectory?.() === true && FILES_EXCLUDES.has(relative.split('/').pop()) })
    for (const file of listed) {
      if (root.skip?.(file.relative) === true) continue
      try {
        const bytes = await readFile(file.absolute)
        if (bytes.length > MAX_SECTION_FILE_BYTES) {
          warnings.push(`技能文件过大已跳过：${root.label}/${file.relative}`)
          continue
        }
        const vaultPath = `skills/${root.label}/${file.relative}`
        files.set(vaultPath, bytes)
        included += 1
        index.push({ root: root.label, path: vaultPath, size: bytes.length })
      } catch {
        warnings.push(`技能文件不可读：${root.label}/${file.relative}`)
      }
    }
  }
  counts.skills = included
  counts.skillRoots = roots.filter((root) => root.label === 'user' || root.label === 'agents').length
  return index
}

/**
 * Collect the configured output-file roots into the vault, per device.
 *
 * Also returns one index entry per root, so a manifest can answer "which
 * folders does this bucket hold, and where did each come from" without listing
 * the bucket again — that is what makes "恢复到本机目录" one click.
 */
async function collectFiles(paths, config, device, files, warnings, counts) {
  const roots = Array.isArray(config.fileRoots) ? config.fileRoots : []
  const deviceId = safeLabel(device?.id ?? 'device', 'device')
  let included = 0
  let total = 0
  let truncated = false
  const index = []
  for (const root of roots) {
    if (typeof root?.path !== 'string' || root.path.trim() === '') continue
    const absolute = root.path.trim()
    const name = safeLabel(root.label ?? basename(absolute))
    const label = `${pathKey(canonicalPath(absolute, config.pathMap))}-${name}`
    let rootFiles = 0
    let rootBytes = 0
    const listed = await walk(absolute, {
      maxFiles: MAX_FILES_COUNT,
      skip: (relative, entry) => entry?.isDirectory?.() === true && FILES_EXCLUDES.has(entry.name),
    })
    for (const file of listed) {
      if (file.relative.split('/').some((segment) => FILES_EXCLUDES.has(segment))) continue
      if (/\.(tmp|lock)$/i.test(file.relative)) continue
      if (total > MAX_FILES_TOTAL_BYTES) {
        truncated = true
        break
      }
      try {
        const bytes = await readFile(file.absolute)
        if (bytes.length > MAX_SECTION_FILE_BYTES) continue
        total += bytes.length
        rootBytes += bytes.length
        files.set(`files/${deviceId}/${label}/${file.relative}`, bytes)
        included += 1
        rootFiles += 1
      } catch {
        // A file removed mid-walk is not an error.
      }
    }
    index.push({
      device: deviceId,
      label,
      name,
      canonical: toForwardSlashes(absolute),
      files: rootFiles,
      bytes: rootBytes,
    })
    if (truncated) break
  }
  counts.files = included
  counts.filesBytes = total
  counts.fileRoots = roots.length
  if (truncated) warnings.push(`产出文件超过 ${Math.round(MAX_FILES_TOTAL_BYTES / 1024 / 1024)} MB 上限，本次只上传了一部分`)
  if (roots.length === 0) warnings.push('还没有选择要备份的产出文件目录（设置页「产出文件」）')
  return index
}

/**
 * Split a profile dependency spec into what travels and what cannot.
 *
 * `link:/Users/me/harness/plugin` and `file:../plugin` name a path on THIS
 * machine. Written to the vault unchanged, `pnpm install` on the other device
 * fails outright — the directory does not exist there — so a pull would hand a
 * user a profile that cannot boot. Such entries travel as a `localOnly` list
 * instead.
 * @param {Record<string, string>} dependencies
 */
export function splitDependencies(dependencies) {
  const portable = {}
  const localOnly = []
  for (const [name, spec] of Object.entries(dependencies ?? {})) {
    if (typeof spec !== 'string') continue
    if (spec.startsWith('link:') || spec.startsWith('file:')) {
      localOnly.push({ name, spec })
      continue
    }
    portable[name] = spec
  }
  return { portable, localOnly }
}

/** Read the profile's plugin state, with local paths marked rather than shipped as paths. */
async function readPluginState(paths) {
  const out = new Map()
  for (const [name, absolute] of [
    ['profile/package.json', join(paths.profileDir, 'package.json')],
    ['profile/cordis.patch.yml', join(paths.profileDir, 'cordis.patch.yml')],
  ]) {
    try {
      const bytes = await readFile(absolute)
      if (bytes.length <= MAX_SECTION_FILE_BYTES) out.set(name, bytes)
    } catch {
      // A profile without that file simply contributes nothing.
    }
  }
  let manifest = { dependencies: {}, bundles: [], localOnly: [] }
  const raw = out.get('profile/package.json')
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw.toString('utf8'))
      const { portable, localOnly } = splitDependencies(parsed.dependencies)
      manifest = {
        dependencies: portable,
        bundles: parsed?.dsh?.profile?.bundles ?? [],
        localOnly,
      }
      // The shipped manifest is rewritten without the machine-specific specs:
      // keeping them would both break the other device and leak the local path
      // layout of this one into the bucket.
      const cleaned = {
        ...parsed,
        dependencies: portable,
        dsh: {
          ...parsed.dsh,
          ...(parsed.dsh?.profile === undefined
            ? {}
            : {
                profile: {
                  ...parsed.dsh.profile,
                  bundles: (parsed.dsh.profile.bundles ?? []).filter(
                    (bundle) => portable[bundle] !== undefined || !localOnly.some((entry) => entry.name === bundle),
                  ),
                },
              }),
        },
      }
      out.set('profile/package.json', Buffer.from(JSON.stringify(cleaned, undefined, 2) + '\n', 'utf8'))
    } catch {
      manifest = { dependencies: {}, bundles: [], localOnly: [] }
    }
  }
  return { files: out, manifest }
}

/**
 * Assemble the vault for one push.
 * @param {{config: object, device: object, home?: string, profile?: string, pushedAt?: string, encryptor?: (bytes: Buffer) => Buffer}} options
 * @returns {Promise<{files: Map<string, Buffer>, manifest: object, warnings: string[]}>}
 */
export async function collectVault(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const selected = enabledSections(options.config)
  const files = new Map()
  const warnings = []
  const counts = {}
  const sessionIndex = []
  let document

  if (selected.has('sessions') || selected.has('skills') || selected.has('workspaces')) {
    document = (await readWorkspaceDocument(paths))?.document
  }

  if (selected.has('sessions')) {
    const scan = await scanLocalSessions({ home: paths.home })
    // A stale .lock beside a log is a local single-writer marker; a lock file
    // copied to another device would read as "someone is still writing" and
    // block the open, so only the log artifact itself travels.
    for (const session of scan.sessions) {
      const project = sessionVaultProject(session, options.config?.pathMap)
      const file = `sessions/${project}/${session.dir}/${session.fileName}`
      files.set(file, session.bytes)
      sessionIndex.push({
        id: session.header?.id ?? session.dir,
        cwd: session.header?.cwd,
        project,
        dir: session.dir,
        file,
        events: session.eventCount,
        lastSeq: session.lastSeq,
        lastTime: session.lastTime,
        size: session.size,
        sha256: session.hash,
        createdAt: session.header?.createdAt ?? null,
      })
    }
    counts.sessions = sessionIndex.length
    for (const skip of scan.skipped.slice(0, 20)) warnings.push(`会话未纳入：${skip.project}/${skip.dir} — ${skip.reason}`)
  }

  if (selected.has('skills')) {
    await collectSkills(paths, document, options.config?.pathMap, files, warnings, counts)
  }

  if (selected.has('workspaces')) {
    const workspace = await readWorkspaceDocument(paths)
    if (workspace !== undefined) {
      files.set('storages/workspace.json', canonicalizeWorkspaceRegistry(workspace.bytes, options.config?.pathMap))
      counts.workspaces = Object.keys(workspace.document?.tables?.workspaces ?? {}).length
    }
  }

  if (selected.has('presets')) {
    const listed = await walk(paths.presets, {
      skip: (relative) => relative.startsWith('.') || relative.includes('/.git/'),
      maxFiles: 400,
    })
    for (const file of listed) {
      try {
        const bytes = await readFile(file.absolute)
        if (bytes.length > MAX_SECTION_FILE_BYTES) {
          warnings.push(`预设文件过大已跳过：${file.relative}`)
          continue
        }
        files.set(`presets/${file.relative}`, bytes)
      } catch {
        warnings.push(`预设文件不可读：${file.relative}`)
      }
    }
    counts.presets = listed.length
  }

  let pluginManifest = { dependencies: {}, bundles: [] }
  if (selected.has('plugins')) {
    const plugins = await readPluginState(paths)
    for (const [path, bytes] of plugins.files) files.set(path, bytes)
    pluginManifest = plugins.manifest
    counts.plugins = Object.keys(pluginManifest.dependencies).length
  }

  let fileRootIndex = []
  if (selected.has('files')) {
    fileRootIndex = await collectFiles(paths, options.config ?? {}, options.device ?? {}, files, warnings, counts)
  }

  if (selected.has('prompt')) {
    try {
      const bytes = await readFile(join(paths.home, 'prompt-inject.md'))
      files.set('customization/prompt-inject.md', bytes)
      counts.prompt = 1
    } catch {
      warnings.push('未找到 prompt-inject.md，自定义提示词层未纳入')
    }
  }

  if (selected.has('credentials')) {
    const enclosed = await collectCredentials(paths, options.encryptor)
    if (enclosed !== undefined) {
      files.set('credentials/credentials.enc', enclosed)
      counts.credentials = 1
    }
  } else {
    warnings.push('凭据未纳入（默认关闭，需要在设置页显式开启）')
  }

  if (selected.has('attachments')) {
    const listed = await walk(paths.attachments, { maxFiles: 1000 })
    let included = 0
    for (const file of listed) {
      try {
        const bytes = await readFile(file.absolute)
        if (bytes.length > MAX_SECTION_FILE_BYTES) continue
        files.set(`attachments/${file.relative}`, bytes)
        included += 1
      } catch {
        // An attachment removed mid-walk is not an error.
      }
    }
    counts.attachments = included
  }

  const manifest = {
    version: VAULT_VERSION,
    kind: 'dsh-qiniu-sync',
    // A caller that is only asking "would anything change?" passes the previous
    // timestamp; a fresh one every run would make the manifest differ on every
    // push and turn a no-op into a real upload.
    pushedAt: options.pushedAt === undefined ? new Date().toISOString() : options.pushedAt,
    device: options.device ?? {},
    sections: [...selected],
    counts,
    plugins: pluginManifest,
    sessions: sessionIndex,
    fileRoots: fileRootIndex,
    files: [...files.entries()]
      .map(([path, bytes]) => ({ path, size: bytes.length, sha256: sha256(bytes) }))
      .sort((left, right) => left.path.localeCompare(right.path)),
  }
  files.set('vault.json', Buffer.from(JSON.stringify(manifest, undefined, 2) + '\n', 'utf8'))
  return { files, manifest, warnings }
}

/**
 * Encrypt the credential document before it can ever reach a remote.
 *
 * AES-256-GCM with a key stretched from the user's passphrase (scrypt), so the
 * bucket never holds a plaintext secret — a private bucket is not a secret
 * store.
 * @param {Buffer} plaintext
 * @param {string} passphrase
 * @returns {Buffer}
 */
export function encryptBytes(plaintext, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('凭据加密口令至少 8 位；没有口令就不允许把凭据写入云端')
  }
  const salt = randomBytes(16)
  const key = scryptSync(passphrase, salt, 32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  const header = Buffer.from(JSON.stringify({ v: 1, kdf: 'scrypt', cipher: 'aes-256-gcm' }), 'utf8')
  const headerLength = Buffer.alloc(2)
  headerLength.writeUInt16BE(header.length, 0)
  return Buffer.concat([Buffer.from('DSHSYNC1', 'utf8'), headerLength, header, salt, iv, tag, sealed])
}

/**
 * Decrypt a sealed credential blob produced by {@link encryptBytes}.
 * @param {Buffer} blob
 * @param {string} passphrase
 * @returns {Buffer}
 */
export function decryptBytes(blob, passphrase) {
  const magic = Buffer.from('DSHSYNC1', 'utf8')
  if (!blob.subarray(0, magic.length).equals(magic)) throw new Error('凭据文件格式不认识')
  let offset = magic.length
  const headerLength = blob.readUInt16BE(offset)
  offset += 2
  offset += headerLength
  const salt = blob.subarray(offset, offset + 16)
  offset += 16
  const iv = blob.subarray(offset, offset + 12)
  offset += 12
  const tag = blob.subarray(offset, offset + 16)
  offset += 16
  const sealed = blob.subarray(offset)
  const key = scryptSync(passphrase, salt, 32)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(sealed), decipher.final()])
  } catch {
    throw new Error('凭据解密失败：口令不对，或文件已损坏')
  }
}

async function collectCredentials(paths, encryptor) {
  let plaintext
  try {
    plaintext = await readFile(paths.credentials)
  } catch {
    return undefined
  }
  if (typeof encryptor !== 'function') {
    throw new Error('已开凭据同步但没有加密口令：先在设置页设置口令，否则明文凭据不会写入云端')
  }
  return encryptor(plaintext)
}

/**
 * Rewrite a workspace registry's paths into canonical form before it is pushed.
 *
 * Without this, the registry uploaded from machine B names B's drive letters,
 * and the next machine to pull inherits a workspace pointing at a path that does
 * not exist there. The pull side maps them back; the push side has to map them
 * out, or the two halves disagree about what the document means.
 * @param {Buffer} bytes
 * @param {Array<{from: string, to: string}>|undefined} map
 * @returns {Buffer}
 */
export function canonicalizeWorkspaceRegistry(bytes, map) {
  if (Array.isArray(map) === false || map.length === 0) return bytes
  let document
  try {
    document = JSON.parse(bytes.toString('utf8'))
  } catch {
    return bytes
  }
  if (isRecord(document) === false || isRecord(document.tables?.workspaces) === false) return bytes
  for (const entry of Object.values(document.tables.workspaces)) {
    if (isRecord(entry) === false || typeof entry.path !== 'string') continue
    entry.path = toNativeSlashes(canonicalPath(entry.path, map))
  }
  return Buffer.from(JSON.stringify(document, undefined, 2) + '\n', 'utf8')
}

/** Plain-object guard for documents read off disk. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && Array.isArray(value) === false
}

/**
 * Merge a pulled workspace registry into the local one, through the path map.
 *
 * A registry is not a file to overwrite: overwriting it replaces this device's
 * sidebar with the other device's absolute paths, which is exactly what a user
 * with their own workspace layout does not want. The merge keeps every local
 * workspace, rewrites incoming paths through the map, and unions session ids
 * into an existing workspace that already points at the mapped path.
 * @param {Buffer} localBytes
 * @param {Buffer} remoteBytes
 * @param {Array<{from: string, to: string}>|undefined} map
 * @returns {Buffer}
 */
export function mergeWorkspaceRegistry(localBytes, remoteBytes, map) {
  let local
  let remote
  try {
    local = JSON.parse(localBytes.toString('utf8'))
    remote = JSON.parse(remoteBytes.toString('utf8'))
  } catch {
    // An unparsable local document cannot be merged field by field; the caller
    // has already backed it up, and the incoming one is at least coherent.
    return remoteBytes
  }
  if (isRecord(local) === false || isRecord(remote) === false) return remoteBytes
  local.tables = isRecord(local.tables) ? local.tables : {}
  local.tables.workspaces = isRecord(local.tables.workspaces) ? local.tables.workspaces : {}
  local.global = isRecord(local.global) ? local.global : {}
  local.global.workspaceIds = Array.isArray(local.global.workspaceIds)
    ? local.global.workspaceIds
    : Object.keys(local.tables.workspaces)
  const remoteWorkspaces = isRecord(remote.tables?.workspaces) ? remote.tables.workspaces : {}

  const idByPath = new Map()
  for (const [id, entry] of Object.entries(local.tables.workspaces)) {
    if (isRecord(entry) === false) continue
    idByPath.set(normalizePath(entry.path ?? ''), id)
  }

  let added = 0
  let merged = 0
  for (const [remoteId, entry] of Object.entries(remoteWorkspaces)) {
    if (isRecord(entry) === false) continue
    const path = toNativeSlashes(localPathFor(String(entry.path ?? ''), map))
    if (path === '') continue
    const existingId = idByPath.get(normalizePath(path))
    if (existingId !== undefined) {
      const target = local.tables.workspaces[existingId]
      const ids = new Set([...(Array.isArray(target.sessionIds) ? target.sessionIds : []), ...(Array.isArray(entry.sessionIds) ? entry.sessionIds : [])])
      target.sessionIds = [...ids]
      merged += 1
      continue
    }
    const id = Object.hasOwn(local.tables.workspaces, remoteId) ? randomUUID() : String(remoteId)
    local.tables.workspaces[id] = { ...entry, path }
    idByPath.set(normalizePath(path), id)
    if (local.global.workspaceIds.includes(id) === false) local.global.workspaceIds.push(id)
    added += 1
  }

  for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
    const incoming = Array.isArray(remote.global?.[key]) ? remote.global[key] : []
    const current = Array.isArray(local.global[key]) ? local.global[key] : []
    local.global[key] = [...new Set([...current, ...incoming])]
  }

  const bytes = Buffer.from(JSON.stringify(local, undefined, 2) + '\n', 'utf8')
  return { bytes, added, merged }
}

/** Recover the session index from a fetched `vault.json`. */
export function parseManifest(bytes) {
  try {
    const manifest = JSON.parse(Buffer.from(bytes).toString('utf8'))
    if (manifest?.kind !== 'dsh-qiniu-sync') return undefined
    return manifest
  } catch {
    return undefined
  }
}

/**
 * Whether a remote session artifact is an append-only extension of a local one.
 *
 * Session logs never rewrite history, so two copies of one session are almost
 * always a prefix and a longer prefix. Deciding that numerically (event count
 * plus a prefix check on the decoded lines) lets the pull take the longer copy
 * without asking, and reserves the conflict prompt for genuinely divergent
 * histories.
 * @param {Buffer} localBytes
 * @param {Buffer} remoteBytes
 * @param {'zstd'|'none'} compression
 * @returns {'identical'|'remote-superset'|'local-superset'|'divergent'}
 */
export function compareSessionLogs(localBytes, remoteBytes, compression) {
  if (localBytes.equals(remoteBytes)) return 'identical'
  let localLines
  let remoteLines
  try {
    localLines = decodeLog(localBytes, compression).split('\n').filter((line) => line.trim() !== '')
    remoteLines = decodeLog(remoteBytes, compression).split('\n').filter((line) => line.trim() !== '')
  } catch {
    return 'divergent'
  }
  if (localLines.length === 0 || remoteLines.length === 0) return 'divergent'
  if (localLines[0] !== remoteLines[0]) return 'divergent'
  const localIsPrefix = localLines.length <= remoteLines.length && localLines.every((line, index) => line === remoteLines[index])
  if (localIsPrefix) return localLines.length === remoteLines.length ? 'identical' : 'remote-superset'
  const remoteIsPrefix = remoteLines.length < localLines.length && remoteLines.every((line, index) => line === localLines[index])
  if (remoteIsPrefix) return 'local-superset'
  return 'divergent'
}

/** Header of a remote artifact without decoding the whole log. */
export function remoteSessionHeader(bytes, compression) {
  const summary = summarizeLog(bytes, compression)
  return { header: summary.header, eventCount: summary.eventCount, lastSeq: summary.lastSeq, lastTime: summary.lastTime }
}

/** Whether a vault path belongs to a section. */
export function sectionOfPath(path) {
  if (path.startsWith('sessions/')) return 'sessions'
  if (path.startsWith('skills/')) return 'skills'
  if (path.startsWith('files/')) return 'files'
  if (path === 'storages/workspace.json') return 'workspaces'
  if (path.startsWith('presets/')) return 'presets'
  if (path.startsWith('profile/')) return 'plugins'
  if (path.startsWith('customization/')) return 'prompt'
  if (path.startsWith('credentials/')) return 'credentials'
  if (path.startsWith('attachments/')) return 'attachments'
  if (path === 'vault.json') return 'manifest'
  return 'unknown'
}

/** A file's parent directories, as forward-slash segments. */
export function parentSegments(path) {
  return toForwardSlashes(path).split('/').slice(0, -1)
}

export { parseHeader, summarizeLog, relativeTo }
