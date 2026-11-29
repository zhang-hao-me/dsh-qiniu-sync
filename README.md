# dsh-qiniu-sync

DeepSeek Harness 插件：把会话记录、Skills、Agent 预设、插件清单与工作区产出文件，通过 **七牛云 Kodo（S3 协议）** 备份与跨机同步。

参考实现：本插件的功能与界面借鉴了社区里成熟的 GitHub 同步插件（[chenlie84/dsh-sync-station](https://github.com/chenlie84/dsh-sync-station)、[minghuo/dsh-github-sync](https://github.com/minghuo/dsh-github-sync)、[weibaohui/dsh-sync](https://github.com/weibaohui/dsh-sync)），**只把传输层从 GitHub 换成七牛云 S3**：不建仓库、不需要 `git`、不需要 PAT，凭据只有七牛云的 AccessKey / SecretKey。

## 安装

装完**完全退出并重新打开** DeepSeek Harness（Host 路由在进程启动时装载）。

```bash
# 本地目录
Plugins → Add plugin → 选择本目录
dsh plugin --profile desktop add file:F:\path\to\dsh-qiniu-sync

# 放到 GitHub 之后
dsh plugin --profile desktop add github:<owner>/dsh-qiniu-sync
```

> 本地目录安装时 profile 里记的是 `link:` 路径，插件跟着这个目录走，别删。

## 上架到插件市场

市场只从 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 收录：往那个仓库提一个 `data/plugins/<owner>__dsh-qiniu-sync.yml`。完整步骤、CI 检查项、npm 与发行附件、第二台机器的安装方式，见 **[docs/PUBLISH.md](docs/PUBLISH.md)**；待提交的条目在 **[docs/registry-entry.yml](docs/registry-entry.yml)**。

## 配置

| 字段 | 说明 |
|---|---|
| 区域 | 七牛云存储区域，如 `cn-east-1`（华东-浙江） |
| 空间名称 | Kodo 的空间名（以控制台「空间概览」里的 S3 空间名为准） |
| Endpoint | 留空按区域自动生成 `s3.<region>.qiniucs.com`；也可填 CNAME 专用地址或自建网关 |
| 对象前缀 | 默认 `dsh-qiniu-sync/`；多个前缀等于多套独立备份 |
| AccessKey / SecretKey | 存在 DSH 凭据库；也认 `QINIU_ACCESS_KEY` / `QINIU_SECRET_KEY` 环境变量 |
| 路径映射 | `{from: 原机器路径, to: 本机路径}`；决定换机后会话、Skills、产出文件落到哪 |

换机时最常问的一件事是「路径怎么设」，[docs/DETAIL.md](docs/DETAIL.md) 的「路径怎么落」一节有完整说明：DSH home 内的位置固定，工作区相关的位置由路径映射决定，会话日志内部的 `cwd` 不改写。

## 命令

```bash
node test/drive.mjs        # 离线端到端：假 S3 + SigV4 校验 + 推送/拉取/冲突/路径映射
node test/client-smoke.mjs # 页面无头渲染：注册、首屏、整页
node test/tool-output.mjs  # Agent 工具与 HTTP 路由的契约
npm run check              # 语法检查
```

测试里的对象存储是一个本地 HTTP 服务，它会**按 AWS SigV4 重新计算签名**再决定是否接受请求，并额外用一份 Python 实现交叉校验签名，所以不需要七牛云账号也能验证传输层。

## 目录

```text
index.js            Host 半：HTTP 路由、凭据、定时器、Agent 工具
client.js           浏览器半：设置页（自注册的 __ModuleLoader__ 工厂）
lib/s3.js           SigV4 + S3 对象操作 + vault 语义（清单最后写入）
lib/vault.js        分区收集、加密、会话日志前缀比较、工作区注册表合并
lib/engine.js       偏好、差异计划、推送、拉取、冲突解决、备份、路径映射
lib/paths.js        DSH home 布局、路径映射、工作区/技能根、目录编码
lib/session-log.js  多帧 Zstd 会话日志读取
lib/schedule-next.js 墙上时间排程（夏令时、补跑）
docs/DETAIL.md      功能、路径规则、边界
docs/PUBLISH.md     上架与安装
```

## 许可

MIT
