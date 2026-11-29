#!/usr/bin/env node
/**
 * 一键把本插件发布到 GitHub，并（可选）向上游市场目录提一个 PR。
 *
 * 不依赖 git / gh / npm：只用 GitHub REST API 和 Node 自带的 fetch，所以这台
 * 机器上没有装 git 也能发。整棵目录打成**一个** commit（Git Data API），不会
 * 产生几百个提交。
 *
 *   node scripts/publish-github.mjs --owner <你的GitHub账号> --dry-run
 *   GH_TOKEN=github_pat_xxx node scripts/publish-github.mjs --owner <账号> --registry-pr
 *
 * 令牌只需要两处权限（fine-grained PAT）：
 *   - Contents: Read and write
 *   - Administration: Read and write   （只有首次建仓库需要）
 * 想顺便提市场 PR，再加：
 *   - 对 awesome-dsh-plugin/awesome-dsh-plugin 的 Pull requests: Read and write（fork 与 PR）
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const API = 'https://api.github.com'
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.dsh-qiniu-sync'])
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db'])
const PLACEHOLDER = 'your-account'
const TOPICS = ['dsh-plugin', 'deepseek-harness', 'qiniu', 'kodo', 's3', 'sync', 'backup']
const MARKET_REPO = 'awesome-dsh-plugin/awesome-dsh-plugin'

function parseArgs(argv) {
  const out = { dryRun: false, private: false, registryPr: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--private') out.private = true
    else if (arg === '--registry-pr') out.registryPr = true
    else if (arg.startsWith('--')) out[arg.slice(2)] = argv[++index]
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const token = args.token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
const owner = String(args.owner ?? '').trim()
const repo = String(args.repo ?? 'dsh-qiniu-sync').trim()
const branch = String(args.branch ?? 'main').trim()
const version = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version

const fail = (message) => {
  console.error(`\n✗ ${message}\n`)
  process.exit(1)
}

if (owner !== '' && (owner.includes('/') || /\s/.test(owner))) {
  fail('--owner 只要用户名，不要带斜杠或空格，例如 --owner your-login')
}
if (args.dryRun === false && (token === undefined || token === '')) {
  fail('缺少令牌：先设环境变量 GH_TOKEN，或用 --token 传入（只读权限不够，需要 Contents: Read and write）')
}

/** 目录内容 → [{path, bytes}]，跳过不该进仓库的东西。 */
async function collectFiles() {
  const files = []
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      const path = relative(ROOT, absolute).split(sep).join('/')
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(absolute)
        continue
      }
      if (entry.isFile() === false) continue
      if (SKIP_FILES.has(entry.name)) continue
      if (/\.(log|tmp)$/i.test(entry.name)) continue
      const info = await stat(absolute)
      if (info.size > 5 * 1024 * 1024) {
        console.warn(`  · 跳过超过 5 MB 的文件：${path}`)
        continue
      }
      files.push({ path, absolute, bytes: await readFile(absolute) })
    }
  }
  await walk(ROOT)
  files.sort((left, right) => left.path.localeCompare(right.path))
  return files
}

/** 把仓库地址里的占位账号换成真实账号。 */
function patchText(path, text) {
  if (path === 'package.json' || path.startsWith('docs/') || path === 'README.md') {
    return text.replaceAll(PLACEHOLDER, owner)
  }
  return text
}

const files = await collectFiles()
const patched = files.map((file) => {
  const text = file.path.match(/\.(json|md|yml|yaml|js|mjs|py|txt)$/) === null ? undefined : file.bytes.toString('utf8')
  if (text === undefined) return file
  const next = patchText(file.path, text)
  return next === text ? file : { ...file, bytes: Buffer.from(next, 'utf8'), patched: true }
})

console.log(`\n仓库：github.com/${owner || 'YOUR-GITHUB-LOGIN'}/${repo}（${args.private ? '私有' : '公开'}，分支 ${branch}，版本 ${version}）`)
console.log(`文件：${patched.length} 个，共 ${(patched.reduce((sum, file) => sum + file.bytes.length, 0) / 1024).toFixed(1)} KB`)
for (const file of patched) {
  console.log(`  ${file.patched === true ? '*' : ' '} ${file.path}  ${file.bytes.length}B`)
}
if (args.dryRun === true) {
  console.log('\n--dry-run：没有发出任何请求。去掉这个参数就会真的创建仓库并推送。\n')
  process.exit(0)
}

/** 一次带令牌的 GitHub 请求。 */
async function call(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'dsh-qiniu-sync-publisher',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let payload
  try {
    payload = text === '' ? undefined : JSON.parse(text)
  } catch {
    payload = text
  }
  if (response.ok === false) {
    const detail = typeof payload === 'object' && payload !== null ? payload.message ?? JSON.stringify(payload) : String(payload)
    const error = new Error(`${method} ${path} → ${response.status} ${detail}`)
    error.status = response.status
    throw error
  }
  return payload
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

try {
  const me = await call('GET', '/user')
  // 没显式给 --owner 时，用令牌所属账号：少一个要填的东西，也少一次填错的机会。
  const login = String(args.owner ?? me.login)
  if (args.owner !== undefined && String(args.owner).toLowerCase() !== String(me.login).toLowerCase()) {
    console.log(`\n! 令牌属于 ${me.login}，但你填的 owner 是 ${args.owner}：仓库会建在 ${me.login} 名下`)
  }
  const full = `${login}/${repo}`

  let repository
  try {
    repository = await call('GET', `/repos/${full}`)
    console.log(`\n· 仓库已存在：${repository.html_url}（不会覆盖它的历史，直接在上面追加一个提交）`)
  } catch (error) {
    if (error.status !== 404) throw error
    repository = await call('POST', '/user/repos', {
      name: repo,
      description: 'Back up and sync DeepSeek Harness sessions, skills and workspace files to Qiniu Kodo over the S3 protocol.',
      homepage: `https://github.com/${full}`,
      private: args.private === true,
      has_issues: true,
      has_wiki: false,
      has_projects: false,
      // 先建一个 README 提交：空仓库上 Git Data API 有边界情况，先有父提交更稳。
      auto_init: true,
    })
    console.log(`\n· 已创建仓库：${repository.html_url}`)
  }

  const blobs = []
  for (const file of patched) {
    const created = await call('POST', `/repos/${full}/git/blobs`, {
      content: file.bytes.toString('base64'),
      encoding: 'base64',
    })
    blobs.push({ path: file.path, mode: '100644', type: 'blob', sha: created.sha })
  }
  console.log(`· 已上传 ${blobs.length} 个对象`)

  const tree = await call('POST', `/repos/${full}/git/trees`, { tree: blobs })
  const parents = []
  try {
    const head = await call('GET', `/repos/${full}/git/ref/heads/${branch}`)
    parents.push(head.object.sha)
  } catch {
    // 空仓库：第一个提交没有父提交
  }
  const commit = await call('POST', `/repos/${full}/git/commits`, {
    message: `release: dsh-qiniu-sync v${version}\n\nSession, skills and workspace-file sync for DeepSeek Harness over the Qiniu Kodo S3 API: SigV4 transport, per-section switches, idempotent pushes, path mapping between machines.`,
    tree: tree.sha,
    parents,
  })
  if (parents.length === 0) {
    await call('POST', `/repos/${full}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha })
  } else {
    await call('PATCH', `/repos/${full}/git/refs/heads/${branch}`, { sha: commit.sha, force: false })
  }
  console.log(`· 已提交 ${commit.sha.slice(0, 7)} 到 ${branch}`)

  try {
    await call('PUT', `/repos/${full}/topics`, { names: TOPICS })
    console.log(`· 已加 topics：${TOPICS.join(', ')}`)
  } catch (error) {
    console.log(`! topics 没加上（可以稍后在仓库设置里手动加 dsh-plugin）：${error.message}`)
  }

  console.log(`\n✓ 发布完成：${repository.html_url}`)
  console.log(`  在另一台机器上安装：dsh plugin --profile desktop add github:${full}`)

  if (args.registryPr === true) {
    console.log('\n· 准备向市场目录提 PR…')
    const upstream = await call('GET', `/repos/${MARKET_REPO}`)
    const base = upstream.default_branch
    const forkName = MARKET_REPO.split('/')[1]
    try {
      await call('GET', `/repos/${login}/${forkName}`)
    } catch {
      await call('POST', `/repos/${MARKET_REPO}/forks`, { default_branch_only: true })
      for (let attempt = 0; attempt < 20; attempt++) {
        await sleep(3000)
        try {
          await call('GET', `/repos/${login}/${forkName}`)
          break
        } catch {
          // fork 还在生成
        }
      }
    }
    const forkHead = await call('GET', `/repos/${login}/${forkName}/git/ref/heads/${base}`)
    const prBranch = `add-${repo}`
    try {
      await call('POST', `/repos/${login}/${forkName}/git/refs`, { ref: `refs/heads/${prBranch}`, sha: forkHead.object.sha })
    } catch {
      // 分支已存在，复用
    }
    const entry = [
      `url: https://github.com/${full}`,
      `name: ${full}`,
      'category: session',
      'description:',
      `  en: 'Backs up and syncs DSH sessions, skills, agent presets, plugin inventory and chosen workspace output files to a Qiniu Kodo bucket over the S3 protocol, with independent per-section switches, idempotent pushes, path mapping between machines, and two-step confirmation for destructive actions.'`,
      `  zh: '把 DSH 的会话记录、Skills、Agent 预设、插件清单与指定目录的产出文件，通过七牛云 Kodo（S3 协议）备份并跨机同步：九个分区独立开关、按内容哈希幂等推送、跨机路径映射、危险操作二次确认。'`,
      '',
    ].join('\n')
    const path = `data/plugins/${login}__${repo}.yml`
    let existing
    try {
      existing = await call('GET', `/repos/${login}/${forkName}/contents/${path}?ref=${prBranch}`)
    } catch {
      existing = undefined
    }
    await call('PUT', `/repos/${login}/${forkName}/contents/${path}`, {
      message: `Add ${full}`,
      content: Buffer.from(entry, 'utf8').toString('base64'),
      branch: prBranch,
      ...(existing === undefined ? {} : { sha: existing.sha }),
    })
    const pull = await call('POST', `/repos/${MARKET_REPO}/pulls`, {
      title: `Add ${repo}`,
      head: `${login}:${prBranch}`,
      base,
      body: [
        `Adds [${full}](${full}) — session/skill/workspace sync for DeepSeek Harness over Qiniu Kodo's S3-compatible API.`,
        '',
        '- `package.json` declares `dsh.bundle.patch` and ships `cordis.patch.yml`; no build step, no runtime dependencies.',
        '- Installs from source: `dsh plugin add github:' + full + '`.',
        '- Runs offline tests (`node test/drive.mjs`) against a local S3-compatible server that re-verifies SigV4 on every request.',
      ].join('\n'),
    })
    console.log(`✓ 已提出市场 PR：${pull.html_url}`)
    console.log('  CI 会检查仓库是否创建满 1 天；如果今天刚建，通常几小时后自动通过。')
  }
  console.log('')
} catch (error) {
  fail(error.message)
}
