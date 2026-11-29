/**
 * Host half of Qiniu Cloud Sync.
 *
 * One service object owns the operations (status, plan, push, pull, resolve,
 * preferences, cloud browsing); an HTTP route table and an agent tool are two
 * thin adapters over it, so the Settings page and the model can never drift apart
 * in what a "push" means.
 *
 * @module dsh-qiniu-sync/index
 */

import { basename, join } from 'node:path'
import { copyFile, readFile, readdir, stat } from 'node:fs/promises'
import { layout } from './lib/paths.js'
import {
  DEFAULT_PREFERENCES,
  PreferencesStore,
  ensureDevice,
  liveSessionIds,
  planSync,
  pruneBackups,
  pullNow,
  pushNow,
  readRemoteManifest,
  resolveConflict,
  countLocalSections,
  describeSession,
} from './lib/engine.js'
import { QINIU_REGIONS, QiniuVault, normalizePrefix, MAX_OBJECT_BYTES } from './lib/s3.js'
import { parseManifest, scanLocalSessions, skillRoots, workspacePaths, SECTIONS } from './lib/vault.js'
import { nextRun, describeSchedule, parseClock } from './lib/schedule-next.js'
import { ensureDir, exists, formatBytes, readJson, writeFileAtomic, writeJsonAtomic } from './lib/util.js'
import { canonicalPath, cleanPathMapEntry, localPathFor, normalizePath, pathKey, safeLabel, toForwardSlashes } from './lib/paths.js'

/** Loader plugin name. */
export const name = 'dsh-qiniu-sync'

/** Host services the plugin consumes. Every one is optional in `apply`. */
export const inject = ['tools']

/** Route prefix served to the Settings page. */
const ROUTE = '/plugins/dsh-qiniu-sync'
/** Largest body accepted: a preferences save, never a vault upload. */
const MAX_BODY_BYTES = 256 * 1024

/** Credential record names. The Key pair never reaches the browser. */
const ACCESS_KEY_REF = 'QINIU_ACCESS_KEY'
const SECRET_KEY_REF = 'QINIU_SECRET_KEY'

/** A typed failure that the route layer turns into a 4xx instead of a 500. */
class InputError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'InputError'
    this.status = status
  }
}

/**
 * Activate the plugin.
 * @param {any} ctx Host plugin context
 * @param {any} config row configuration
 */
export function apply(ctx, config = {}) {
  const logger = createLogger()
  const paths = layout()
  const preferences = new PreferencesStore(paths, logger)
  /** Operations run one at a time: two concurrent pushes would fight one manifest. */
  let busy = null
  /** Last verify/status outcome, so the page can explain a failure without retrying. */
  let lastRemote = null

  /** What the running operation is, in words a user can act on. */
  const busyLabels = {
    push: '正在上传',
    pull: '正在下载并安装',
    plan: '正在对比差异',
    verify: '正在连接七牛云',
    resolve: '正在解决冲突',
    'auto-pull': '启动时的自动拉取',
    'scheduled-pull': '定时拉取',
    'files-restore': '正在恢复产出文件',
  }

  const serialize = (label, operation) => {
    if (busy !== null) {
      return Promise.reject(new InputError(`后台正在执行同步任务（${busyLabels[busy] ?? busy}），请稍后重试`, 409))
    }
    busy = label
    return Promise.resolve()
      .then(operation)
      .finally(() => {
        busy = null
      })
  }

  const credentialStore = () => {
    try {
      return ctx.get('credentials')
    } catch {
      return undefined
    }
  }

  /** One credential value: Host store first, then the environment. */
  const credentialValue = async (ref, envName) => {
    const credentials = credentialStore()
    if (credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(ref)
        if (typeof resolved?.value === 'string' && resolved.value.trim() !== '') {
          return { value: resolved.value.trim(), source: `凭据库 ${ref}` }
        }
      } catch {
        // A credential backend without this ref is not a failure worth reporting.
      }
    }
    const fromEnv = process.env[envName]
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      return { value: fromEnv.trim(), source: `环境变量 ${envName}` }
    }
    return { value: undefined, source: null }
  }

  /** Both halves of the Qiniu Key pair, each with where it came from. */
  const keyPair = async () => {
    const [access, secret] = await Promise.all([
      credentialValue(ACCESS_KEY_REF, 'QINIU_ACCESS_KEY'),
      credentialValue(SECRET_KEY_REF, 'QINIU_SECRET_KEY'),
    ])
    return {
      accessKey: access.value,
      secretKey: secret.value,
      hasAccessKey: access.value !== undefined,
      hasSecretKey: secret.value !== undefined,
      source: access.source ?? secret.source ?? null,
    }
  }

  /** Save or clear the Key pair. An empty string keeps the stored value. */
  const saveKeyPair = async (body) => {
    const credentials = credentialStore()
    if (credentials === undefined) throw new InputError('这个环境没有凭据服务，无法保存七牛云密钥')
    const access = body?.accessKey
    const secret = body?.secretKey
    if (typeof access !== 'string' && access !== null && access !== undefined) throw new InputError('accessKey 必须是字符串或 null')
    if (typeof secret !== 'string' && secret !== null && secret !== undefined) throw new InputError('secretKey 必须是字符串或 null')
    const applied = []
    const cleared = []
    if (typeof access === 'string' && access.trim() !== '') {
      await credentials.set(ACCESS_KEY_REF, access.trim())
      applied.push('accessKey')
    } else if (access === null) {
      try {
        await credentials.unset(ACCESS_KEY_REF)
      } catch {
        // An absent reference is already cleared.
      }
      cleared.push('accessKey')
    }
    if (typeof secret === 'string' && secret.trim() !== '') {
      await credentials.set(SECRET_KEY_REF, secret.trim())
      applied.push('secretKey')
    } else if (secret === null) {
      try {
        await credentials.unset(SECRET_KEY_REF)
      } catch {
        // An absent reference is already cleared.
      }
      cleared.push('secretKey')
    }
    return { applied, cleared }
  }

  /** The configured transport, or a typed failure naming what is missing. */
  const vault = async () => {
    const stored = await preferences.load()
    const bucket = String(stored.bucket ?? '').trim()
    if (bucket === '') {
      throw new InputError('还没有配置七牛云空间。请在设置页填写空间名称（bucket）、区域与 Endpoint', 400)
    }
    const keys = await keyPair()
    if (keys.hasAccessKey === false || keys.hasSecretKey === false) {
      throw new InputError('还没有配置七牛云密钥。请在设置页填写 AccessKey 与 SecretKey', 400)
    }
    return {
      vault: new QiniuVault({
        endpoint: stored.endpoint,
        region: stored.region,
        bucket,
        prefix: stored.prefix,
        pathStyle: stored.pathStyle !== false,
        accessKey: keys.accessKey,
        secretKey: keys.secretKey,
        log: logger,
      }),
      stored,
    }
  }

  /** Counts and size of what a push would carry. */
  const describeLocal = async (stored) => {
    const scan = await scanLocalSessions({ home: paths.home })
    let bytes = 0
    for (const session of scan.sessions) bytes += session.size
    let backups = 0
    try {
      backups = (await readdir(paths.backupsDir)).length
    } catch {
      backups = 0
    }
    const document = (await readJson(paths.workspaceFile))?.document
    const sections = await countLocalSections(paths, document, { fileRoots: stored?.fileRoots, pathMap: stored?.pathMap })
    return {
      sessions: scan.sessions.length,
      bytes,
      newest: scan.sessions[0]?.lastTime ?? null,
      backups,
      skipped: scan.skipped.length,
      sections: Object.fromEntries(sections),
      skillRoots: skillRoots(paths, document)
        .filter((root) => root.label === 'user' || root.label === 'agents')
        .map((root) => ({ label: root.label, dir: root.dir })),
      fileRoots: (Array.isArray(stored?.fileRoots) ? stored.fileRoots : []).map((root) => ({
        path: String(root.path ?? ''),
        name: safeLabel(root.label ?? basename(String(root.path ?? '')), 'root'),
        label: fileRootLabel(root, stored?.pathMap) ?? '',
      })),
    }
  }

  /**
   * Everything the Settings page needs in one round trip.
   *
   * The cloud probe is **cached**, not repeated on every read: the page calls
   * this after every action, and a bucket that is slow (or a proxy that drops
   * the connection) must never make an unrelated toggle look frozen. `probe=1`
   * forces a fresh check, which is what the "刷新云端状态" button sends.
   * @param {object} body unused for a GET
   * @param {{probe?: string}} query
   */
  const status = async (body = {}, query = {}) => {
    const stored = await preferences.load()
    const device = await ensureDevice(paths)
    const keys = await keyPair()
    const local = await describeLocal(stored)
    const configured = String(stored.bucket ?? '').trim() !== '' && keys.hasAccessKey && keys.hasSecretKey
    const force = query?.probe === '1'
    const cached = lastRemote
    const fresh = cached !== null && Date.now() - (cached.checkedAtMs ?? 0) < 60_000
    let remote
    if (configured === false) {
      remote = {
        configured: false,
        ok: false,
        code: null,
        error: String(stored.bucket ?? '').trim() === '' ? '还没有填写空间名称' : '还没有填写七牛云密钥',
        bucket: stored.bucket ?? '',
        prefix: normalizePrefix(stored.prefix),
        endpoint: stored.endpoint ?? '',
        region: stored.region ?? '',
        checkedAtMs: Date.now(),
      }
      lastRemote = remote
    } else if (force === false && fresh === true) {
      remote = cached
    } else {
      try {
        const { vault: client } = await vault()
        const probe = await client.stat({ timeoutMs: 12_000, attempts: 2 })
        const manifest = await readRemoteManifest(client)
        remote = {
          configured: true,
          ok: true,
          code: null,
          bucket: client.bucket,
          prefix: client.prefix,
          endpoint: `${client.protocol}//${client.host}`,
          region: client.region,
          objects: probe.objects,
          commit: manifest.commit ?? null,
          manifest: manifest.manifest === null
            ? null
            : {
                pushedAt: manifest.manifest.pushedAt,
                device: manifest.manifest.device,
                counts: manifest.manifest.counts,
                files: Array.isArray(manifest.manifest.files) ? manifest.manifest.files.length : 0,
              },
          checkedAtMs: Date.now(),
        }
        lastRemote = remote
      } catch (error) {
        remote = {
          configured: true,
          ok: false,
          code: typeof error?.code === 'string' ? error.code : null,
          bucket: stored.bucket ?? '',
          prefix: normalizePrefix(stored.prefix),
          endpoint: stored.endpoint ?? '',
          region: stored.region ?? '',
          error: error?.message ?? String(error),
          checkedAtMs: Date.now(),
        }
        lastRemote = remote
      }
    }
    const checkedAtMs = remote.checkedAtMs ?? Date.now()
    return {
      ok: true,
      plugin: name,
      device: { id: device.id, label: stored.deviceLabel || device.id, createdAt: device.createdAt },
      preferences: {
        ...stored,
        prefix: normalizePrefix(stored.prefix),
        sections: { ...DEFAULT_PREFERENCES.sections, ...(stored.sections ?? {}) },
        schedule: { ...DEFAULT_PREFERENCES.schedule, ...(stored.schedule ?? {}) },
        fileRoots: Array.isArray(stored.fileRoots) ? stored.fileRoots : [],
      },
      secrets: {
        hasAccessKey: keys.hasAccessKey,
        hasSecretKey: keys.hasSecretKey,
        source: keys.source,
      },
      sections: SECTIONS,
      regions: QINIU_REGIONS,
      local,
      remote: { ...withoutInternal(remote), checkedAt: new Date(checkedAtMs).toISOString() },
      busy,
      paths: {
        home: paths.home,
        sessions: paths.sessionsRoot,
        backups: paths.backupsDir,
        staging: paths.stagingDir,
        downloads: paths.downloadsDir,
      },
    }
  }

  /** Copy a local file aside before a download overwrites it. */
  const backupLocalFile = async (target) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const flat = toForwardSlashes(target).replace(/^\/+/, '').split('/').slice(-3).join('_').replace(/[\\/:*?"<>|]/g, '_')
    await ensureDir(paths.backupsDir)
    const base = join(paths.backupsDir, `${stamp}__${flat}`)
    await copyFile(target, base)
    await writeJsonAtomic(`${base}.meta.json`, { source: target, at: new Date().toISOString() }, 0o600)
    return base
  }

  /** Register the HTTP surface used by the Settings page. */
  const registerRoutes = (server) => {
    const route = (suffix, handler, method = 'POST') => {
      server.webServer.register({
        kind: 'exact',
        path: `${ROUTE}${suffix}`,
        handler: (req, res) => {
          void respond(req, res, handler, method)
        },
      })
    }

    route('/status', status, 'GET')

    route('/preferences', async (body) => {
      const patch = body?.preferences
      if (patch === undefined || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new InputError('请求体缺少 preferences 对象')
      }
      const cleaned = { ...patch }
      if (typeof patch.bucket === 'string') cleaned.bucket = patch.bucket.trim()
      if (typeof patch.endpoint === 'string') cleaned.endpoint = patch.endpoint.trim()
      if (typeof patch.region === 'string') cleaned.region = patch.region.trim()
      if (typeof patch.prefix === 'string') cleaned.prefix = normalizePrefix(patch.prefix)
      if (Array.isArray(patch.pathMap)) {
        cleaned.pathMap = patch.pathMap
          .map((entry) => cleanPathMapEntry(entry))
          .filter((entry) => entry !== undefined)
          .slice(0, 24)
      }
      if (Array.isArray(patch.fileRoots)) {
        cleaned.fileRoots = patch.fileRoots
          .filter((root) => root !== null && typeof root === 'object' && typeof root.path === 'string' && root.path.trim() !== '')
          .slice(0, 24)
          .map((root) => ({ path: root.path.trim(), label: typeof root.label === 'string' ? root.label.trim().slice(0, 60) : '' }))
      }
      const saved = await preferences.save(cleaned)
      return { ok: true, preferences: saved }
    })

    // ── 七牛云密钥 ────────────────────────────────────────────────────────────
    route('/secrets', async (body) => {
      const result = await saveKeyPair(body)
      return { ok: true, ...result, secrets: await keyPair().then((keys) => ({ hasAccessKey: keys.hasAccessKey, hasSecretKey: keys.hasSecretKey, source: keys.source })) }
    })
    route('/secrets/clear', async () => {
      const result = await saveKeyPair({ accessKey: null, secretKey: null })
      return { ok: true, ...result }
    })

    // ── 连接测试 ─────────────────────────────────────────────────────────────
    // Verifies the values in the form, not the ones already saved: a user who
    // edits the bucket and immediately presses "测试连接" must not be told the
    // old bucket is fine.
    route('/verify', async (body) => {
      const stored = await preferences.load()
      const keys = await keyPair()
      if (keys.hasAccessKey === false || keys.hasSecretKey === false) {
        throw new InputError('还没有保存七牛云密钥：先在「访问密钥」里填 AccessKey 与 SecretKey 并保存', 400)
      }
      const draft = {
        bucket: String(body?.bucket ?? stored.bucket ?? '').trim(),
        endpoint: String(body?.endpoint ?? stored.endpoint ?? '').trim(),
        region: String(body?.region ?? stored.region ?? 'cn-east-1').trim(),
        prefix: normalizePrefix(body?.prefix ?? stored.prefix),
      }
      if (draft.bucket === '') throw new InputError('先填写空间名称（bucket）再测试连接', 400)
      return serialize('verify', async () => {
        const client = new QiniuVault({
          ...draft,
          pathStyle: stored.pathStyle !== false,
          accessKey: keys.accessKey,
          secretKey: keys.secretKey,
          log: logger,
        })
        const probe = await client.stat({ timeoutMs: 12_000, attempts: 2 })
        const listed = await client.listObjects(client.prefix, { max: 5 })
        let manifest = null
        let commit = null
        try {
          const remoteState = await readRemoteManifest(client)
          manifest = remoteState.manifest
          commit = remoteState.commit ?? null
        } catch {
          manifest = null
        }
        lastRemote = {
          configured: true,
          ok: true,
          code: null,
          bucket: client.bucket,
          prefix: client.prefix,
          endpoint: `${client.protocol}//${client.host}`,
          region: client.region,
          objects: probe.objects,
          commit,
          manifest: manifest === null
            ? null
            : {
                pushedAt: manifest.pushedAt,
                device: manifest.device,
                counts: manifest.counts,
                files: Array.isArray(manifest.files) ? manifest.files.length : 0,
              },
          checkedAtMs: Date.now(),
        }
        return {
          ok: true,
          result: {
            ...probe,
            bucket: client.bucket,
            prefix: client.prefix,
            region: client.region,
            endpoint: `${client.protocol}//${client.host}`,
            objectsUnderPrefix: listed.objects.length,
            hasManifest: manifest !== null,
          },
        }
      })
    })

    // ── 计划 / 推送 / 拉取 ───────────────────────────────────────────────────
    route('/plan', async () => {
      const { vault: client, stored } = await vault()
      return serialize('plan', async () => ({
        ok: true,
        plan: await planSync({ vault: client, home: paths.home, profile: paths.profile, config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap } }),
      }))
    })

    route('/push', async (body) => {
      const { vault: client, stored } = await vault()
      const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : undefined
      if (stored.sections?.credentials === true && (passphrase === undefined || passphrase === '')) {
        throw new InputError('已开启「API 凭据」同步：请先填写至少 8 位加密口令再推送（本次没有上传任何文件；也可以先关掉该分区）', 400)
      }
      return serialize('push', async () => {
        const result = await pushNow({
          vault: client,
          home: paths.home,
          profile: paths.profile,
          config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap },
          deviceLabel: stored.deviceLabel,
          passphrase,
          message: typeof body?.message === 'string' ? body.message : undefined,
        })
        await preferences.save({ lastSyncAt: new Date().toISOString(), lastCommit: result.commit ?? null, lastDirection: 'push' })
        return { ok: true, result }
      })
    })

    route('/pull', async (body) => {
      const { vault: client, stored } = await vault()
      return serialize('pull', async () => {
        const result = await pullNow({
          vault: client,
          home: paths.home,
          profile: paths.profile,
          config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap },
          liveSessionIds: liveSessionIds(ctx),
          passphrase: typeof body?.passphrase === 'string' ? body.passphrase : undefined,
          force: body?.force === true,
          keepBackups: stored.keepBackups,
        })
        await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'pull' })
        return { ok: true, result }
      })
    })

    route('/resolve', async (body) => {
      const { vault: client } = await vault()
      const choice = body?.choice
      if (choice !== 'local' && choice !== 'remote') throw new InputError('choice 只能是 local 或 remote')
      return serialize('resolve', async () => {
        const result = await resolveConflict({ vault: client, home: paths.home, profile: paths.profile, conflict: body.conflict, choice })
        return { ok: true, result }
      })
    })

    // ── 路径映射：把云端的工作区路径对到本机 ────────────────────────────────
    route('/path-map/suggest', async () => {
      const stored = await preferences.load()
      const { vault: client } = await vault()
      const remoteBytes = await client.readPath('storages/workspace.json')
      const localDocument = (await readJson(paths.workspaceFile))?.document
      const local = workspacePaths(localDocument)
      if (remoteBytes === undefined) return { ok: true, suggestions: [], remote: [], local }
      let remoteDocument
      try {
        remoteDocument = JSON.parse(remoteBytes.toString('utf8'))
      } catch {
        throw new InputError('云端的工作区注册表不是合法 JSON，无法据此建议映射')
      }
      const remote = workspacePaths(remoteDocument)
      const map = Array.isArray(stored.pathMap) ? stored.pathMap : []
      const tail = (value) => normalizePath(value).split('/').filter((segment) => segment !== '').slice(-2).join('/')
      const suggestions = []
      for (const remotePath of remote) {
        if (local.some((candidate) => normalizePath(candidate) === normalizePath(remotePath))) continue
        if (localPathFor(remotePath, map) !== remotePath) continue
        const match = local.find((candidate) => tail(candidate) === tail(remotePath))
        if (match !== undefined) suggestions.push({ from: remotePath, to: match, reason: '结尾同名的工作区' })
      }
      return { ok: true, suggestions, remote, local, pathMap: map }
    })

    // ── 本机会话 ─────────────────────────────────────────────────────────────
    route('/sessions/local', async () => {
      const scan = await scanLocalSessions({ home: paths.home })
      return {
        ok: true,
        root: scan.root,
        sessions: scan.sessions.slice(0, 300).map(describeSession),
        total: scan.sessions.length,
        skipped: scan.skipped.slice(0, 20),
      }
    })

    // ── 云端内容 ─────────────────────────────────────────────────────────────
    route('/cloud', async (body) => {
      const { vault: client } = await vault()
      const limit = Math.max(1, Math.min(2000, Number(body?.limit) || 800))
      const listed = await client.listObjects(client.prefix, { max: limit })
      const rows = []
      const groups = new Map()
      for (const object of listed.objects) {
        const path = client.pathFor(object.key)
        if (path === undefined || path === '') continue
        const section = path.split('/')[0]
        groups.set(section, (groups.get(section) ?? 0) + 1)
        rows.push({ path, key: object.key, size: object.size, at: object.lastModified, section })
      }
      let manifest = null
      try {
        manifest = parseManifest(await client.manifest()) ?? null
      } catch {
        manifest = null
      }
      return {
        ok: true,
        bucket: client.bucket,
        prefix: client.prefix,
        truncated: listed.truncated,
        total: rows.length,
        groups: [...groups.entries()].map(([section, count]) => ({ section, count })),
        manifest: manifest === null ? null : { pushedAt: manifest.pushedAt, device: manifest.device, counts: manifest.counts },
        rows,
      }
    })

    route('/cloud/download', async (body) => {
      const { vault: client, stored } = await vault()
      const requested = String(body?.key ?? '')
      if (requested === '') throw new InputError('缺少要下载的对象 key')
      const key = requested.startsWith(client.prefix) ? requested : client.keyFor(requested)
      if (key.startsWith(client.prefix) === false) throw new InputError('只能下载这个前缀下的对象')
      const bytes = await client.getObject(key)
      if (bytes === undefined) throw new InputError('云端没有这个对象', 404)
      if (bytes.length > MAX_OBJECT_BYTES) throw new InputError('对象过大，无法在页面里下载', 413)
      const relative = (client.pathFor(key) ?? key).split('/').filter((segment) => segment !== '' && segment !== '.' && segment !== '..').join('/')
      // `into: 'root'` restores an output-file object back into the local
      // directory it was archived from, when one is configured for that root.
      let target
      let restoredInto = null
      if (body?.into === 'root' && relative.startsWith('files/')) {
        const segments = relative.split('/')
        const rootLabel = segments[2]
        const localRoot = findFileRoot(stored.fileRoots, stored.pathMap, rootLabel)
        if (localRoot !== undefined) {
          target = join(localRoot, segments.slice(3).join('/'))
          restoredInto = localRoot
        }
      }
      target = target ?? join(paths.downloadsDir, relative)
      await ensureDir(join(target, '..'))
      if (restoredInto !== null && (await exists(target))) await backupLocalFile(target)
      await writeFileAtomic(target, bytes, restoredInto === null ? 0o644 : 0o600)
      return { ok: true, target, bytes: bytes.length, pretty: formatBytes(bytes.length), restoredInto }
    })

    // ── 产出文件：整目录恢复到本机 ───────────────────────────────────────────
    route('/files/restore', async (body) => {
      const { vault: client, stored } = await vault()
      const label = String(body?.label ?? '').trim()
      const device = String(body?.device ?? '').trim()
      if (label === '') throw new InputError('缺少要恢复的云端目录')
      return serialize('files-restore', async () => {
        const manifest = parseManifest(await client.manifest()) ?? null
        const entry = (manifest?.fileRoots ?? []).find((row) => row.label === label && (device === '' || row.device === device))
        const targetDevice = device || entry?.device || ''
        if (targetDevice === '') throw new InputError('无法确定这个云端目录属于哪台设备，请刷新云端内容后重试')
        let root = findFileRoot(stored.fileRoots, stored.pathMap, label)
        let created = false
        if (root === undefined && entry !== undefined) {
          // The folder exists on this machine only as a mapping target: restore
          // into it and create it, instead of refusing.
          const mapped = localPathFor(entry.canonical, stored.pathMap)
          if (mapped !== entry.canonical) {
            root = mapped
            created = true
          }
        }
        if (root === undefined) {
          throw new InputError('本机没有这个目录：先在「产出文件目录」里添加本机要恢复到的文件夹，或先加一条路径映射再恢复', 400)
        }
        const prefix = `files/${targetDevice}/${label}/`
        const listed = await client.listObjects(client.keyFor(prefix), { max: 2000 })
        let restored = 0
        let skipped = 0
        let bytes = 0
        for (const object of listed.objects) {
          const relative = (client.pathFor(object.key) ?? '').slice(prefix.length)
          const segments = relative.split('/').filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
          if (segments.length === 0) continue
          const data = await client.getObject(object.key)
          if (data === undefined) {
            skipped += 1
            continue
          }
          const target = join(root, segments.join('/'))
          await ensureDir(join(target, '..'))
          if (await exists(target)) await backupLocalFile(target)
          await writeFileAtomic(target, data, 0o600)
          restored += 1
          bytes += data.length
        }
        return {
          ok: true,
          result: { root, restored, skipped, bytes, pretty: formatBytes(bytes), truncated: listed.truncated, created },
        }
      })
    })

    // ── 备份 ─────────────────────────────────────────────────────────────────
    route('/backups', async () => {
      let entries = []
      try {
        entries = await readdir(paths.backupsDir)
      } catch {
        entries = []
      }
      const files = []
      for (const entry of entries) {
        if (entry.endsWith('.meta.json')) continue
        const absolute = join(paths.backupsDir, entry)
        try {
          const info = await stat(absolute)
          // The restore target travels with the row: "还原" without knowing
          // which file it overwrites is a blind destructive action.
          const sidecar = await readJson(`${absolute}.meta.json`)
          files.push({
            name: entry,
            size: info.size,
            time: info.mtimeMs,
            source: typeof sidecar?.source === 'string' ? sidecar.source : null,
          })
        } catch {
          // Raced with a prune.
        }
      }
      files.sort((left, right) => right.time - left.time)
      return { ok: true, backups: files.slice(0, 100), dir: paths.backupsDir }
    }, 'GET')

    route('/prune-backups', async () => {
      const stored = await preferences.load()
      return { ok: true, removed: await pruneBackups(paths.backupsDir, stored.keepBackups ?? 10) }
    })

    route('/restore-backup', async (body) => {
      const backupName = String(body?.name ?? '')
      if (!/^[A-Za-z0-9._:-]+$/.test(backupName)) throw new InputError('备份文件名不合法')
      const source = join(paths.backupsDir, backupName)
      const bytes = await readFile(source)
      const sidecar = await readJson(`${source}.meta.json`)
      if (typeof sidecar?.source !== 'string') {
        throw new InputError('备份缺少源路径记录（.meta.json），无法确定还原位置')
      }
      await ensureDir(join(sidecar.source, '..'))
      await writeFileAtomic(sidecar.source, bytes, 0o600)
      return { ok: true, restored: sidecar.source, bytes: bytes.length }
    })
  }

  ctx.inject(['webServer'], (child) => {
    registerRoutes(child)
    logger(`已注册 HTTP 路由 ${ROUTE}`)
  })

  /** Register the agent-facing tool: same operations, same failures. */
  ctx.inject(['tools'], (child) => {
    child.tools.register({
      name: 'qiniu_sync',
      description: [
        '七牛云同步：把本机的会话记录、Skills、Agent 预设、插件清单与工作区产出文件，通过七牛云 Kodo（S3 协议）备份，或在另一台设备上拉取。',
        'action=status 查看本机与云端状态；action=plan 预览差异（不写入）；action=push 推送；action=pull 拉取；action=resolve 解决单个会话冲突；action=cloud 列出云端内容。',
        '推送是幂等的：内容未变的文件不会重复上传。拉取前会备份被覆盖的文件，正在运行的会话只会写入暂存目录。七牛云密钥由设置页管理，模型无法读取。',
      ].join(''),
      parameters: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'plan', 'push', 'pull', 'resolve', 'schedule', 'cloud'],
            description: '要执行的同步操作。',
          },
          choice: {
            type: 'string',
            enum: ['local', 'remote'],
            description: 'action=resolve 时保留哪一侧：local 保留本机版本，remote 采用云端版本。',
          },
          sessionId: { type: 'string', description: 'action=resolve 时冲突的会话 id。' },
          passphrase: { type: 'string', description: '开启凭据同步时用于加解密凭据文件的口令。' },
          force: { type: 'boolean', description: 'action=pull 时覆盖本机改过的技能文件（覆盖前自动备份）。' },
          enabled: { type: 'boolean', description: 'action=schedule 时是否启用定时同步。' },
          kind: { type: 'string', enum: ['interval', 'daily'], description: 'action=schedule 的排程方式。' },
          intervalMinutes: { type: 'integer', description: 'kind=interval 时的间隔分钟数，最小 1。' },
          dailyTime: { type: 'string', description: 'kind=daily 时的时刻，格式 HH:mm。' },
          timeZone: { type: 'string', description: 'kind=daily 时的 IANA 时区，留空用本机时区。' },
          mode: { type: 'string', enum: ['push', 'pull'], description: 'action=schedule 时每次执行推送还是拉取。' },
        },
      },
      output: {
        schema: {
          type: 'object',
          required: ['ok', 'summary'],
          properties: {
            ok: { type: 'boolean' },
            summary: { type: 'string' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: String(value.summary ?? JSON.stringify(value)) }],
      },
      async execute(args) {
        const action = String(args?.action ?? '')
        if (action === 'status') {
          const snapshot = await status()
          return {
            ok: true,
            summary: [
              `本机会话 ${snapshot.local.sessions} 个`,
              snapshot.remote.configured === false
                ? `云端未配置：${snapshot.remote.error}`
                : snapshot.remote.ok
                  ? `七牛云空间 ${snapshot.remote.bucket}（${snapshot.remote.region}）已连接，前缀下已有 ${snapshot.remote.objects} 个对象`
                  : `云端不可用：${snapshot.remote.error}`,
              snapshot.remote.manifest === null || snapshot.remote.manifest === undefined
                ? '云端暂无同步清单'
                : `云端最近推送 ${snapshot.remote.manifest.pushedAt}（来自 ${snapshot.remote.manifest.device?.id ?? '未知设备'}）`,
            ].join('；'),
            status: snapshot,
          }
        }
        if (action === 'plan') {
          const { vault: client, stored } = await vault()
          const plan = await planSync({ vault: client, home: paths.home, profile: paths.profile, config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap } })
          return {
            ok: true,
            summary: `可拉取 ${plan.counts.pullNew + plan.counts.pullAhead} 个会话，可推送 ${plan.counts.pushNew + plan.counts.pushAhead} 个，冲突 ${plan.counts.conflicts} 个`,
            plan,
          }
        }
        if (action === 'push') {
          const { vault: client, stored } = await vault()
          const result = await serialize('push', () => pushNow({
            vault: client,
            home: paths.home,
            profile: paths.profile,
            config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap },
            deviceLabel: stored.deviceLabel,
            passphrase: typeof args?.passphrase === 'string' ? args.passphrase : undefined,
          }))
          return {
            ok: true,
            summary: result.noChanges === true
              ? '云端已是最新，本次没有上传任何文件'
              : `已推送：上传 ${result.written?.length ?? 0} 个文件，跳过 ${result.skipped?.length ?? 0} 个未变文件，版本 ${result.commit ?? '—'}`,
            result,
          }
        }
        if (action === 'pull') {
          const { vault: client, stored } = await vault()
          const result = await serialize('pull', () => pullNow({
            vault: client,
            home: paths.home,
            profile: paths.profile,
            config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap },
            liveSessionIds: liveSessionIds(ctx),
            passphrase: typeof args?.passphrase === 'string' ? args.passphrase : undefined,
            force: args?.force === true,
            keepBackups: stored.keepBackups,
          }))
          return {
            ok: true,
            summary: `已拉取：安装 ${result.installed.length} 个文件，暂存 ${result.staged.length} 个，冲突 ${result.conflicts.length} 个，跳过 ${result.skipped.length} 个`,
            result,
          }
        }
        if (action === 'resolve') {
          const { vault: client } = await vault()
          const choice = args?.choice
          if (choice !== 'local' && choice !== 'remote') throw new InputError('choice 只能是 local 或 remote')
          if (typeof args?.sessionId !== 'string' || args.sessionId === '') throw new InputError('resolve 需要 sessionId')
          const plan = await planSync({ vault: client, home: paths.home, profile: paths.profile, config: {} })
          const conflict = plan.conflicts.find((entry) => entry.id === args.sessionId)
          if (conflict === undefined) throw new InputError(`当前计划里没有会话 ${args.sessionId} 的冲突`)
          const result = await serialize('resolve', () => resolveConflict({
            vault: client,
            home: paths.home,
            profile: paths.profile,
            conflict,
            choice,
          }))
          return { ok: true, summary: `已解决 ${result.id}：保留 ${result.kept === 'local' ? '本机' : '云端'} 版本`, result }
        }
        if (action === 'cloud') {
          const { vault: client } = await vault()
          const listed = await client.listObjects(client.prefix, { max: 200 })
          return {
            ok: true,
            summary: `云端前缀 ${client.prefix} 下最近 ${listed.objects.length} 个对象${listed.truncated ? '（还有更多）' : ''}`,
            objects: listed.objects.map((object) => ({ path: client.pathFor(object.key), size: object.size, at: object.lastModified })),
          }
        }
        if (action === 'schedule') {
          const patch = { schedule: {} }
          if (typeof args?.enabled === 'boolean') patch.schedule.enabled = args.enabled
          if (args?.kind === 'interval' || args?.kind === 'daily') patch.schedule.kind = args.kind
          if (typeof args?.intervalMinutes === 'number') {
            const minutes = Math.round(args.intervalMinutes)
            if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
              throw new InputError('intervalMinutes 必须在 1 到 1440 之间')
            }
            patch.schedule.intervalMinutes = minutes
          }
          if (typeof args?.dailyTime === 'string') {
            if (parseClock(args.dailyTime) === undefined) throw new InputError('dailyTime 必须是 HH:mm，例如 02:00')
            patch.schedule.dailyTime = args.dailyTime.trim()
          }
          if (typeof args?.timeZone === 'string') patch.schedule.timeZone = args.timeZone.trim()
          if (args?.mode === 'push' || args?.mode === 'pull') patch.schedule.mode = args.mode
          const saved = await preferences.save(patch)
          return {
            ok: true,
            summary: saved.schedule.enabled === true
              ? `定时同步已开启：${describeSchedule(saved.schedule)}`
              : '定时同步已关闭',
            schedule: saved.schedule,
          }
        }
        throw new InputError(`未知 action：${action}`)
      },
    })
  })

  // A pull on start is what makes the second device feel like "logging in": the
  // user opens the app and their sessions are already there.
  ctx.inject(['webServer'], (child) => {
    child.effect(() => {
      let cancelled = false
      void (async () => {
        const stored = await preferences.load()
        if (stored.autoPullOnStart !== true) return
        if (String(stored.bucket ?? '') === '') return
        if (cancelled) return
        try {
          const { vault: client } = await vault()
          await serialize('auto-pull', () => pullNow({
            vault: client,
            home: paths.home,
            profile: paths.profile,
            config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap },
            liveSessionIds: liveSessionIds(ctx),
            keepBackups: stored.keepBackups,
          }))
          await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'pull' })
          logger('启动自动拉取完成')
        } catch (error) {
          logger(`启动自动拉取跳过：${error?.message ?? error}`)
        }
      })()
      return () => {
        cancelled = true
      }
    })
  })

  /**
   * Auto-push on idle.
   *
   * "Idle" is the turn boundary the Host already publishes: `turn/end` fires once
   * per finished turn, after the assistant's work is committed. Debouncing it
   * means a burst of quick turns costs one push, and the push runs in the
   * background so a slow network never blocks the model loop.
   */
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    void (async () => {
      const stored = await preferences.load()
      if (stored.autoPushOnIdle !== true) return
      await backgroundSync(stored, 'idle')
    })()
  })

  /**
   * One background sync pass, shared by the idle hook and the timer.
   * @param {object} stored preferences snapshot
   * @param {'idle'|'timer'} trigger
   */
  const backgroundSync = async (stored, trigger) => {
    if (String(stored.bucket ?? '') === '') return undefined
    if (busy !== null) return undefined
    if (stored.schedule?.onlyWhenIdle === true && anyAgentRunning() === true) {
      logger(`${trigger === 'timer' ? '定时' : '回合结束'}同步跳过：有会话正在运行`)
      return undefined
    }
    try {
      const { vault: client } = await vault()
      if (trigger === 'timer' && stored.schedule?.mode === 'pull') {
        const pulled = await serialize('scheduled-pull', () => pullNow({
          vault: client,
          home: paths.home,
          profile: paths.profile,
          config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap },
          liveSessionIds: liveSessionIds(ctx),
          keepBackups: stored.keepBackups,
        }))
        await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'pull' })
        logger(`定时拉取完成：安装 ${pulled.installed.length}，暂存 ${pulled.staged.length}`)
        return pulled
      }
      const result = await pushNow({
        vault: client,
        home: paths.home,
        profile: paths.profile,
        config: { sections: stored.sections, fileRoots: stored.fileRoots, pathMap: stored.pathMap },
        deviceLabel: stored.deviceLabel,
      })
      if (result.noChanges === true) {
        // Still worth recording: a user opening Settings wants to see that the
        // timer ran and found nothing, not a stale timestamp from days ago.
        await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'push' })
        return result
      }
      await preferences.save({ lastSyncAt: new Date().toISOString(), lastCommit: result.commit ?? null, lastDirection: 'push' })
      logger(`${trigger === 'timer' ? '定时' : '回合结束'}自动推送：上传 ${result.written?.length ?? 0} 个文件`)
      return result
    } catch (error) {
      logger(`${trigger === 'timer' ? '定时' : '回合结束'}自动同步跳过：${error?.message ?? error}`)
      return undefined
    }
  }

  /** Whether any live Agent is mid-turn right now. */
  const anyAgentRunning = () => {
    try {
      const agents = ctx.get('agents')
      for (const agent of agents?.list?.() ?? []) {
        if (agent?.status === 'running') return true
      }
    } catch {
      // No agent registry: nothing can be running from this plugin's viewpoint.
    }
    return false
  }

  /**
   * Scheduled background sync.
   *
   * Deliberately NOT built on the Host `schedule` service: that service delivers
   * reminders into a Session's inbox, which wakes the Agent and spends model
   * tokens on a maintenance job that should never touch the conversation.
   *
   * The interval is re-armed on every preference change, so editing the number in
   * Settings takes effect immediately instead of after the old interval expires.
   */
  ctx.inject(['timer'], (child) => {
    child.effect(() => {
      let timer = undefined
      let disposed = false

      const clear = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }

      const arm = async () => {
        clear()
        if (disposed) return
        const stored = await preferences.load()
        if (stored.schedule?.enabled !== true) return
        if (String(stored.bucket ?? '') === '') return

        const scheduleNext = async () => {
          if (disposed) return
          const current = await preferences.load()
          if (current.schedule?.enabled !== true) return
          const plan = nextRun(current.schedule, new Date())
          if (plan.missed === true) {
            logger(`补跑错过的定时同步（原定 ${plan.at?.toISOString() ?? '—'}）`)
            await backgroundSync(current, 'timer')
            if (disposed) return
            const follow = nextRun(current.schedule, new Date())
            timer = setTimeout(scheduleNext, follow.delayMs)
            timer?.unref?.()
            return
          }
          timer = setTimeout(async () => {
            if (disposed) return
            const latest = await preferences.load()
            if (latest.schedule?.enabled === true) await backgroundSync(latest, 'timer')
            await scheduleNext()
          }, plan.delayMs)
          timer?.unref?.()
        }

        await scheduleNext()
        logger(`定时同步已排程：${describeSchedule(stored.schedule)}`)
      }

      void arm()
      const stop = preferences.subscribe?.(() => {
        void arm()
      })
      return () => {
        disposed = true
        clear()
        stop?.()
      }
    })
  })

  logger(`已就绪；DSH_HOME=${paths.home}，备份目录 ${paths.backupsDir}，设备标识 ${pathKey(paths.home).slice(0, 6)}`)
}

/** One JSON response for every route, with the failure class preserved. */
async function respond(req, res, handler, method) {
  try {
    if (req.method !== method && !(method === 'GET' && req.method === 'POST')) {
      res.writeHead(405, { Allow: method, 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: `只接受 ${method}` }))
      return
    }
    if (isLoopback(req) === false) throw new InputError('只接受本机请求', 403)
    if (isSameOrigin(req) === false) throw new InputError('拒绝跨站请求', 403)
    const query = Object.fromEntries(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams)
    const body = method === 'GET' ? {} : await readJsonBody(req)
    const value = await handler(body, query)
    json(res, 200, value)
  } catch (error) {
    const status = error instanceof InputError ? error.status : error?.status === 404 ? 404 : error?.status === 401 || error?.status === 403 ? 400 : 502
    // The store's own error code is what lets the page say "AccessKey 不存在"
    // instead of printing a raw request line, so it travels with the message.
    const code = typeof error?.code === 'string' ? error.code : null
    json(res, status, { ok: false, error: error?.message ?? String(error), code })
  }
}

/**
 * The local directory one archived file root maps to, or undefined.
 *
 * The vault stores `files/<device>/<pathKey>-<label>/…`; this is the inverse, so
 * "下载到对应目录" can put an archived file back where it came from.
 * @param {Array<{path: string, label?: string}>|undefined} roots
 * @param {Array<{from: string, to: string}>|undefined} map
 * @param {string} rootLabel
 */
function fileRootLabel(root, map) {
  const absolute = String(root?.path ?? '').trim()
  if (absolute === '') return undefined
  return `${pathKey(canonicalPath(absolute, map))}-${safeLabel(root.label ?? basename(absolute))}`
}

function findFileRoot(roots, map, rootLabel) {
  for (const root of Array.isArray(roots) ? roots : []) {
    if (fileRootLabel(root, map) === rootLabel) return String(root.path).trim()
  }
  return undefined
}

/** Drop the cache bookkeeping key so it never reaches a JSON payload. */
function withoutInternal(value) {
  const { checkedAtMs, ...rest } = value
  return rest
}

function json(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function isSameOrigin(req) {
  const site = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') return false
  const authorityOf = (value) => {
    try {
      const parsed = new URL(value)
      const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
      return `${parsed.hostname.toLowerCase()}:${port}`
    } catch {
      return null
    }
  }
  const host = String(req.headers?.host ?? '')
  const own = host === '' ? null : authorityOf(`http://${host}`)
  for (const header of ['origin', 'referer']) {
    const value = req.headers?.[header]
    if (typeof value !== 'string' || value === '') continue
    if (value === 'null') return false
    const seen = authorityOf(value)
    if (seen === null) return false
    if (own === null) return false
    if (seen !== own) return false
  }
  return true
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new InputError('请求体过大', 413)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('请求体必须为 JSON 对象')
    return body
  } catch (error) {
    if (error instanceof InputError) throw error
    throw new InputError('请求体不是合法 JSON')
  }
}

function createLogger() {
  const prefix = '[dsh-qiniu-sync]'
  return (line) => {
    try {
      console.log(`${prefix} ${line}`)
    } catch {
      // A closed stdout must not break the plugin.
    }
  }
}

/** Exported for tests and for the Client's status card. */
export const meta = { name, route: ROUTE, version: '1.0.0' }
