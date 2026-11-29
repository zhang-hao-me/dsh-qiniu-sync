/**
 * Checks the agent tool's contract without a Host.
 *
 * The Host validates a tool result as *lossless JSON* before it reaches the
 * model: plain objects, finite numbers, no `undefined` anywhere. A single
 * `undefined` field makes the whole call fail with "returned invalid output",
 * which is exactly the kind of defect a unit test can catch but a screenshot
 * cannot. This harness mounts the plugin on a stub context and applies the same
 * rule to what `execute()` returns.
 *
 *   node test/tool-output.mjs
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

// A throwaway DSH home: this test writes preferences, and the developer's real
// profile is not the place for test state.
const sandboxHome = await mkdtemp(join(tmpdir(), 'dsh-qiniu-sync-tool-'))
process.env.DSH_HOME = sandboxHome

const here = dirname(fileURLToPath(import.meta.url))
const module = await import(pathToFileURL(join(here, '..', 'index.js')).href)

const failures = []
const assert = (condition, message) => {
  if (condition !== true) failures.push(message)
}
const equal = (actual, expected, message) => {
  if (actual !== expected) failures.push(`${message}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

/** The gateway's rule, copied in shape: no undefined, no -0, no exotic objects. */
function lossless(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object') return false
  if (ancestors.has(value)) return false
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index) || lossless(value[index], ancestors) === false) return false
      }
      return Object.getPrototypeOf(value) === Array.prototype
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return false
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') return false
      if (Object.getOwnPropertyDescriptor(value, key)?.enumerable !== true) return false
      if (lossless(value[key], ancestors) === false) return false
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

/** The first path to an offending value, so a failure names the field. */
function firstOffender(value, trail = 'result') {
  if (value === undefined) return `${trail} 是 undefined`
  if (typeof value === 'number' && !Number.isFinite(value)) return `${trail} 不是有限数字`
  if (typeof value === 'function') return `${trail} 是函数`
  if (value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const found = firstOffender(value[index], `${trail}[${index}]`)
      if (found !== undefined) return found
    }
    return undefined
  }
  for (const key of Object.keys(value)) {
    const found = firstOffender(value[key], `${trail}.${key}`)
    if (found !== undefined) return found
  }
  return undefined
}

// ── stub Host context ────────────────────────────────────────────────────────

const routes = new Map()
let tool
const ctx = {
  get() {
    return undefined
  },
  on() {
    return () => {}
  },
  inject(_dependencies, callback) {
    callback({
      effect(fn) {
        return fn()
      },
      webServer: {
        register(definition) {
          routes.set(definition.path, definition)
        },
      },
      tools: {
        register(definition) {
          tool = definition
        },
      },
    })
    return () => {}
  },
}

module.apply(ctx)

assert(typeof tool === 'object' && tool !== null, '应注册 qiniu_sync 工具')
assert(tool?.name === 'qiniu_sync', '工具名')
assert(routes.has('/plugins/dsh-qiniu-sync/status'), '应注册 status 路由')
assert(routes.has('/plugins/dsh-qiniu-sync/push'), '应注册 push 路由')
assert(routes.has('/plugins/dsh-qiniu-sync/cloud'), '应注册 cloud 路由')

const status = await tool.execute({ action: 'status' })
const offender = firstOffender(status)
assert(offender === undefined, `action=status 的返回值不合法：${offender}`)
assert(lossless(status) === true, 'action=status 的返回值必须是 lossless JSON')
assert(typeof status.summary === 'string' && status.summary.includes('本机会话'), 'summary 应描述本机状态')

// An unavailable cloud must still produce a structured, lossless failure-free
// answer: the tool reports the problem in `summary`, it does not throw.
assert(status.status?.remote?.configured === false, '未配置时应报告 configured=false')

// Scheduling through the tool must round-trip into preferences and stay JSON.
const scheduled = await tool.execute({ action: 'schedule', enabled: true, kind: 'interval', intervalMinutes: 45 })
const scheduleOffender = firstOffender(scheduled)
assert(scheduleOffender === undefined, `action=schedule 的返回值不合法：${scheduleOffender}`)
assert(scheduled.schedule?.intervalMinutes === 45, '间隔被保存')

// Restore the defaults so the harness leaves no state behind.
await tool.execute({ action: 'schedule', enabled: false })

// ── route contract ───────────────────────────────────────────────────────────

/**
 * Drive one registered route with a fake request/response pair.
 *
 * The route table is the contract the Settings page codes against, and the live
 * copy in a running Harness only picks up new code after a restart — so this is
 * where the wire shape is actually checked.
 */
async function request(path, { method = 'GET', body } = {}) {
  const definition = routes.get(`/plugins/dsh-qiniu-sync${path}`)
  if (definition === undefined) throw new Error(`没有注册路由 ${path}`)
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url: `/plugins/dsh-qiniu-sync${path}`,
    headers: { host: '127.0.0.1:51103', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
  }
  let statusCode = 0
  let text = ''
  let finish
  const finished = new Promise((resolve) => {
    finish = resolve
  })
  const res = {
    writeHead(code) {
      statusCode = code
      return this
    },
    end(chunk) {
      text += chunk ?? ''
      finish()
    },
  }
  // The route handler is fire-and-forget (`void respond(...)`), so the answer
  // arrives when the response ends, not when the handler returns.
  await definition.handler(req, res)
  await finished
  return { status: statusCode, body: text === '' ? undefined : JSON.parse(text) }
}

const statusRoute = await request('/status')
assert(statusRoute.status === 200, `/status 应返回 200，实际 ${statusRoute.status}`)
const wireOffender = firstOffender(statusRoute.body)
assert(wireOffender === undefined, `/status 响应不是 lossless JSON：${wireOffender}`)
assert(typeof statusRoute.body.remote?.checkedAt === 'string', '/status 应带 remote.checkedAt')
assert(statusRoute.body.remote?.checkedAtMs === undefined, '/status 不应泄漏内部缓存字段')

const verified = await request('/verify', { method: 'POST', body: { bucket: 'demo', region: 'cn-east-1' } })
assert(verified.status === 400, `没有密钥时 /verify 应返回 400，实际 ${verified.status}`)
assert(typeof verified.body?.error === 'string' && verified.body.error.includes('密钥'), '/verify 的报错应指向密钥')
assert(Object.hasOwn(verified.body ?? {}, 'code'), '错误响应应带 code 字段（便于页面翻译）')

const backups = await request('/backups')
assert(backups.status === 200 && Array.isArray(backups.body?.backups), '/backups 应返回备份数组')

const savedPreferences = await request('/preferences', {
  method: 'POST',
  body: { preferences: { bucket: 'wire-bucket', region: 'cn-south-1', prefix: 'dsh/' } },
})
assert(savedPreferences.status === 200, `/preferences 应返回 200，实际 ${savedPreferences.status}`)
assert(savedPreferences.body?.preferences?.prefix === 'dsh/', '前缀应被规范化')
assert(savedPreferences.body?.preferences?.region === 'cn-south-1', '区域应被保存')

const cloud = await request('/cloud', { method: 'POST', body: {} })
assert(cloud.status >= 400, `未配置时 /cloud 应失败，实际 ${cloud.status}`)
assert(typeof cloud.body?.error === 'string', '/cloud 失败时应给出可读错误')

// Path mappings: valid pairs survive, unusable ones are dropped instead of
// silently producing a mapping that matches nothing.
const mapped = await request('/preferences', {
  method: 'POST',
  body: {
    preferences: {
      pathMap: [
        { from: 'F:\\src\\proj', to: 'D:\\work\\proj' },
        { from: '', to: 'D:\\work\\x' },
        { from: 'F:\\src\\proj', to: 'f:/src/proj' },
        { from: 'C:\\', to: 'D:\\' },
      ],
    },
  },
})
assert(mapped.status === 200, `/preferences 应接受 pathMap，实际 ${mapped.status}`)
equal(mapped.body?.preferences?.pathMap?.length, 1, '只保留一条有效映射')
equal(mapped.body?.preferences?.pathMap?.[0]?.from, 'F:\\src\\proj', '保留原样路径')

assert(Array.isArray(statusRoute.body.local?.fileRoots), '/status 应带本机产出文件目录（供恢复按钮判断）')

const restore = await request('/files/restore', { method: 'POST', body: { label: 'abc12345-abc-report', device: 'dev1' } })
assert(restore.status >= 400, `/files/restore 在未配置时应失败，实际 ${restore.status}`)
assert(typeof restore.body?.error === 'string', '/files/restore 失败时应给出可读错误')

const suggest = await request('/path-map/suggest', { method: 'POST' })
assert(suggest.status === 400, `未配置时 /path-map/suggest 应返回 400，实际 ${suggest.status}`)
assert(String(suggest.body?.error ?? '').includes('七牛云'), '建议接口应说明缺的是空间或密钥')

await rm(sandboxHome, { recursive: true, force: true })

if (failures.length > 0) {
  for (const failure of failures) console.log(`FAIL  ${failure}`)
  console.log(`\n${failures.length} 项失败`)
  process.exitCode = 1
} else {
  console.log('PASS  工具定义、status / schedule 返回值均为 lossless JSON')
}
