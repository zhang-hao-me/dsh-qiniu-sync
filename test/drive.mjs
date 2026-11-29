/**
 * Offline end-to-end checks for dsh-qiniu-sync.
 *
 * No network, no Qiniu account: the object store is a local HTTP server that
 * verifies every request's AWS Signature V4 before accepting it, so the transport
 * is exercised exactly as it would be against Kodo (path style, signed headers,
 * ListObjectsV2, PUT/GET/DELETE).
 *
 *   node test/drive.mjs
 */

import { createServer } from 'node:http'
import { createHash, createHmac } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { zstdCompressSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

import { QiniuVault, signRequest, normalizeEndpoint, normalizePrefix, encodeKey, QINIU_REGIONS } from '../lib/s3.js'
import { collectVault, compareSessionLogs, summarizeLog, encryptBytes, decryptBytes, mergeWorkspaceRegistry, parseManifest, sessionVaultProject } from '../lib/vault.js'
import { planSync, pullNow, pushNow, ensureDevice, pruneBackups, resolveConflict, DEFAULT_PREFERENCES } from '../lib/engine.js'
import { nextRun, parseClock, describeSchedule } from '../lib/schedule-next.js'
import { applyPathMap, canonicalPath, layout, localPathFor, pathKey, projectKey } from '../lib/paths.js'
import { exists, sha256 } from '../lib/util.js'

const ACCESS_KEY = 'test-access-key'
const SECRET_KEY = 'test-secret-key'
const REGION = 'cn-east-1'
const BUCKET = 'dsh-test'

const results = []
const assert = (condition, message) => {
  if (condition !== true) throw new Error(message)
}
const equal = (actual, expected, message) => {
  if (actual !== expected) throw new Error(`${message}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

async function check(name, operation) {
  try {
    await operation()
    results.push({ ok: true, name })
  } catch (error) {
    results.push({ ok: false, name, error: error?.stack ?? String(error) })
  }
}

// ── the fake object store ────────────────────────────────────────────────────

const store = new Map()
const requests = []

const escapeXml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Recompute the signature from the wire request, the way a real S3 gateway does. */
function verifySignature(req, rawPath, rawQuery, body) {
  const authorization = String(req.headers.authorization ?? '')
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(authorization)
  if (match === null) return { ok: false, reason: 'malformed authorization' }
  const [, accessKey, dateStamp, region, service, signedHeaders, signature] = match
  if (accessKey !== ACCESS_KEY) return { ok: false, reason: 'unknown access key' }
  if (service !== 's3') return { ok: false, reason: `service ${service}` }
  const names = signedHeaders.split(';')
  const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '')
  const canonicalHeaders = names.map((name) => `${name}:${String(req.headers[name] ?? '').trim()}\n`).join('')
  const pairs = rawQuery === '' ? [] : rawQuery.split('&').map((pair) => {
    const index = pair.indexOf('=')
    return index === -1 ? [pair, ''] : [pair.slice(0, index), pair.slice(index + 1)]
  })
  pairs.sort((left, right) => (left[0] === right[0] ? (left[1] < right[1] ? -1 : 1) : left[0] < right[0] ? -1 : 1))
  const canonicalQuery = pairs.map(([key, value]) => `${key}=${value}`).join('&')
  const canonicalRequest = [req.method, rawPath, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const amzDate = String(req.headers['x-amz-date'] ?? '')
  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
  const hmac = (key, text) => createHmac('sha256', key).update(text, 'utf8').digest()
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${SECRET_KEY}`, dateStamp), region), service), 'aws4_request')
  const expected = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  if (expected !== signature) return { ok: false, reason: 'signature mismatch', canonicalRequest }
  return { ok: true }
}

const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const raw = req.url ?? '/'
    const [rawPath, rawQuery = ''] = raw.split('?')
    requests.push({ method: req.method, path: rawPath, query: rawQuery, bytes: body.length })
    const verified = verifySignature(req, rawPath, rawQuery, body)
    if (verified.ok === false) {
      res.writeHead(403, { 'Content-Type': 'application/xml' })
      res.end(`<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code><Message>${escapeXml(verified.reason)}</Message></Error>`)
      return
    }
    const segments = rawPath.split('/').filter((segment) => segment !== '')
    if (segments[0] !== BUCKET) {
      res.writeHead(404, { 'Content-Type': 'application/xml' })
      res.end('<?xml version="1.0"?><Error><Code>NoSuchBucket</Code><Message>no such bucket</Message></Error>')
      return
    }
    const key = segments.slice(1).map((segment) => decodeURIComponent(segment)).join('/')
    const query = new URLSearchParams(rawQuery)

    if (req.method === 'GET' && key === '' && query.get('list-type') === '2') {
      const prefix = query.get('prefix') ?? ''
      const max = Number(query.get('max-keys') ?? 1000)
      const keys = [...store.keys()].filter((candidate) => candidate.startsWith(prefix)).sort()
      const slice = keys.slice(0, max)
      const contents = slice
        .map((candidate) => {
          const value = store.get(candidate)
          return `<Contents><Key>${escapeXml(candidate)}</Key><LastModified>2026-11-29T10:00:00.000Z</LastModified><Size>${value.length}</Size><ETag>"${sha256(value)}"</ETag></Contents>`
        })
        .join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${BUCKET}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${slice.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`)
      return
    }
    if (req.method === 'GET') {
      const value = store.get(key)
      if (value === undefined) {
        res.writeHead(404, { 'Content-Type': 'application/xml' })
        res.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(value.length) })
      res.end(value)
      return
    }
    if (req.method === 'PUT') {
      store.set(key, body)
      res.writeHead(200, { ETag: `"${sha256(body)}"` })
      res.end()
      return
    }
    if (req.method === 'DELETE') {
      store.delete(key)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(405)
    res.end()
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const endpoint = `http://127.0.0.1:${port}`
const vaultOptions = { endpoint, region: REGION, bucket: BUCKET, prefix: 'dsh-qiniu-sync/', accessKey: ACCESS_KEY, secretKey: SECRET_KEY }

const vault = () => new QiniuVault(vaultOptions)

// ── fixtures ─────────────────────────────────────────────────────────────────

const root = await mkdtemp(join(tmpdir(), 'dsh-qiniu-sync-test-'))
const homeA = join(root, 'homeA')
const homeB = join(root, 'homeB')
const profile = 'desktop'
const sessionId = 'session-11111111-2222-3333-4444-555555555555'
const workspaceA = join(root, 'projectA')
const filesRoot = join(root, 'outputs')

async function writeText(path, text) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
}

function sessionText(id, cwd, events) {
  const header = JSON.stringify({ type: 'session', id, cwd, createdAt: '2026-11-29T00:00:00.000Z', version: 4 })
  const lines = [header]
  for (let index = 1; index <= events; index++) {
    lines.push(JSON.stringify({ type: 'user/message', seq: index, time: 1000 + index, text: `turn ${index}` }))
  }
  return lines.join('\n') + '\n'
}

await writeText(join(homeA, 'sessions', projectKey(workspaceA), sessionId, 'session.v4.jsonl'), sessionText(sessionId, workspaceA, 3))
await writeText(join(homeA, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\n\nBody A\n')
await writeText(join(workspaceA, '.dsh', 'skills', 'proj', 'SKILL.md'), '---\nname: proj\ndescription: project skill\n---\n\nBody\n')
await writeText(
  join(homeA, 'storages', 'workspace.json'),
  JSON.stringify({ unit: { name: 'workspace', version: 2 }, global: {}, tables: { workspaces: { w1: { path: workspaceA, title: 'A', sessionIds: [sessionId] } } } }),
)
await writeText(join(homeA, 'profiles', profile, 'package.json'), JSON.stringify({ name: 'p', dependencies: { 'dsh-cost-meter': '1.0.0', local: 'link:F:/local' }, dsh: { profile: { bundles: ['dsh-cost-meter', 'local'] } } }))
await writeText(join(homeA, 'profiles', profile, 'cordis.patch.yml'), "- id: x\n  name: x\n")
await writeText(join(filesRoot, 'a.txt'), 'hello output')
await writeText(join(filesRoot, 'sub', 'b.md'), '# report')
await writeText(join(filesRoot, 'node_modules', 'skip.js'), 'nope')

const sections = { sessions: true, skills: true, workspaces: true, presets: true, plugins: true, files: true, prompt: false, credentials: false, attachments: false }
const config = { sections, fileRoots: [{ path: filesRoot, label: 'out' }] }

// ── checks ───────────────────────────────────────────────────────────────────

await check('SigV4：Endpoint / 区域归一化', async () => {
  const byHost = normalizeEndpoint({ endpoint: 's3.cn-east-1.qiniucs.com' })
  equal(byHost.host, 's3.cn-east-1.qiniucs.com', '裸域名')
  equal(byHost.region, 'cn-east-1', '从域名推出区域')
  equal(byHost.protocol, 'https:', '默认 https')
  const byRegion = normalizeEndpoint({ region: 'cn-south-1' })
  equal(byRegion.host, QINIU_REGIONS['cn-south-1'], '按区域生成 Endpoint')
  const virtual = normalizeEndpoint({ endpoint: 'https://mybucket.s3.cn-east-1.qiniucs.com' })
  equal(virtual.host, 's3.cn-east-1.qiniucs.com', '虚拟主机域名取裸 Endpoint')
  equal(virtual.bucket, 'mybucket', '从虚拟主机域名取空间名')
})

await check('SigV4：对象前缀与 key 编码', async () => {
  equal(normalizePrefix('dsh'), 'dsh/', '补尾斜杠')
  equal(normalizePrefix('/dsh/vault'), 'dsh/vault/', '去头补尾')
  equal(normalizePrefix(''), '', '空前缀')
  equal(encodeKey('技能/SKILL.md'), '%E6%8A%80%E8%83%BD/SKILL.md', '中文按段编码')
  equal(encodeKey('a b/c(d).md'), 'a%20b/c%28d%29.md', 'RFC3986 编码括号与空格')
})

await check('SigV4：与独立实现（Python）签名一致', async () => {
  const at = new Date('2026-11-29T10:15:00.000Z')
  const url = `${endpoint}/${BUCKET}/dsh-qiniu-sync/vault.json`
  const body = Buffer.from('{"hello":"world"}')
  const own = signRequest({
    method: 'PUT',
    url,
    headers: { 'content-type': 'application/json' },
    body,
    accessKey: ACCESS_KEY,
    secretKey: SECRET_KEY,
    region: REGION,
    at,
  })
  const script = join(dirname(fileURLToPath(import.meta.url)), 'sigv4_reference.py')
  let reference
  try {
    const output = execFileSync('python', [script, JSON.stringify({
      method: 'PUT',
      url,
      amzDate: '20261129T101500Z',
      region: REGION,
      accessKey: ACCESS_KEY,
      secretKey: SECRET_KEY,
      payloadHash: sha256(body),
      headers: { 'content-type': 'application/json' },
    })], { encoding: 'utf8' })
    reference = JSON.parse(output)
  } catch (error) {
    console.log('  · 跳过 Python 交叉校验（本机没有 python）：', String(error?.message ?? error).split('\n')[0])
    return
  }
  equal(own.signature, reference.signature, '两份实现的签名')
})

await check('store：stat 能连上并返回区域', async () => {
  const probe = await vault().stat()
  equal(probe.ok, true, 'stat ok')
  equal(probe.region, REGION, '区域')
})

await check('collectVault：九个分区按预期收纳', async () => {
  const device = await ensureDevice(layout({ home: homeA }))
  const collected = await collectVault({ config, device, home: homeA, profile })
  const paths = [...collected.files.keys()]
  assert(paths.includes('vault.json'), '包含清单')
  assert(paths.some((path) => path.startsWith('sessions/') && path.endsWith('session.v4.jsonl')), '包含会话')
  assert(paths.includes('skills/user/demo/SKILL.md'), '包含用户技能')
  assert(paths.some((path) => path.startsWith('skills/project-') && path.endsWith('-dsh/proj/SKILL.md')), '包含工作区技能')
  assert(paths.includes('storages/workspace.json'), '包含工作区注册表')
  assert(paths.includes('profile/package.json'), '包含 profile 清单')
  const pluginManifest = JSON.parse(collected.files.get('profile/package.json').toString('utf8'))
  equal(pluginManifest.dependencies.local, undefined, 'link: 依赖不进入云端清单')
  assert(paths.some((path) => path.startsWith('files/') && path.endsWith('/a.txt')), '包含产出文件')
  assert(paths.every((path) => !path.includes('node_modules')), '排除 node_modules')
  assert(paths.every((path) => !path.includes('/skip.js')), '排除被忽略的文件')
  equal(collected.manifest.kind, 'dsh-qiniu-sync', '清单类型')
  equal(collected.manifest.sections.includes('skills'), true, '清单记录分区')
  const rootIndex = collected.manifest.fileRoots ?? []
  equal(rootIndex.length, 1, '清单记录一个产出文件目录')
  equal(rootIndex[0].files, 2, '目录下两个文件（node_modules 已排除）')
  equal(rootIndex[0].canonical.replace(/\\/g, '/'), filesRoot.replace(/\\/g, '/'), '清单记下目录的规范路径')
  assert(/^[0-9a-f]{12}-out$/.test(rootIndex[0].label), `目录标签应为「路径哈希-目录名」，实际 ${rootIndex[0].label}`)
})

await check('push：首次上传，清单最后写入', async () => {
  const result = await pushNow({ vault: vault(), home: homeA, profile, config, deviceLabel: 'A' })
  assert(result.written.length >= 6, `上传了 ${result.written.length} 个文件`)
  equal(result.noChanges, false, '有变化')
  const lastWrite = [...requests].reverse().find((entry) => entry.method === 'PUT')
  equal(lastWrite.path.endsWith('/vault.json'), true, '清单最后写入')
  const manifest = parseManifest(await vault().manifest())
  assert(manifest !== null, '清单可解析')
  equal(manifest.device.id.length > 0, true, '清单带设备 id')
})

await check('push：第二次推送是空操作', async () => {
  const before = requests.length
  const result = await pushNow({ vault: vault(), home: homeA, profile, config, deviceLabel: 'A' })
  equal(result.noChanges, true, '没有变化')
  equal(result.written.length, 0, '没有上传')
  const writes = requests.slice(before).filter((entry) => entry.method === 'PUT' || entry.method === 'DELETE')
  equal(writes.length, 0, '没有写请求')
})

await check('plan：新设备看到可拉取的会话', async () => {
  const plan = await planSync({ vault: vault(), home: homeB, profile, config })
  equal(plan.counts.pullNew, 1, `可拉取会话 ${plan.counts.pullNew}`)
  equal(plan.counts.pushNew, 0, '没有待推送')
  equal(plan.vault.manifest.device.id.length > 0, true, '云端清单带设备')
})

await check('pull：会话与技能落地到新设备', async () => {
  const result = await pullNow({ vault: vault(), home: homeB, profile, config, keepBackups: 5 })
  assert(result.installed.some((entry) => entry.path === `sessions/${projectKey(workspaceA)}/${sessionId}/session.v4.jsonl`), '安装会话')
  const installed = await readFile(join(homeB, 'sessions', projectKey(workspaceA), sessionId, 'session.v4.jsonl'), 'utf8')
  equal(installed, sessionText(sessionId, workspaceA, 3), '会话字节一致')
  const skill = await readFile(join(homeB, 'skills', 'demo', 'SKILL.md'), 'utf8')
  assert(skill.includes('Body A'), '技能落地')
  assert(result.skipped.some((entry) => entry.path.startsWith('files/')), '产出文件不被拉取覆盖')
})

await check('pull：本机改过的技能变成冲突并暂存', async () => {
  await writeText(join(homeB, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\n\nLocal edit\n')
  const result = await pullNow({ vault: vault(), home: homeB, profile, config, keepBackups: 5 })
  equal(result.conflicts.length, 1, '一个冲突')
  const staged = await readFile(result.conflicts[0].staged, 'utf8')
  assert(staged.includes('Body A'), '云端版本写进暂存目录')
  equal(await readFile(join(homeB, 'skills', 'demo', 'SKILL.md'), 'utf8').then((text) => text.includes('Local edit')), true, '本机文件未被覆盖')
})

await check('pull：force 覆盖并留下备份', async () => {
  const result = await pullNow({ vault: vault(), home: homeB, profile, config, force: true, keepBackups: 5 })
  equal(result.conflicts.length, 0, '没有冲突')
  const now = await readFile(join(homeB, 'skills', 'demo', 'SKILL.md'), 'utf8')
  assert(now.includes('Body A'), '被云端版本覆盖')
  const backups = await readdir(join(homeB, 'storages', 'qiniu-sync', 'backups'))
  assert(backups.some((name) => name.endsWith('.meta.json')), '备份带源路径元数据')
})

await check('冲突：分叉的会话日志被识别并可解决', async () => {
  const local = Buffer.from(sessionText(sessionId, workspaceA, 3).replace('turn 3', 'turn 3 local'))
  await writeText(join(homeB, 'sessions', projectKey(workspaceA), sessionId, 'session.v4.jsonl'), local.toString('utf8'))
  const plan = await planSync({ vault: vault(), home: homeB, profile, config })
  equal(plan.counts.conflicts, 1, '识别到分叉')
  const conflict = plan.conflicts[0]
  const client = vault()
  const state = await client.headTree()
  const remote = await client.blob(state.entries.get(conflict.remotePath))
  equal(compareSessionLogs(local, remote, 'none'), 'divergent', '判定为分叉')
  const resolved = await resolveConflict({ vault: vault(), home: homeB, profile, conflict, choice: 'remote' })
  equal(resolved.kept, 'remote', '采用云端')
  const after = await readFile(join(homeB, 'sessions', projectKey(workspaceA), sessionId, 'session.v4.jsonl'), 'utf8')
  equal(after, sessionText(sessionId, workspaceA, 3), '恢复成云端字节')
})

await check('会话日志：多帧 zstd 也能统计出全部事件', async () => {
  const frames = [
    zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', id: 's-1', cwd: 'C:/x' })}\n`, 'utf8')),
    zstdCompressSync(Buffer.from('{"type":"event","seq":1,"time":1}\n', 'utf8')),
    zstdCompressSync(Buffer.from('{"type":"event","seq":2,"time":2}\n', 'utf8')),
  ]
  const concatenated = Buffer.concat(frames)
  const summary = summarizeLog(concatenated, 'zstd')
  equal(summary.eventCount, 2, '三帧两条事件（首帧是 header）')
  equal(summary.header.id, 's-1', '能读出 header')
  equal(summary.lastSeq, 2, '读到最后一帧的 seq')
})

await check('凭据：口令加解密往返', async () => {
  const plaintext = Buffer.from('api_key: sk-123\n', 'utf8')
  const sealed = encryptBytes(plaintext, 'passphrase-1')
  equal(decryptBytes(sealed, 'passphrase-1').toString('utf8'), 'api_key: sk-123\n', '解回原文')
  let failed = false
  try {
    decryptBytes(sealed, 'passphrase-2')
  } catch {
    failed = true
  }
  assert(failed, '错误口令必须失败')
  let rejected = false
  try {
    encryptBytes(plaintext, 'short')
  } catch {
    rejected = true
  }
  assert(rejected, '短口令必须拒绝')
})

await check('排程：按间隔与每天固定时刻', async () => {
  const interval = nextRun({ kind: 'interval', intervalMinutes: 15 }, new Date('2026-11-29T10:00:00+08:00'))
  equal(interval.delayMs, 15 * 60_000, '间隔 15 分钟')
  equal(parseClock('02:00').hour, 2, '解析时刻')
  equal(parseClock('25:00'), undefined, '非法时刻')
  const daily = nextRun({ kind: 'daily', dailyTime: '02:00', timeZone: 'Asia/Shanghai', catchUp: false }, new Date('2026-11-29T01:00:00+08:00'))
  equal(daily.at.getTime(), new Date('2026-11-29T02:00:00+08:00').getTime(), '今天 02:00')
  assert(describeSchedule({ kind: 'daily', dailyTime: '02:00', timeZone: 'Asia/Shanghai' }).includes('02:00'), '描述含时刻')
})

await check('偏好：合并与恢复默认', async () => {
  equal(DEFAULT_PREFERENCES.sections.skills, true, 'Skills 默认开启')
  equal(DEFAULT_PREFERENCES.sections.files, false, '产出文件默认关闭')
  equal(DEFAULT_PREFERENCES.prefix, 'dsh-qiniu-sync/', '默认前缀')
})

await check('备份清理：只保留指定份数', async () => {
  const dir = join(root, 'backups')
  await mkdir(dir, { recursive: true })
  for (let index = 0; index < 4; index++) {
    await writeFile(join(dir, `2026-0${index}.bin`), 'x')
    await writeFile(join(dir, `2026-0${index}.bin.meta.json`), '{}')
  }
  const removed = await pruneBackups(dir, 2)
  equal(removed, 2, '删掉两份')
  equal((await readdir(dir)).length, 4, '剩下两份加两份元数据')
})

await check('路径映射：两个方向、边界与大小写', async () => {
  const map = [{ from: 'F:/AI化/deepseekharness', to: 'D:/work/deepseekharness' }]
  equal(canonicalPath('D:\\work\\deepseekharness\\sub\\a.md', map), 'F:/AI化/deepseekharness/sub/a.md', '本机 → 云端')
  equal(localPathFor('F:\\AI化\\deepseekharness', map), 'D:/work/deepseekharness', '云端 → 本机')
  equal(localPathFor('F:/AI化/deepseekharness/proj', map), 'D:/work/deepseekharness/proj', '子目录跟着走')
  equal(localPathFor('F:/AI化/deepseekharnessX/proj', map), 'F:/AI化/deepseekharnessX/proj', '同前缀但不是子目录不改')
  equal(localPathFor('F:/OTHER/proj', map), 'F:/OTHER/proj', '未命中的路径原样返回')
  equal(localPathFor('f:/ai化/DEEPSEEKHARNESS/x', map), 'D:/work/deepseekharness/x', '大小写不敏感')
  equal(applyPathMap('nothing', [], 'local'), 'nothing', '空映射原样返回')
})

await check('路径映射：跨机拉取落进本机工作区，且不产生第二套目录', async () => {
  const homeC = join(root, 'homeC')
  const homeD = join(root, 'homeD')
  const projC = join(root, 'projC')
  const projD = join(root, 'projD')
  const mappedVault = () => new QiniuVault({ ...vaultOptions, prefix: 'mapped-vault/' })
  const mappedSession = 'session-map-0001'
  const sections = { sessions: true, skills: true, workspaces: true, presets: false, plugins: false, files: false, prompt: false, credentials: false, attachments: false }

  await writeText(join(homeC, 'sessions', projectKey(projC), mappedSession, 'session.v4.jsonl'), sessionText(mappedSession, projC, 2))
  await writeText(join(projC, '.dsh', 'skills', 'map-skill', 'SKILL.md'), '---\nname: map-skill\ndescription: mapped\n---\nC\n')
  await writeText(
    join(homeC, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['wC'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { wC: { path: projC, title: 'C 项目', sessionIds: [mappedSession], createdAt: 'x', updatedAt: 'x' } } },
    }),
  )
  const pushed = await pushNow({ vault: mappedVault(), home: homeC, profile, config: { sections, fileRoots: [], pathMap: [] }, deviceLabel: 'C' })
  assert(pushed.written.some((path) => path === `sessions/${projectKey(projC)}/${mappedSession}/session.v4.jsonl`), '云端按原工作区键存放')

  await mkdir(projD, { recursive: true })
  await writeText(
    join(homeD, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['wD'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { wD: { path: projD, title: 'D 项目', sessionIds: [], createdAt: 'x', updatedAt: 'x' } } },
    }),
  )
  const map = [{ from: projC, to: projD }]
  const pulled = await pullNow({ vault: mappedVault(), home: homeD, profile, config: { sections, fileRoots: [], pathMap: map }, keepBackups: 3 })

  const sessionTarget = join(homeD, 'sessions', projectKey(projD), mappedSession, 'session.v4.jsonl')
  assert(await exists(sessionTarget), '会话落到本机工作区目录')
  assert((await readFile(sessionTarget, 'utf8')) === sessionText(mappedSession, projC, 2), '会话字节保持原样')
  assert(pulled.installed.some((entry) => entry.mapped === true), '结果标出被映射的会话')

  const skillTarget = join(projD, '.dsh', 'skills', 'map-skill', 'SKILL.md')
  assert(await exists(skillTarget), '项目技能落到本机工作区')
  assert((await exists(join(homeD, 'storages', 'qiniu-sync', 'incoming', 'skills'))) === false, '技能没有被丢进暂存目录')

  const registry = JSON.parse(await readFile(join(homeD, 'storages', 'workspace.json'), 'utf8'))
  const entries = Object.values(registry.tables.workspaces)
  equal(entries.length, 1, '本机只保留一个工作区，没有被云端覆盖')
  equal(entries[0].title, 'D 项目', '本机标题保留')
  equal(entries[0].sessionIds.includes(mappedSession), true, '会话被并进本机工作区')
  assert(registry.global.workspaceIds.length === 1, '工作区 id 列表没有多出一份')
  equal(entries.some((entry) => entry.path === projC), false, '没有把原机器路径搬进本机注册表')

  // Pushing from the mapped machine must not fork the session into a second
  // directory named after this machine's drive letters. The registry document
  // itself may legitimately change (it is a merge target, not a mirror), so the
  // assertion is about the session keys, not about the whole push being empty.
  const before = [...store.keys()].filter((key) => key.includes('/sessions/')).sort().join('|')
  const again = await pushNow({ vault: mappedVault(), home: homeD, profile, config: { sections, fileRoots: [], pathMap: map }, deviceLabel: 'D' })
  const after = [...store.keys()].filter((key) => key.includes('/sessions/')).sort().join('|')
  equal(after, before, '云端没有多出第二套会话目录')
  equal(again.written.some((path) => path.startsWith('sessions/')), false, '本次推送没有重传会话')
  const pushedRegistry = JSON.parse(store.get('mapped-vault/storages/workspace.json').toString('utf8'))
  equal(Object.values(pushedRegistry.tables.workspaces)[0].path, projC, '推送的工作区路径换回原机器路径')
})

await check('路径映射：工作区注册表按映射合并', async () => {
  const local = Buffer.from(JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: ['a1'], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: 'D:/work/proj', title: '本地', sessionIds: ['s1'] } } },
  }))
  const remote = Buffer.from(JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['r1', 'r2'], archivedSessionIds: ['a2'], pinnedSessionIds: ['p1'] },
    tables: {
      workspaces: {
        r1: { path: 'F:/src/proj', title: '远端同名', sessionIds: ['s2'] },
        r2: { path: 'F:/src/other', title: '远端独有', sessionIds: ['s3'] },
      },
    },
  }))
  const merged = mergeWorkspaceRegistry(local, remote, [{ from: 'F:/src/proj', to: 'D:/work/proj' }])
  const document = JSON.parse(merged.bytes.toString('utf8'))
  equal(merged.merged, 1, '一个工作区被并进已有的')
  equal(merged.added, 1, '一个工作区被新增')
  equal(document.tables.workspaces.w1.sessionIds.sort().join(','), 's1,s2', '会话 id 取并集')
  equal(document.tables.workspaces.w1.title, '本地', '本机标题不被覆盖')
  equal(Object.values(document.tables.workspaces).some((entry) => entry.path.replace(/\\/g, '/') === 'F:/src/other'), true, '未映射的工作区保留原路径新增')
  assert(document.global.archivedSessionIds.includes('a2'), '归档 id 取并集')
  assert(document.global.pinnedSessionIds.includes('p1'), '置顶 id 取并集')
})

await check('路径映射：会话云端键按规范路径归并', async () => {
  const cwd = 'D:/work/proj'
  const session = { project: projectKey(cwd), header: { cwd: 'F:/src/proj' } }
  equal(sessionVaultProject(session, [{ from: 'F:/src/proj', to: 'D:/work/proj' }]), projectKey('F:/src/proj'), '本机会话仍按云端键归档')
  equal(sessionVaultProject({ project: projectKey('F:/x'), header: { cwd: 'F:/x' } }, []), projectKey('F:/x'), '无映射时用目录名')
  equal(sessionVaultProject({ project: 'a6476959-0000', header: { cwd: 'F:/legacy' } }, []), 'a6476959-0000', '目录名与 cwd 不一致时保留目录名')
})
// ── report ───────────────────────────────────────────────────────────────────

server.close()
await rm(root, { recursive: true, force: true })

const failed = results.filter((entry) => entry.ok === false)
for (const entry of results) {
  console.log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}`)
  if (entry.ok === false) console.log(`      ${entry.error.split('\n').slice(0, 4).join('\n      ')}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1

