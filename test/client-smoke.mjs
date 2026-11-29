/**
 * Headless smoke check for the browser half.
 *
 * The page cannot be rendered in a real browser from here, so this harness
 * mounts the factory with a minimal React/Hook stub and a fake slot service:
 * it proves the module loads, registers its Settings section and glyph, and that
 * the whole component tree renders from a realistic Host snapshot without
 * throwing. It is not a visual check -- layout and colour still need eyes on the
 * running page.
 *
 *   node test/client-smoke.mjs
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'client.js'), 'utf8')

const failures = []
const assert = (condition, message) => {
  if (condition !== true) failures.push(message)
}

// ── minimal React ────────────────────────────────────────────────────────────

const seeds = []
const hooks = {
  useState(initial) {
    // The first `useState` calls of the page are the ones the harness wants to
    // control (status, error, notice, …); everything else starts at its initial.
    if (seeds.length > 0) return [seeds.shift(), () => {}]
    return [initial, () => {}]
  },
  useEffect() {},
  useCallback(fn) {
    return fn
  },
  useRef() {
    return { current: false }
  },
}

const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() }
  },
  useState: hooks.useState,
  useEffect: hooks.useEffect,
  useCallback: hooks.useCallback,
  useRef: hooks.useRef,
}

const requireStub = (name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require('${name}')`)
}

// ── minimal DOM ──────────────────────────────────────────────────────────────

const appended = []
globalThis.document = {
  querySelector() {
    return null
  },
  createElement(tag) {
    return { tag, dataset: {}, textContent: '' }
  },
  head: {
    appendChild(node) {
      appended.push(node)
    },
  },
}

// ── load the module ──────────────────────────────────────────────────────────

let factory
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory: loaded }) {
      if (id !== 'dsh-qiniu-sync') failures.push(`client id 应为包名，实际 ${id}`)
      factory = loaded
    },
  },
}
vm.runInThisContext(source, { filename: 'client.js' })
assert(typeof factory === 'function', 'client.js 应注册一个工厂')

const exportsObject = factory(requireStub)
assert(typeof exportsObject.apply === 'function', '客户端应导出 apply')
assert(exportsObject.name === 'dsh-qiniu-sync-client', '客户端 name 不符')

// ── fake Host slot service ───────────────────────────────────────────────────

const registrations = []
const effects = []
const ctx = {
  effect(fn) {
    effects.push(fn)
    return fn()
  },
  slots: {
    inject(name, callback) {
      registrations.push({ kind: 'inject', name })
      return callback()
    },
    register(definition, component) {
      registrations.push({ kind: 'register', definition, component })
      return () => {}
    },
  },
}
exportsObject.apply(ctx)

assert(appended.length === 1, `应注入一份样式表，实际 ${appended.length}`)
const section = registrations.find((entry) => entry.kind === 'register' && entry.definition.name === 'settings.section')
const icon = registrations.find((entry) => entry.kind === 'register' && entry.definition.name === 'settings.section.icon')
assert(section !== undefined, '应注册 settings.section')
assert(icon !== undefined, '应注册 settings.section.icon')
assert(section?.definition.id === 'dsh-qiniu-sync', '区块 id 应为包名')
assert(typeof section?.definition.label === 'function' && section.definition.label() === '七牛云同步', '区块标题')
assert(Number.isFinite(section?.definition.order), '区块需要排序号')

// ── render from a realistic snapshot ─────────────────────────────────────────

const snapshot = {
  ok: true,
  plugin: 'dsh-qiniu-sync',
  device: { id: 'e8beb7e0a4e51f20', label: '', createdAt: '2026-11-29T02:17:13.911Z' },
  preferences: {
    endpoint: 's3.cn-east-1.qiniucs.com',
    region: 'cn-east-1',
    bucket: 'my-vault',
    prefix: 'dsh-qiniu-sync/',
    pathStyle: true,
    autoPullOnStart: true,
    autoPushOnIdle: false,
    sections: { sessions: true, skills: true, workspaces: true, presets: true, plugins: true, files: true, prompt: false, credentials: false, attachments: false },
    fileRoots: [{ path: 'F:\\项目\\报告', label: 'report' }],
    keepBackups: 10,
    deviceLabel: '台式机',
    schedule: { enabled: true, kind: 'daily', intervalMinutes: 30, dailyTime: '02:00', catchUp: true, mode: 'push', onlyWhenIdle: true },
    lastSyncAt: '2026-11-29T02:00:00.000Z',
    lastCommit: 'abc123',
    lastDirection: 'push',
  },
  secrets: { hasAccessKey: true, hasSecretKey: true, source: '凭据库 QINIU_ACCESS_KEY' },
  sections: {},
  regions: {},
  local: { sessions: 6, bytes: 3698486, newest: 1795918633577, backups: 2, skipped: 0, sections: { storages: 2, skills: 3, profile: 2 }, skillRoots: [] },
  remote: {
    configured: true,
    ok: true,
    bucket: 'my-vault',
    prefix: 'dsh-qiniu-sync/',
    endpoint: 'https://s3.cn-east-1.qiniucs.com',
    region: 'cn-east-1',
    objects: 12,
    commit: 'abc123',
    manifest: { pushedAt: '2026-11-29T02:00:00.000Z', device: { id: 'e8beb7e0a4e51f20' }, counts: { sessions: 6 }, files: 42 },
  },
  busy: null,
  paths: { home: 'C:\\Users\\x\\.dsh', sessions: '', backups: 'C:\\Users\\x\\.dsh\\storages\\qiniu-sync\\backups', staging: '', downloads: '' },
}

// Hook seeds, in the order the page declares them: status, error, notice, busy,
// plan, planAt, backups, cloud, tab, cloudLimit, drafts, passphrase, forcePull.
seeds.push(
  snapshot,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  'cloud',
  300,
  {
    endpoint: 's3.cn-east-1.qiniucs.com',
    region: 'cn-east-1',
    bucket: 'my-vault',
    prefix: 'dsh-qiniu-sync/',
    label: '台式机',
    rootPath: '',
    accessKey: '',
    secretKey: '',
  },
  '',
  false,
)

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return [node.props?.className ?? '', textOf(node.props?.children ?? node.children)].join(' ')
}

let tree
try {
  tree = section.component({})
} catch (error) {
  failures.push(`渲染抛错：${error?.message ?? error}`)
}

const text = textOf(tree)
for (const expected of ['七牛云同步', '七牛云存储空间', '访问密钥', '推送与拉取', '同步内容', '产出文件目录', '云端内容', '本机备份', '测试连接', '推送到云端', '自动同步', '刷新云端状态']) {
  assert(text.includes(expected), `页面应包含「${expected}」`)
}
assert(text.includes('cn-east-1'), '应显示当前区域')
assert(text.includes('my-vault'), '应显示空间名称')

// A first-load render (status === null) must not blow up: that exact null-status
// crash is what a user sees as a blank settings section.
seeds.length = 0
seeds.push(null, null)
let loadingTree
try {
  loadingTree = section.component({})
} catch (error) {
  failures.push(`首屏渲染抛错：${error?.message ?? error}`)
}
assert(textOf(loadingTree).includes('正在读取本机状态'), '首屏应显示加载中')


// ── click path: 添加映射 must actually reach the Host ────────────────────────

const requests = []
globalThis.fetch = async (url, init) => {
  requests.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(init.body) })
  return {
    ok: true,
    status: 200,
    async json() {
      return { ok: true, preferences: { pathMap: [{ from: 'F:\\AI化\\deepseekharness', to: 'D:\\work\\deepseekharness' }] } }
    },
  }
}

seeds.length = 0
seeds.push(
  snapshot,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  'cloud',
  300,
  {
    endpoint: 's3.cn-east-1.qiniucom',
    region: 'cn-east-1',
    bucket: 'my-vault',
    prefix: 'dsh-qiniu-sync/',
    label: '台式机',
    rootPath: '',
    accessKey: '',
    secretKey: '',
  },
  '',
  false,
  { from: 'F:\\AI化\\deepseekharness', to: 'D:\\work\\deepseekharness' },
  null,
)

function findButton(node, label) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButton(child, label)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (node.type === 'button' && textOf(node.children).trim().includes(label)) return node
  return findButton(node.props?.children ?? node.children, label)
}

const clickTree = section.component({})
const addButton = findButton(clickTree, '添加映射')
assert(addButton !== undefined, '页面应有一个「添加映射」按钮')
assert(addButton?.props?.disabled === false, `「添加映射」默认应可点击，实际 disabled=${String(addButton?.props?.disabled)}`)

let clickError
try {
  addButton.props.onClick()
} catch (error) {
  clickError = error
}
assert(clickError === undefined, `点击「添加映射」不应抛错：${clickError?.message ?? ''}`)
await new Promise((done) => setTimeout(done, 10))
const posted = requests.find((entry) => entry.url.includes('/preferences') && entry.method === 'POST')
assert(posted !== undefined, '点击后应发出 POST /preferences')
assert(Array.isArray(posted?.body?.preferences?.pathMap), '请求体应带 pathMap')
assert(posted?.body?.preferences?.pathMap?.[0]?.to === 'D:\\work\\deepseekharness', '请求体应带上本机路径')
// ── report ───────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  for (const failure of failures) console.log(`FAIL  ${failure}`)
  console.log(`\n${failures.length} 项失败`)
  process.exitCode = 1
} else {
  console.log('PASS  客户端加载、注册、首屏与整页渲染均无异常')
  console.log('       （视觉验收仍需在运行中的页面上完成）')
}
