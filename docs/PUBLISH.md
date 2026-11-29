# 发布到插件市场 / Publishing

结论先说：**上架 = 一个公开 GitHub 仓库 + 一条 YAML 条目的 PR**。Web UI 的 **Plugins → Discover** 和你装的 `dshmarket` 都只从 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 读数据，`dshmarket` 也只允许安装这个目录里的来源。npm 是可选的，只影响市场上显示的下载量。

## 方式 A：一条命令（不需要 git / gh / npm）

仓库里带了一个零依赖的发布脚本，只用 Node 自带的 fetch 和 GitHub REST API，整个目录打成**一个** commit：

```bash
# 1. 先看一眼会传哪些文件、会不会改占位账号（不联网）
node scripts/publish-github.mjs --dry-run

# 2. 真正发布：建仓库 + 上传 + 加 dsh-plugin topic
GH_TOKEN=github_pat_xxx node scripts/publish-github.mjs

# 3. 顺带向市场目录提 PR（会在你账号下 fork 一份 awesome-dsh-plugin）
GH_TOKEN=github_pat_xxx node scripts/publish-github.mjs --registry-pr
```

Windows PowerShell 里设置环境变量：`$env:GH_TOKEN = 'github_pat_xxx'`。

**令牌怎么建**（GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token）：

| 权限 | 用途 |
|---|---|
| Contents: Read and write | 建仓库、上传文件 |
| Administration: Read and write | **只有首次建仓库需要**，之后可以撤掉 |
| 选 `awesome-dsh-plugin/awesome-dsh-plugin` 仓库时的 Pull requests: Read and write | 只有 `--registry-pr` 需要 |

仓库范围选 “All repositories” 或只选新建的 `dsh-qiniu-sync` 即可。用完建议直接撤销这个令牌。

脚本会自己从令牌读出账号，所以不用另外填用户名；要建在别的账号/组织下才加 `--owner`。

## 方式 B：网页点（不涉及任何令牌）

1. GitHub 新建仓库 `dsh-qiniu-sync`，**Public**，不要勾 "Add a README"。
2. 把本目录（`package.json` 所在层，25 个文件）拖进网页上传；`.gitignore`、`lib/`、`docs/`、`test/` 都要带上。`node_modules` 不要传。
3. 仓库 **Settings → Topics** 加 `dsh-plugin`。
4. 把 `package.json` 里三处 `your-account` 换成你的账号（`repository` / `homepage` / `bugs`）。
5. 打开 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) → Fork → 在你 fork 的 `data/plugins/` 下新建文件 `<你的账号>__dsh-qiniu-sync.yml`，内容照 [`registry-entry.yml`](registry-entry.yml)（把 `your-account` 换掉）→ 提 PR。

## 自动检查会查什么（都会明确告诉你缺哪条）

- 文件名必须等于 `url` 推出的 slug：`<owner>__<repo>.yml`
- `url` 必须是 `https://github.com/<owner>/<repo>`
- `category` 必须在允许列表里（本插件用 `session`）
- `description.en` 必须存在、单行、以句号结尾
- 仓库 `package.json` 里必须有 `dsh.bundle`，且根目录有 `cordis.patch.yml`（本插件都有）
- 仓库**创建满 1 天**。今天刚建通常几小时后 gate 自动重跑通过，不用改任何东西
- 仓库要有 `dsh-plugin` topic；要是真实可用的代码，不是空壳

## 可选：npm 与发行附件

- **npm**：`npm publish` 之后市场会按下载量排序；发布前确认包里的 `repository` 指回这个仓库。注意新包名在 `npm publish` 返回后几分钟内可能还装不上，先确认 `registry.npmjs.org/dsh-qiniu-sync` 的 `dist-tags.latest` 正确、`dist.tarball` 能下载。国内镜像可能还停在占位版本，必要时 `curl -X PUT https://registry.npmmirror.com/dsh-qiniu-sync/sync` 等几分钟。
- **GitHub Release 附件**：不发 npm 时，把 `npm pack` 出的 `.tgz` 传到 Release，条目里加 `tarball:`。`latest/download/` 的文件名别带版本号，否则下次发版就 404；或者钉住 tag。
- **图标**：市场卡片要 GitHub 托管的**位图**（png/jpg，约 96px 方图）。仓库里只有 `icon.svg`，不写 `icon:` 就回退成你的头像。
- **截图**：仓库根放 `screenshots.json`（1–8 张图片的相对路径），市场详情页会展示。

## 在另一台电脑上安装

```bash
# 有 GitHub 仓库之后（不需要 npm，也不需要审批构建）
dsh plugin --profile desktop add github:<owner>/dsh-qiniu-sync

# 已上架、已发 npm 之后
dsh plugin --profile desktop add dsh-qiniu-sync

# 完全离线：把整个目录拷过去
Plugins → Add plugin → 选择该目录
```

装完**完全重启** DeepSeek Harness，再打开 **设置 → 七牛云同步**，填同一个空间名与密钥，配好「路径映射」，点「从云端拉取」。

> 本地目录安装时 profile 里记的是 `link:` 路径，插件跟着目录走；换成 `github:` 或 npm 安装后就不依赖这个目录了。
