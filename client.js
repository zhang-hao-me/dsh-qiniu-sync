/**
 * Browser half of Qiniu Cloud Sync.
 *
 * One page under Settings → 七牛云同步: where the bucket is, what this device
 * holds, what a push or pull would change, the one dangerous decision a user
 * actually has to make (a divergent session), and a read-only view of what is
 * already in the cloud.
 *
 * The page never talks to Qiniu itself. It posts to the Host's own route and
 * renders the Host's answer, so the AccessKey/SecretKey never reach the browser
 * and the agent tool and this page perform literally the same operation.
 */

window.__ModuleLoader__.load({
  id: 'dsh-qiniu-sync',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    /** Route root served by the Host half. */
    const ROUTE = '/plugins/dsh-qiniu-sync'

    /** Section ids in display order, with their labels and notes. */
    const PRIMARY_SECTIONS = [
      ['sessions', '会话与消息历史', '每台设备的会话日志按会话 id 归档，起手就能接着上次聊。'],
      ['skills', 'Skills 技能', '用户技能库与各工作区里的 .dsh/skills、.agents/skills。'],
      ['workspaces', '工作区分组', '侧边栏的工作区、会话顺序、归档与置顶状态。'],
      ['presets', 'Agent 预设', '~/.dsh/.agent-presets 下的自定义预设。'],
      ['plugins', '插件清单', 'profile 的依赖列表、bundle 选择与 cordis.patch.yml。'],
      ['files', '产出文件', '指定目录的上传归档（默认关闭）；可按需下载回本机。'],
    ]
    const ADVANCED_SECTIONS = [
      ['prompt', '自定义提示词', 'prompt-inject.md 用户层，默认不同步。'],
      ['credentials', 'API 凭据', 'AES-256-GCM 加密后才离开本机，必须设置口令。'],
      ['attachments', '附件对象', '图片与文件附件本体，体积大，默认不同步。'],
    ]
    const ALL_SECTIONS = new Map([...PRIMARY_SECTIONS, ...ADVANCED_SECTIONS])

    /** Region ids offered in the picker, mirroring the Host's table. */
    const REGIONS = [
      ['cn-east-1', '华东-浙江', 's3.cn-east-1.qiniucs.com'],
      ['cn-east-2', '华东-浙江2', 's3.cn-east-2.qiniucs.com'],
      ['cn-north-1', '华北-河北', 's3.cn-north-1.qiniucs.com'],
      ['cn-south-1', '华南-广东', 's3.cn-south-1.qiniucs.com'],
      ['us-north-1', '北美-洛杉矶', 's3.us-north-1.qiniucs.com'],
      ['ap-southeast-1', '亚太-新加坡', 's3.ap-southeast-1.qiniucs.com'],
      ['ap-southeast-2', '亚太-河内', 's3.ap-southeast-2.qiniucs.com'],
      ['ap-southeast-3', '亚太-胡志明', 's3.ap-southeast-3.qiniucs.com'],
    ]

    /** Action names → what the page says after that action fails. */
    const FAIL_LABELS = {
      save: '保存失败',
      verify: '连接失败',
      plan: '对比失败',
      push: '推送失败',
      pull: '拉取失败',
      secrets: '保存密钥失败',
      restore: '还原失败',
      prune: '清理备份失败',
      download: '下载失败',
    }

    /** Action names → what the page says while they run. */
    const BUSY_LABELS = {
      save: '正在保存设置',
      verify: '正在连接七牛云',
      plan: '正在对比差异',
      push: '正在上传',
      pull: '正在下载并安装',
      secrets: '正在保存密钥',
      restore: '正在还原备份',
      prune: '正在清理备份',
      download: '正在下载文件',
    }

    /** One JSON call against the Host route. */
    async function call(path, body, timeoutMs = 90_000) {
      const response = await fetch(`${ROUTE}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        // A request that never answers would otherwise leave `busy` set forever,
        // and every button on the page disabled with no explanation.
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}：响应不是 JSON`)
      }
      if (payload?.ok === false) {
        const failure = new Error(payload.error ?? `HTTP ${response.status}`)
        failure.code = payload.code ?? null
        throw failure
      }
      return payload
    }

    /**
     * Turn a transport failure into one sentence a user can act on.
     *
     * The raw text stays available, but "GET https://…?list-type=2 → 403
     * InvalidAccessKeyId" is the store talking to a developer, not to someone who
     * wants their sessions backed up.
     */
    function explain(failure) {
      const code = String(failure?.code ?? '')
      const text = String(failure?.message ?? failure ?? '')
      const seen = `${code} ${text}`
      if (/InvalidAccessKeyId/i.test(seen)) return 'AccessKey 不存在：到七牛云控制台「密钥管理」重新复制（注意别带空格）'
      if (/SignatureDoesNotMatch/i.test(seen)) return 'SecretKey 与 AccessKey 不配对：请把两个密钥一起重填'
      if (/NoSuchBucket/i.test(seen)) return '这个区域下没有这个空间：检查空间名称与「区域」是否一致'
      if (/AccessDenied|Forbidden/i.test(seen) && /403/i.test(seen)) return '这对密钥没有该空间的读写权限：确认空间是私有的、密钥属于同一账号'
      if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return 'Endpoint 域名解析失败：检查 Endpoint 拼写，或改用区域默认地址'
      if (/timeout|timed out|aborted|ETIMEDOUT/i.test(text)) return '25 秒内没有响应：检查网络或代理，Endpoint 建议写成 https://…'
      if (/ECONNRESET|ECONNREFUSED|fetch failed/i.test(text)) return '连不上七牛云：检查网络、代理，或 Endpoint 是否正确'
      return text
    }

    /** `1.4 MB` for a byte count. */
    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      const units = ['KB', 'MB', 'GB']
      let value = bytes / 1024
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
    }

    /** Where a working credential came from, in words rather than an id. */
    function describeSource(source) {
      if (typeof source !== 'string' || source === '') return '环境'
      if (source.startsWith('凭据库')) return '本机凭据库'
      if (source.startsWith('环境变量')) return source
      return source
    }

    /** Human description of the schedule, mirroring the Host's own wording. */
    function describeSchedule(schedule) {
      const mode = schedule?.mode === 'pull' ? '拉取' : '推送'
      if (schedule?.kind === 'daily') {
        const time = /^\d{1,2}:\d{2}$/.test(String(schedule.dailyTime ?? '')) ? schedule.dailyTime : '02:00'
        return `每天 ${time} ${mode}`
      }
      const minutes = Math.max(1, Math.min(1440, Number(schedule?.intervalMinutes) || 30))
      return `每 ${minutes} 分钟${mode}`
    }

    /** Local `YYYY-MM-DD HH:mm` for an epoch millisecond or ISO string. */
    function formatTime(value) {
      if (value === null || value === undefined) return '—'
      const date = typeof value === 'number' ? new Date(value) : new Date(String(value))
      if (Number.isNaN(date.getTime())) return '—'
      const pad = (number) => String(number).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** Only `HH:mm` for the "上次检测" line. */
    function formatClock(value) {
      if (value === null || value === undefined) return '—'
      const date = new Date(String(value))
      if (Number.isNaN(date.getTime())) return '—'
      const pad = (number) => String(number).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    // ── styles ────────────────────────────────────────────────────────────────
    const CSS = `
.qs-page,.qs-page *{box-sizing:border-box}
.qs-page{
  container:qs-page / inline-size;width:100%;min-width:0;max-width:720px;
  display:flex;flex-direction:column;gap:14px;
  color:var(--dsw-alias-label-primary,#e6e6e6);font-size:13px;line-height:1.6;
}
.qs-head{display:flex;flex-direction:column;gap:3px}
.qs-title{margin:0;font-size:16px;font-weight:500;line-height:24px}
.qs-hint{margin:0;color:var(--dsw-alias-label-secondary,#a3a3a3);font-size:12px;line-height:18px}
.qs-card{
  border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1,#2f3035));
  border-radius:var(--dsw-radius-xl,12px);
  background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1,#1b1c20));
  padding:14px 16px;display:flex;flex-direction:column;gap:10px;
}
.qs-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}
.qs-card-title{margin:0;font-size:13px;font-weight:600;line-height:20px}
.qs-row{display:flex;align-items:flex-start;gap:8px 10px;flex-wrap:wrap}
.qs-row-split{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}
.qs-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(148px,1fr));gap:10px 14px}
.qs-stat{display:flex;flex-direction:column;gap:1px;min-width:0}
.qs-stat-k{color:var(--dsw-alias-label-secondary,#a3a3a3);font-size:11px;line-height:16px}
.qs-stat-v{font-size:14px;font-weight:600;line-height:20px;overflow-wrap:anywhere}
.qs-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;overflow-wrap:anywhere}
.qs-muted{color:var(--dsw-alias-label-secondary,#a3a3a3)}
.qs-ok{color:var(--dsw-alias-state-success-primary,#4ec97e)}
.qs-warn{color:var(--dsw-alias-state-warn-primary,#e0a142)}
.qs-bad{color:var(--dsw-alias-state-error-primary,#ef6a6a)}
.qs-field{display:flex;flex-direction:column;gap:3px;flex:1 1 200px;min-width:0}
.qs-field-label{font-size:12px;line-height:18px;font-weight:500}
.qs-input,.qs-select{
  appearance:none;font:inherit;font-size:13px;line-height:20px;width:100%;
  padding:6px 9px;border-radius:8px;min-width:0;
  border:1px solid var(--dsw-alias-border-l2,#3a3b40);
  background:var(--dsw-alias-bg-layer-2,#202126);color:var(--dsw-alias-label-primary,#e6e6e6);
}
.qs-select{
  padding-right:26px;
  background-image:linear-gradient(45deg,transparent 50%,var(--dsw-alias-label-secondary,#a3a3a3) 50%),linear-gradient(135deg,var(--dsw-alias-label-secondary,#a3a3a3) 50%,transparent 50%);
  background-position:calc(100% - 14px) 50%,calc(100% - 9px) 50%;
  background-size:5px 5px,5px 5px;background-repeat:no-repeat;
}
.qs-input:focus-visible,.qs-select:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#5686fe));outline-offset:1px}
.qs-input.qs-narrow{flex:0 0 108px}
.qs-btn{
  appearance:none;font:inherit;font-size:13px;line-height:20px;font-weight:500;
  display:inline-flex;align-items:center;gap:6px;align-self:flex-end;
  padding:6px 12px;border-radius:8px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2,#3a3b40);
  background:var(--dsw-alias-bg-layer-2,#202126);color:var(--dsw-alias-label-primary,#e6e6e6);
  transition:background .15s,border-color .15s;
}
.qs-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-3,#26272c)}
.qs-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#5686fe));outline-offset:1px}
.qs-btn:disabled{opacity:.5;cursor:not-allowed}
.qs-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary,#5686fe);color:var(--dsw-alias-label-on-color,#fff)}
.qs-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary,#5686fe));filter:brightness(1.06)}
.qs-btn-danger{color:var(--dsw-alias-state-error-primary,#ef6a6a)}
.qs-btn-danger[data-armed="true"]{border-color:var(--dsw-alias-state-error-primary,#ef6a6a);background:transparent}
.qs-btn-sm{padding:3px 9px;font-size:12px;line-height:18px;align-self:center}
.qs-toggles{display:flex;flex-direction:column;gap:2px;border-top:1px solid var(--dsw-alias-border-l1,#2f3035);padding-top:6px}
.qs-toggle{display:grid;grid-template-columns:1fr auto;align-items:center;gap:2px 12px;padding:6px 0;min-width:0}
.qs-toggle-text{display:flex;flex-direction:column;gap:1px;min-width:0}
.qs-toggle-label{font-size:13px;line-height:20px;font-weight:500}
.qs-toggle-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#a3a3a3)}
.qs-switch{
  position:relative;flex:none;width:36px;height:20px;padding:0;border-radius:999px;corner-shape:round;
  border:1px solid var(--dsw-alias-border-l3,#4a4b50);background:var(--dsw-alias-bg-layer-3,#26272c);
  cursor:pointer;transition:background .15s,border-color .15s;
}
.qs-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary,#5686fe);border-color:transparent}
.qs-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#5686fe));outline-offset:2px}
.qs-switch::after{
  content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;
  background:var(--dsw-alias-label-primary,#fff);transition:transform .15s;
}
.qs-switch[aria-checked="true"]::after{transform:translateX(16px);background:var(--dsw-alias-label-on-color,#fff)}
.qs-tabs{display:inline-flex;gap:2px;padding:2px;border-radius:9px;background:var(--dsw-alias-bg-layer-2,#202126);border:1px solid var(--dsw-alias-border-l1,#2f3035)}
.qs-tab{
  appearance:none;font:inherit;font-size:12px;line-height:18px;padding:3px 12px;border-radius:7px;
  border:none;background:transparent;color:var(--dsw-alias-label-secondary,#a3a3a3);cursor:pointer;
}
.qs-tab[aria-selected="true"]{background:var(--dsw-alias-bg-layer-1,#1b1c20);color:var(--dsw-alias-label-primary,#e6e6e6);font-weight:500}
.qs-list{display:flex;flex-direction:column;gap:0}
.qs-item{
  display:grid;grid-template-columns:1fr auto;align-items:center;gap:4px 12px;
  padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#2f3035);min-width:0;
}
.qs-item:last-child{border-bottom:none}
.qs-item-main{display:flex;flex-direction:column;gap:0;min-width:0}
.qs-item-title{font-size:12px;line-height:18px;font-weight:500;overflow-wrap:anywhere}
.qs-item-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#a3a3a3);overflow-wrap:anywhere}
.qs-item-side{display:flex;align-items:center;gap:6px;flex:none}
.qs-notice{
  border-radius:8px;padding:8px 10px;font-size:12px;line-height:18px;
  border:1px solid var(--dsw-alias-border-l1,#2f3035);background:var(--dsw-alias-bg-layer-2,#202126);
  overflow-wrap:anywhere;
}
.qs-notice-bad{border-color:var(--dsw-alias-state-error-primary,#ef6a6a);color:var(--dsw-alias-state-error-primary,#ef6a6a)}
.qs-sticky{position:sticky;top:0;z-index:3;display:flex;flex-direction:column;gap:6px;padding:2px 0;
  background:var(--dsw-alias-bg-layer-1,#1b1c20);box-shadow:0 6px 10px -8px rgba(0,0,0,.45)}
.qs-busy{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#a3a3a3)}
.qs-notice-ok{border-color:var(--dsw-alias-state-success-primary,#4ec97e);color:var(--dsw-alias-state-success-primary,#4ec97e)}
.qs-empty{padding:7px 0;font-size:12px;color:var(--dsw-alias-label-secondary,#a3a3a3)}
.qs-divider{height:1px;background:var(--dsw-alias-border-l1,#2f3035)}
.qs-badge{
  flex:none;font-size:11px;line-height:16px;padding:1px 7px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l2,#3a3b40);color:var(--dsw-alias-label-secondary,#a3a3a3);
}
.qs-badge-ahead{border-color:var(--dsw-alias-state-warn-primary,#e0a142);color:var(--dsw-alias-state-warn-primary,#e0a142)}
.qs-badge-new{border-color:var(--dsw-alias-brand-primary,#5686fe);color:var(--dsw-alias-brand-primary,#5686fe)}
.qs-badge-bad{border-color:var(--dsw-alias-state-error-primary,#ef6a6a);color:var(--dsw-alias-state-error-primary,#ef6a6a)}
.qs-scroll{max-height:232px;overflow:auto;overscroll-behavior:contain}
.qs-scroll-tall{max-height:340px;overflow:auto;overscroll-behavior:contain}
.qs-details summary{cursor:pointer;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#a3a3a3)}
.qs-details pre{margin:4px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px;line-height:16px}
@container qs-page (max-width:560px){
  .qs-grid{grid-template-columns:repeat(auto-fit,minmax(120px,1fr))}
}
`

    // ── primitives ────────────────────────────────────────────────────────────

    /** Labelled switch matching the host's `role="switch"` semantics. */
    function Switch({ checked, onChange, label, busy }) {
      return h('button', {
        type: 'button',
        className: 'qs-switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled: busy === true,
        onClick: () => onChange(!checked),
      })
    }

    /** Stat cell. */
    function Stat({ label, value, tone }) {
      return h(
        'div',
        { className: 'qs-stat' },
        h('span', { className: 'qs-stat-k' }, label),
        h('span', { className: `qs-stat-v${tone === undefined ? '' : ` ${tone}`}` }, value),
      )
    }

    /** One row in a list: title, note, and a trailing side. */
    function Item({ title, note, side, mono }) {
      return h(
        'div',
        { className: 'qs-item' },
        h(
          'div',
          { className: 'qs-item-main' },
          h('span', { className: `qs-item-title${mono ? ' qs-mono' : ''}` }, title),
          note === undefined || note === null ? null : h('span', { className: 'qs-item-note' }, note),
        ),
        h('div', { className: 'qs-item-side' }, side ?? null),
      )
    }

    /** A labelled input. */
    function Field({ label, hint, grow, children }) {
      return h(
        'div',
        { className: 'qs-field', style: grow === undefined ? undefined : { flex: grow } },
        h('span', { className: 'qs-field-label' }, label),
        children,
        hint === undefined ? null : h('span', { className: 'qs-toggle-note' }, hint),
      )
    }

    /**
     * A destructive action that needs a second click.
     *
     * One click arms it for four seconds; the label changes to what will happen.
     * A dialog would be heavier than the action deserves, and a single click on
     * "还原" can overwrite work that only exists locally.
     */
    function ConfirmButton({ label, confirmLabel, onConfirm, busy, className }) {
      const [armed, setArmed] = useState(false)
      useEffect(() => {
        if (armed !== true) return undefined
        const timer = setTimeout(() => setArmed(false), 4000)
        return () => clearTimeout(timer)
      }, [armed])
      return h(
        'button',
        {
          type: 'button',
          className: `qs-btn qs-btn-sm qs-btn-danger${className === undefined ? '' : ` ${className}`}`,
          'data-armed': armed ? 'true' : 'false',
          disabled: busy === true,
          onClick: () => {
            if (armed === true) {
              setArmed(false)
              void onConfirm()
              return
            }
            setArmed(true)
          },
        },
        armed === true ? confirmLabel : label,
      )
    }

    // ── page ──────────────────────────────────────────────────────────────────

    /**
     * The settings page.
     *
     * State is one snapshot from the Host plus local form fields. Actions that
     * change preferences patch the snapshot from the Host's own answer instead of
     * re-reading everything: a full `/status` would re-probe the bucket, and a
     * toggle must not wait on the network.
     */
    function SyncPage() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState(null)
      const [plan, setPlan] = useState(null)
      const [planAt, setPlanAt] = useState(null)
      const [backups, setBackups] = useState(null)
      const [cloud, setCloud] = useState(null)
      const [tab, setTab] = useState('cloud')
      const [cloudLimit, setCloudLimit] = useState(300)
      const [drafts, setDrafts] = useState({ endpoint: '', region: 'cn-east-1', bucket: '', prefix: '', label: '', rootPath: '', accessKey: '', secretKey: '' })
      const [passphrase, setPassphrase] = useState('')
      const [forcePull, setForcePull] = useState(false)
      const [mapDraft, setMapDraft] = useState({ from: '', to: '' })
      const [mapSuggest, setMapSuggest] = useState(null)
      const draftSeeded = useRef(false)
      // Derived once, before any callback closes over it: a mapping list that
      // changes identity on every render would re-arm every callback below.
      const pathMap = status?.preferences?.pathMap ?? []

      const refresh = useCallback(async (probe = false) => {
        try {
          const snapshot = await call(`/status${probe ? '?probe=1' : ''}`)
          setStatus(snapshot)
          setError(null)
          return snapshot
        } catch (failure) {
          setError(explain(failure))
          return null
        }
      }, [])

      useEffect(() => {
        void refresh(false)
      }, [refresh])

      // Seed the text fields once, from the first successful snapshot. Writing
      // them on every refresh would overwrite what the user is typing.
      useEffect(() => {
        if (status === null || draftSeeded.current) return
        draftSeeded.current = true
        setDrafts((current) => ({
          ...current,
          endpoint: status.preferences?.endpoint ?? '',
          region: status.preferences?.region ?? 'cn-east-1',
          bucket: status.preferences?.bucket ?? '',
          prefix: status.preferences?.prefix ?? '',
          label: status.preferences?.deviceLabel ?? '',
        }))
      }, [status])

      /** Run one Host action with shared busy/notice handling. */
      const run = useCallback(
        async (name, operation, success) => {
          setBusy(name)
          setNotice(null)
          setError(null)
          try {
            const value = await operation()
            if (success !== undefined) setNotice(success(value))
            return value
          } catch (failure) {
            const label = name.startsWith('resolve:') ? '解决冲突失败' : FAIL_LABELS[name] ?? '操作失败'
            setError(`${label}：${explain(failure)}`)
            return null
          } finally {
            setBusy(null)
          }
        },
        [],
      )

      /** Save preferences and patch the snapshot with the Host's own answer. */
      const savePreferences = useCallback(
        async (patch, message = '设置已保存') => {
          setBusy('save')
          setError(null)
          setNotice(null)
          try {
            const value = await call('/preferences', { preferences: patch })
            setStatus((current) => (current === null ? current : { ...current, preferences: value.preferences }))
            if (message !== null) setNotice(message)
            return value.preferences
          } catch (failure) {
            setError(`保存失败：${explain(failure)}`)
            return null
          } finally {
            setBusy(null)
          }
        },
        [],
      )

      const toggleSection = useCallback(
        (key, next) => {
          const sections = { ...(status?.preferences?.sections ?? {}), [key]: next }
          void savePreferences({ sections }, `${ALL_SECTIONS.get(key)?.[1] ?? key}已${next ? '开启' : '关闭'}`)
        },
        [savePreferences, status],
      )

      const doRefreshStatus = useCallback(
        () =>
          run('verify', async () => {
            const snapshot = await call('/status?probe=1')
            setStatus(snapshot)
            return snapshot
          }, (snapshot) =>
            snapshot.remote?.ok === true
              ? `已连接：${snapshot.remote.bucket}（${snapshot.remote.region}）`
              : `未连接：${explain({ message: snapshot.remote?.error ?? '', code: snapshot.remote?.code })}`),
        [run],
      )

      const doVerify = useCallback(
        () =>
          run(
            'verify',
            async () => {
              const value = await call('/verify', {
                bucket: drafts.bucket.trim(),
                endpoint: drafts.endpoint.trim(),
                region: drafts.region,
                prefix: drafts.prefix,
              })
              setDrafts((current) => ({
                ...current,
                bucket: value.result.bucket,
                endpoint: current.endpoint,
                prefix: value.result.prefix,
              }))
              await refresh(false)
              return value
            },
            (value) =>
              `连接成功：${value.result.bucket}（${value.result.region}）${
                value.result.hasManifest ? '，云端已有同步清单，可以直接拉取' : '，云端还是空的，先推送一次'
              }`,
          ),
        [drafts, refresh, run],
      )

      const saveKeys = useCallback(async () => {
        const accessKey = drafts.accessKey.trim()
        const secretKey = drafts.secretKey.trim()
        const has = status?.secrets ?? {}
        if (accessKey === '' && secretKey === '' && has.hasAccessKey === true && has.hasSecretKey === true) {
          setError('两个密钥都已配置；要更换请填写新的值')
          return
        }
        if (accessKey === '' && has.hasAccessKey !== true) {
          setError('还需要填写 AccessKey')
          return
        }
        if (secretKey === '' && has.hasSecretKey !== true) {
          setError('还需要填写 SecretKey')
          return
        }
        const body = {}
        if (accessKey !== '') body.accessKey = accessKey
        if (secretKey !== '') body.secretKey = secretKey
        const value = await run('secrets', () => call('/secrets', body), () => '密钥已保存到本机凭据库')
        if (value !== null) setDrafts((current) => ({ ...current, accessKey: '', secretKey: '' }))
      }, [drafts.accessKey, drafts.secretKey, run, status])

      const clearKeys = useCallback(
        () => run('secrets', () => call('/secrets/clear', {}), () => '密钥已清除；重新填写后才能同步'),
        [run],
      )

      const doPlan = useCallback(
        () =>
          run('plan', async () => {
            const value = await call('/plan', {})
            setPlan(value.plan)
            setPlanAt(new Date().toISOString())
            return value
          }),
        [run],
      )

      const doPush = useCallback(async () => {
        const value = await run(
          'push',
          () => call('/push', passphrase === '' ? {} : { passphrase }),
          (result) =>
            result.result.noChanges === true
              ? '云端已是最新：本次没有上传任何文件'
              : `已推送：上传 ${result.result.written?.length ?? 0} 个文件到 ${status?.remote?.bucket ?? ''}/${status?.remote?.prefix ?? ''}，` +
                `跳过 ${result.result.skipped?.length ?? 0} 个未变文件`,
        )
        if (value !== null) {
          setPlan(null)
          await refresh(false)
        }
      }, [passphrase, refresh, run, status])

      const doPull = useCallback(async () => {
        const value = await run(
          'pull',
          () => call('/pull', { ...(passphrase === '' ? {} : { passphrase }), ...(forcePull ? { force: true } : {}) }),
          (result) => {
            const staged = result.result.staged?.length ?? 0
            const conflicts = result.result.conflicts?.length ?? 0
            const parts = [`已拉取：安装 ${result.result.installed.length} 个文件`]
            if (staged > 0) parts.push(`${staged} 个正在运行的会话已暂存，关闭对话后重新拉取即可安装`)
            if (conflicts > 0) parts.push(`${conflicts} 个技能文件本机也改过，已存进暂存目录（第 4 步「差异」里可处理）`)
            return parts.join('；')
          },
        )
        setForcePull(false)
        if (value !== null) {
          setPlan(null)
          await refresh(false)
          if ((value.result.conflicts?.length ?? 0) > 0) await doPlan()
        }
      }, [doPlan, forcePull, passphrase, refresh, run])

      const doResolve = useCallback(
        (conflict, choice) =>
          run(
            `resolve:${conflict.id}`,
            () => call('/resolve', { conflict, choice }),
            (value) => `会话 ${value.result.id} 已按「${choice === 'local' ? '本机' : '云端'}」版本解决`,
          ).then(() => {
            setPlan(null)
            return doPlan()
          }),
        [run, doPlan],
      )

      const loadBackups = useCallback(async () => {
        try {
          const value = await call('/backups')
          setBackups(value.backups ?? [])
        } catch (failure) {
          setError(`读取备份失败：${explain(failure)}`)
        }
      }, [])

      const loadCloud = useCallback(async () => {
        try {
          const value = await call('/cloud', { limit: 800 })
          setCloud(value)
        } catch (failure) {
          setError(`读取云端内容失败：${explain(failure)}`)
        }
      }, [])

      const switchTab = useCallback(
        (next) => {
          setTab(next)
          if (next === 'cloud' && cloud === null) void loadCloud()
          if (next === 'backups' && backups === null) void loadBackups()
        },
        [backups, cloud, loadBackups, loadCloud],
      )

      const restore = useCallback(
        (name) => run('restore', () => call('/restore-backup', { name }), (value) => `已还原到 ${value.restored}`).then(() => loadBackups()),
        [loadBackups, run],
      )


      const download = useCallback(
        (row, into) =>
          run(
            'download',
            () => call('/cloud/download', { key: row.key, ...(into === 'root' ? { into: 'root' } : {}) }),
            (value) => (value.restoredInto === null ? `已下载到 ${value.target}（${value.pretty}）` : `已还原到 ${value.target}（覆盖前已备份）`),
          ),
        [run],
      )

      /** Restore one archived output folder into this machine's mapped folder. */
      const restoreFolder = useCallback(
        (group) =>
          run(
            'files-restore',
            () => call('/files/restore', { label: group.label, device: group.device }, 300_000),
            (value) =>
              `已恢复 ${value.result.restored} 个文件到 ${value.result.root}` +
              (value.result.created ? '（目录是新建的）' : '') +
              (value.result.truncated ? '；云端还有更多，再点一次继续' : ''),
          ),
        [run],
      )

      const savePathMap = useCallback(
        (next, message) => savePreferences({ pathMap: next }, message),
        [savePreferences],
      )

      const addMapping = useCallback(
        (entry) => {
          try {
            const from = String(entry?.from ?? mapDraft.from).trim()
            const to = String(entry?.to ?? mapDraft.to).trim()
            if (from === '' || to === '') {
              setError('映射需要同时填写「云端/原机器路径」和「本机路径」')
              return
            }
            if (pathMap.some((existing) => String(existing.from).toLowerCase() === from.toLowerCase())) {
              setError('这条「原机器路径」已经有映射了；先移除旧的那条再添加')
              return
            }
            const next = [...pathMap, { from, to }]
            void savePathMap(next, '路径映射已添加；下次拉取就会按它落盘').then((saved) => {
              if (saved !== null) {
                setMapDraft({ from: '', to: '' })
                setMapSuggest(null)
              }
            })
          } catch (failure) {
            // A throw inside an onClick is invisible in a page this dense; it
            // looked exactly like "the button does nothing".
            setError(`添加映射失败：${failure?.message ?? String(failure)}`)
          }
        },
        [mapDraft, pathMap, savePathMap],
      )

      const removeMapping = useCallback(
        (index) => {
          const next = [...pathMap]
          next.splice(index, 1)
          void savePathMap(next, '路径映射已移除')
        },
        [pathMap, savePathMap],
      )

      const applyAllSuggestions = useCallback(() => {
        if (mapSuggest === null || mapSuggest.suggestions.length === 0) return
        const next = [...pathMap, ...mapSuggest.suggestions.map((entry) => ({ from: entry.from, to: entry.to }))]
        void savePathMap(next, `已应用 ${mapSuggest.suggestions.length} 条建议映射`).then((saved) => {
          if (saved !== null) setMapSuggest(null)
        })
      }, [mapSuggest, pathMap, savePathMap])
      const loadSuggestions = useCallback(
        () =>
          run('plan', async () => {
            const value = await call('/path-map/suggest', {})
            setMapSuggest(value)
            return value
          }, (value) =>
            value.suggestions.length > 0
              ? `云端有 ${value.suggestions.length} 个工作区可以映射到本机`
              : '没有可自动建议的映射：云端工作区在本机没有同名结尾的目录，请手工填写'),
        [run],
      )

      const patch = useCallback((values) => setDrafts((current) => ({ ...current, ...values })), [])

      const addRoot = useCallback(async () => {
        const path = drafts.rootPath.trim()
        if (path === '') return
        const roots = [...(status?.preferences?.fileRoots ?? []), { path, label: '' }]
        const saved = await savePreferences({ fileRoots: roots }, '目录已添加')
        if (saved !== null) patch({ rootPath: '' })
      }, [drafts.rootPath, savePreferences, status, patch])

      const removeRoot = useCallback(
        (index) => {
          const roots = [...(status?.preferences?.fileRoots ?? [])]
          roots.splice(index, 1)
          void savePreferences({ fileRoots: roots }, '目录已移除')
        },
        [savePreferences, status],
      )

      if (status === null) {
        return h(
          'div',
          { className: 'qs-page' },
          h(
            'div',
            { className: 'qs-head' },
            h('h2', { className: 'qs-title' }, '七牛云同步'),
            h('p', { className: 'qs-hint' }, '把会话、Skills 与配置备份到七牛云 Kodo（S3 协议）'),
          ),
          error === null
            ? h('div', { className: 'qs-notice' }, '正在读取本机状态…')
            : h('div', { className: 'qs-notice qs-notice-bad' }, error),
        )
      }

      const preferences = status.preferences ?? {}
      const sections = preferences.sections ?? {}
      const schedule = preferences.schedule ?? {}
      const secrets = status.secrets ?? {}
      const remote = status.remote ?? {}
      const local = status.local ?? {}
      const roots = preferences.fileRoots ?? []
      const remoteOk = remote.ok === true
      const keysReady = secrets.hasAccessKey === true && secrets.hasSecretKey === true
      const bucketReady = String(preferences.bucket ?? '').trim() !== ''
      const ready = remoteOk === true
      const regionRow = REGIONS.find(([id]) => id === (drafts.region || 'cn-east-1'))
      const effectiveEndpoint = drafts.endpoint.trim() === '' ? regionRow?.[2] ?? 's3.cn-east-1.qiniucs.com' : drafts.endpoint.trim()
      const credentialSection = sections.credentials === true
      const passphraseMissing = credentialSection && passphrase === ''
      const busyText = busy === null ? '' : BUSY_LABELS[busy] ?? busy
      const anotherDevice = remote.manifest?.device?.id !== undefined && remote.manifest.device.id !== status.device?.id
      // Archived output folders, grouped from the object list: one row per
      // folder with a restore action, instead of one row per file.
      const fileGroups = (() => {
        const groups = new Map()
        for (const row of cloud?.rows ?? []) {
          const match = /^files\/([^/]+)\/([^/]+)\//.exec(row.path)
          if (match === null) continue
          const key = `${match[1]}/${match[2]}`
          const current = groups.get(key) ?? { device: match[1], label: match[2], files: 0, bytes: 0 }
          current.files += 1
          current.bytes += row.size
          groups.set(key, current)
        }
        return [...groups.values()].map((group) => ({ ...group, name: group.label.replace(/^[0-9a-f]{12}-/, '') }))
      })()
      const blocking = remoteOk === false && bucketReady === true && keysReady === true

      return h(
        'div',
        { className: 'qs-page' },
        h(
          'div',
          { className: 'qs-head' },
          h('h2', { className: 'qs-title' }, '七牛云同步'),
          h(
            'p',
            { className: 'qs-hint' },
            '把本机的会话记录、Skills 与插件配置备份到七牛云 Kodo；换一台电脑填同样的空间名称与密钥，先拉取就能接着上次的进度。',
          ),
        ),

        error === null && notice === null
          ? null
          : h(
              'div',
              { className: 'qs-sticky', role: 'status' },
              error === null ? null : h('div', { className: 'qs-notice qs-notice-bad' }, error),
              notice === null ? null : h('div', { className: 'qs-notice qs-notice-ok' }, notice),
            ),

        // ── 1. 存储空间 ────────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h('h3', { className: 'qs-card-title' }, '七牛云存储空间'),
            h(
              'div',
              { className: 'qs-row', style: { alignItems: 'center' } },
              h(
                'span',
                { className: `qs-badge${remoteOk ? ' qs-badge-new' : bucketReady && keysReady ? ' qs-badge-bad' : ' qs-badge-ahead'}` },
                remoteOk ? '已连接' : bucketReady && keysReady ? '连接失败' : '未配置',
              ),
              h(
                'button',
                { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null || bucketReady === false || keysReady === false, onClick: () => void doRefreshStatus() },
                '刷新云端状态',
              ),
            ),
          ),
          h(
            'div',
            { className: 'qs-row' },
            h(
              'div',
              { className: 'qs-field', style: { flex: '0 0 190px' } },
              h('span', { className: 'qs-field-label' }, '区域'),
              h(
                'select',
                { className: 'qs-select', value: drafts.region, 'aria-label': '区域', onChange: (event) => patch({ region: event.target.value }) },
                ...REGIONS.map(([id, label]) => h('option', { value: id, key: id }, `${label}（${id}）`)),
              ),
            ),
            h(
              Field,
              { label: '空间名称（bucket）', grow: '1 1 200px' },
              h('input', {
                className: 'qs-input',
                value: drafts.bucket,
                spellCheck: false,
                placeholder: '例如 my-dsh-vault',
                'aria-label': '空间名称',
                onChange: (event) => patch({ bucket: event.target.value }),
              }),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'qs-btn',
                disabled: busy !== null,
                onClick: () =>
                  void savePreferences(
                    { bucket: drafts.bucket.trim(), endpoint: drafts.endpoint.trim(), region: drafts.region, prefix: drafts.prefix },
                    '空间设置已保存',
                  ),
              },
              '保存空间设置',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'qs-btn qs-btn-primary',
                disabled: busy !== null,
                onClick: () => void doVerify(),
              },
              busy === 'verify' ? '连接中…' : '测试连接',
            ),
          ),
          h(
            'div',
            { className: 'qs-row' },
            h(
              Field,
              { label: 'Endpoint', grow: '2 1 300px', hint: `留空按区域自动生成：${regionRow?.[2] ?? ''}` },
              h('input', {
                className: 'qs-input',
                value: drafts.endpoint,
                spellCheck: false,
                placeholder: 's3.cn-east-1.qiniucs.com',
                'aria-label': 'Endpoint',
                onChange: (event) => patch({ endpoint: event.target.value }),
              }),
            ),
            h(
              Field,
              { label: '对象前缀', grow: '1 1 200px', hint: '留空则写在空间根目录；不同前缀等于两套备份' },
              h('input', {
                className: 'qs-input',
                value: drafts.prefix,
                spellCheck: false,
                placeholder: 'dsh-qiniu-sync/',
                'aria-label': '对象前缀',
                onChange: (event) => patch({ prefix: event.target.value }),
              }),
            ),
          ),
          h('span', { className: 'qs-hint qs-mono' }, `实际地址：https://${effectiveEndpoint}/${drafts.bucket.trim() || '<空间名称>'}/${drafts.prefix || ''}`),
          ready || blocking
            ? null
            : h(
                'div',
                { className: 'qs-notice' },
                bucketReady === false
                  ? '还没有配置：① 选区域、填空间名称并保存；② 在下面「访问密钥」里填 AccessKey / SecretKey；③ 回来点「测试连接」。'
                  : '还没有配置密钥：在下面「访问密钥」里填 AccessKey 与 SecretKey 并保存，之后就能测试连接。',
              ),
          bucketReady && keysReady && remoteOk === false
            ? h(
                'div',
                { className: 'qs-notice qs-notice-bad' },
                h('div', null, `连接失败：${explain({ message: remote.error ?? '', code: remote.code })}`),
                h(
                  'details',
                  { className: 'qs-details' },
                  h('summary', null, '技术详情'),
                  h('pre', null, remote.error ?? ''),
                ),
              )
            : null,
          h(
            'div',
            { className: 'qs-grid' },
            h(Stat, { label: '云端最近推送', value: remoteOk && remote.manifest ? formatTime(remote.manifest.pushedAt) : '—' }),
            h(Stat, { label: '云端会话数', value: remoteOk && remote.manifest?.counts ? String(remote.manifest.counts.sessions ?? 0) : '—' }),
            h(Stat, { label: '云端文件数', value: remoteOk && remote.manifest ? String(remote.manifest.files ?? 0) : '—' }),
            h(Stat, { label: '本机会话数', value: String(local.sessions ?? 0) }),
            h(Stat, { label: '本机数据量', value: formatBytes(local.bytes ?? 0) }),
            h(Stat, { label: '上次检测', value: remote.checkedAt ? formatClock(remote.checkedAt) : '—' }),
          ),
          h(
            'div',
            { className: 'qs-row' },
            h(
              Field,
              { label: '这台设备的名称', hint: `设备 ID ${status.device?.id ?? '—'}（决定产出文件归档到哪个目录）` },
              h('input', {
                className: 'qs-input',
                value: drafts.label,
                placeholder: '例如 家里的台式机',
                'aria-label': '设备名称',
                onChange: (event) => patch({ label: event.target.value }),
              }),
            ),
            h(
              'button',
              { type: 'button', className: 'qs-btn', disabled: busy !== null, onClick: () => void savePreferences({ deviceLabel: drafts.label.trim() }, '设备名称已保存') },
              '保存名称',
            ),
          ),
          anotherDevice
            ? h(
                'div',
                { className: 'qs-notice' },
                h('div', null, `云端最近一次推送来自「${remote.manifest?.device?.label ?? remote.manifest?.device?.id ?? '另一台设备'}」；这台设备还没拉取过。`),
                h(
                  'button',
                  { type: 'button', className: 'qs-btn qs-btn-primary', disabled: busy !== null || remoteOk === false, onClick: () => void doPull() },
                  '拉取到这台设备',
                ),
              )
            : null,
        ),

        // ── 2. 访问密钥 ────────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h('h3', { className: 'qs-card-title' }, '访问密钥'),
            h('span', { className: `qs-badge${keysReady ? ' qs-badge-new' : ' qs-badge-bad'}` }, keysReady ? '已就绪' : '未配置'),
          ),
          h(
            'span',
            { className: 'qs-toggle-note' },
            [
              keysReady ? `密钥来自${describeSource(secrets.source)}` : '在七牛云控制台「密钥管理」里创建 AccessKey / SecretKey',
              keysReady ? '只写不回读：页面永远拿不到已保存的密钥明文' : null,
            ].filter(Boolean).join(' · '),
          ),
          h(
            'div',
            { className: 'qs-row' },
            h(
              Field,
              { label: 'AccessKey' },
              h('input', {
                className: 'qs-input',
                type: 'password',
                value: drafts.accessKey,
                autoComplete: 'off',
                spellCheck: false,
                placeholder: keysReady ? '已配置（留空保持不变）' : '在控制台复制',
                'aria-label': 'AccessKey',
                onChange: (event) => patch({ accessKey: event.target.value }),
              }),
            ),
            h(
              Field,
              { label: 'SecretKey' },
              h('input', {
                className: 'qs-input',
                type: 'password',
                value: drafts.secretKey,
                autoComplete: 'off',
                spellCheck: false,
                placeholder: keysReady ? '已配置（留空保持不变）' : '只显示一次，注意保存',
                'aria-label': 'SecretKey',
                onChange: (event) => patch({ secretKey: event.target.value }),
              }),
            ),
            h(
              'button',
              { type: 'button', className: 'qs-btn qs-btn-primary', disabled: busy !== null, onClick: () => void saveKeys() },
              busy === 'secrets' ? '保存中…' : '保存密钥',
            ),
            keysReady
              ? h(ConfirmButton, { label: '清除', confirmLabel: '再点一次：清除密钥', onConfirm: clearKeys, busy: busy !== null })
              : null,
          ),
          credentialSection
            ? h(
                Field,
                { label: '凭据加密口令（至少 8 位，不保存）', hint: '推送和拉取要填同一个口令；口令丢失 = 那份凭据永久打不开' },
                h('input', {
                  className: 'qs-input',
                  type: 'password',
                  value: passphrase,
                  autoComplete: 'off',
                  placeholder: '仅本次使用，不会保存',
                  'aria-label': '凭据加密口令',
                  onChange: (event) => setPassphrase(event.target.value),
                }),
              )
            : null,
        ),

        // ── 3. 推送与拉取 ──────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h('h3', { className: 'qs-card-title' }, '推送与拉取'),
            h('span', { className: 'qs-hint' }, busyText),
          ),
          h(
            'div',
            { className: 'qs-row', style: { alignItems: 'center' } },
            h(
              'button',
              { type: 'button', className: 'qs-btn', disabled: busy !== null || ready === false, onClick: () => void doPlan() },
              busy === 'plan' ? '对比中…' : '预览差异',
            ),
            h(
              'button',
              { type: 'button', className: 'qs-btn qs-btn-primary', disabled: busy !== null || ready === false || passphraseMissing, onClick: () => void doPush() },
              busy === 'push' ? '上传中…' : '推送到云端',
            ),
            h(
              'button',
              { type: 'button', className: 'qs-btn', disabled: busy !== null || ready === false, onClick: () => void doPull() },
              busy === 'pull' ? '下载中…' : '从云端拉取',
            ),
            h('span', { className: 'qs-hint' }, ready ? '' : '先完成上面 ① 空间 ② 密钥，按钮才可用'),
          ),
          passphraseMissing
            ? h('span', { className: 'qs-hint qs-warn' }, '已开启「API 凭据」同步：在「访问密钥」里填一个至少 8 位的加密口令，或关掉该分区后再推送。')
            : null,
          h(
            'div',
            { className: 'qs-toggle' },
            h(
              'div',
              { className: 'qs-toggle-text' },
              h('span', { className: 'qs-toggle-label' }, '强制覆盖本机 Skills 文件'),
              h('span', { className: 'qs-toggle-note' }, '只影响技能文件：本机改过的技能会被云端版本替换（覆盖前自动备份）。会话不会被覆盖。'),
            ),
            h(Switch, { checked: forcePull, label: '强制覆盖本机 Skills 文件', busy: busy !== null, onChange: setForcePull }),
          ),
          preferences.lastSyncAt === null || preferences.lastSyncAt === undefined
            ? null
            : h(
                'span',
                { className: 'qs-hint' },
                `上次同步：${formatTime(preferences.lastSyncAt)}（${preferences.lastDirection === 'push' ? '推送' : '拉取'}）`,
              ),
        ),

        // ── 4. 差异 ────────────────────────────────────────────────────────────
        plan === null
          ? null
          : h(
              'section',
              { className: 'qs-card' },
              h(
                'div',
                { className: 'qs-card-head' },
                h('h3', { className: 'qs-card-title' }, planAt === null ? '差异' : `差异（生成于 ${formatClock(planAt)}）`),
                h(
                  'span',
                  { className: 'qs-hint' },
                  `拉取 ${plan.counts.pullNew + plan.counts.pullAhead} 个 · 推送 ${plan.counts.pushNew + plan.counts.pushAhead} 个 · 冲突 ${plan.counts.conflicts} 个`,
                ),
              ),

              plan.conflicts.length === 0
                ? null
                : h(
                    'div',
                    { className: 'qs-list qs-scroll' },
                    ...plan.conflicts.map((conflict) =>
                      h(Item, {
                        key: `c-${conflict.id}`,
                        title: conflict.id,
                        mono: true,
                        note: `两边都有新增事件：本机 ${conflict.localEvents} 条 · 云端 ${conflict.remoteEvents} 条`,
                        side: h(
                          'div',
                          { className: 'qs-item-side' },
                          h(
                            'button',
                            { type: 'button', className: 'qs-btn qs-btn-sm qs-btn-danger', disabled: busy !== null, onClick: () => void doResolve(conflict, 'local') },
                            '保留本机',
                          ),
                          h(
                            'button',
                            { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null, onClick: () => void doResolve(conflict, 'remote') },
                            '采用云端',
                          ),
                        ),
                      }),
                    ),
                  ),

              h(
                'div',
                { className: 'qs-list qs-scroll' },
                ...(plan.pull.length === 0 && plan.push.length === 0
                  ? [h('div', { key: 'empty', className: 'qs-empty' }, '本机与云端已一致。')]
                  : [
                      ...plan.pull.slice(0, 60).map((entry) =>
                        h(Item, {
                          key: `p-${entry.id}`,
                          title: entry.id,
                          mono: true,
                          note:
                            entry.kind === 'new'
                              ? `云端新增，${entry.remote.events} 条事件`
                              : `云端版本更长：${entry.remote.localEvents} → ${entry.remote.events} 条`,
                          side: h('span', { className: 'qs-badge qs-badge-new' }, entry.kind === 'new' ? '拉取' : '可更新'),
                        }),
                      ),
                      ...plan.push.slice(0, 60).map((entry) =>
                        h(Item, {
                          key: `u-${entry.id}`,
                          title: entry.id,
                          mono: true,
                          note:
                            entry.kind === 'new'
                              ? `本机独有，${entry.localEvents} 条事件`
                              : `本机版本更长：${entry.remoteEvents} → ${entry.localEvents} 条`,
                          side: h('span', { className: 'qs-badge qs-badge-ahead' }, entry.kind === 'new' ? '待推送' : '可上传'),
                        }),
                      ),
                    ]),
              ),

              plan.otherSections.length === 0
                ? null
                : h(
                    'div',
                    { className: 'qs-list' },
                    ...plan.otherSections.map((row) =>
                      h(Item, {
                        key: `s-${row.section}`,
                        title: sectionLabel(row.section),
                        note: `本机 ${row.local} 项 · 云端 ${row.remote} 项`,
                      }),
                    ),
                  ),
            ),

        // ── 5. 同步内容 ────────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h('h3', { className: 'qs-card-title' }, '同步内容'),
            h('span', { className: 'qs-hint' }, '关掉的分区既不上传，也不会删除云端已有内容。'),
          ),
          h(
            'div',
            { className: 'qs-toggles' },
            ...PRIMARY_SECTIONS.map(([key, label, note]) =>
              h(
                'div',
                { className: 'qs-toggle', key },
                h(
                  'div',
                  { className: 'qs-toggle-text' },
                  h('span', { className: 'qs-toggle-label' }, label),
                  h('span', { className: 'qs-toggle-note' }, note),
                ),
                h(Switch, { checked: sections[key] === true, label, busy: busy !== null, onChange: (next) => toggleSection(key, next) }),
              ),
            ),
          ),
          h(
            'details',
            { className: 'qs-details' },
            h('summary', null, '更多分区：自定义提示词 / API 凭据 / 附件'),
            ...ADVANCED_SECTIONS.map(([key, label, note]) =>
              h(
                'div',
                { className: 'qs-toggle', key },
                h(
                  'div',
                  { className: 'qs-toggle-text' },
                  h('span', { className: 'qs-toggle-label' }, label),
                  h('span', { className: 'qs-toggle-note' }, note),
                ),
                h(Switch, { checked: sections[key] === true, label, busy: busy !== null, onChange: (next) => toggleSection(key, next) }),
              ),
            ),
          ),
        ),

        // ── 6. 自动同步 ────────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h('h3', { className: 'qs-card-title' }, '自动同步'),
            h('span', { className: 'qs-hint' }, '配好之后日常不用再点按钮。'),
          ),
          h(
            'div',
            { className: 'qs-toggle' },
            h(
              'div',
              { className: 'qs-toggle-text' },
              h('span', { className: 'qs-toggle-label' }, '启动时自动拉取'),
              h('span', { className: 'qs-toggle-note' }, '换设备后打开即用；覆盖前会自动备份。'),
            ),
            h(Switch, {
              checked: preferences.autoPullOnStart === true,
              label: '启动时自动拉取',
              busy: busy !== null,
              onChange: (next) => void savePreferences({ autoPullOnStart: next }, `启动时自动拉取已${next ? '开启' : '关闭'}`),
            }),
          ),
          h(
            'div',
            { className: 'qs-toggle' },
            h(
              'div',
              { className: 'qs-toggle-text' },
              h('span', { className: 'qs-toggle-label' }, '回合结束自动推送'),
              h('span', { className: 'qs-toggle-note' }, '每次对话结束悄悄上传一次；有会话在跑时跳过。'),
            ),
            h(Switch, {
              checked: preferences.autoPushOnIdle === true,
              label: '回合结束自动推送',
              busy: busy !== null,
              onChange: (next) => void savePreferences({ autoPushOnIdle: next }, `回合结束自动推送已${next ? '开启' : '关闭'}`),
            }),
          ),
          h('div', { className: 'qs-divider' }),
          h(
            'div',
            { className: 'qs-toggle' },
            h(
              'div',
              { className: 'qs-toggle-text' },
              h('span', { className: 'qs-toggle-label' }, '定时同步'),
              h(
                'span',
                { className: 'qs-toggle-note' },
                schedule.enabled === true ? `${describeSchedule(schedule)}；有会话运行时自动跳过` : '按固定间隔或每天固定时刻在后台同步',
              ),
            ),
            h(Switch, {
              checked: schedule.enabled === true,
              label: '定时同步',
              busy: busy !== null,
              onChange: (next) => void savePreferences({ schedule: { enabled: next } }, `定时同步已${next ? '开启' : '关闭'}`),
            }),
          ),
          schedule.enabled !== true
            ? null
            : h(
                'div',
                { className: 'qs-row' },
                h(
                  'select',
                  {
                    className: 'qs-select',
                    style: { flex: '0 0 150px' },
                    value: schedule.kind === 'daily' ? 'daily' : 'interval',
                    'aria-label': '排程方式',
                    onChange: (event) => void savePreferences({ schedule: { kind: event.target.value } }, null),
                  },
                  h('option', { value: 'daily' }, '每天固定时刻'),
                  h('option', { value: 'interval' }, '按间隔'),
                ),
                schedule.kind === 'daily'
                  ? h('input', {
                      className: 'qs-input',
                      style: { flex: '0 0 120px' },
                      type: 'time',
                      value: schedule.dailyTime ?? '02:00',
                      'aria-label': '每天执行时刻',
                      onChange: (event) => {
                        const value = event.target.value
                        if (/^\d{2}:\d{2}$/.test(value)) void savePreferences({ schedule: { dailyTime: value } }, null)
                      },
                    })
                  : h(
                      [
                        h('input', {
                          key: 'minutes',
                          className: 'qs-input',
                          style: { flex: '0 0 90px' },
                          type: 'number',
                          min: 1,
                          max: 1440,
                          value: schedule.intervalMinutes ?? 30,
                          'aria-label': '同步间隔（分钟）',
                          onChange: (event) =>
                            void savePreferences({ schedule: { intervalMinutes: Math.max(1, Math.min(1440, Number(event.target.value) || 1)) } }, null),
                        }),
                        h('span', { key: 'unit', className: 'qs-hint', style: { alignSelf: 'center' } }, '分钟一次'),
                      ],
                    ),
                h(
                  'select',
                  {
                    className: 'qs-select',
                    style: { flex: '0 0 120px' },
                    value: schedule.mode ?? 'push',
                    'aria-label': '定时同步动作',
                    onChange: (event) => void savePreferences({ schedule: { mode: event.target.value } }, null),
                  },
                  h('option', { value: 'push' }, '只推送'),
                  h('option', { value: 'pull' }, '只拉取'),
                ),
              ),
          h(
            'div',
            { className: 'qs-row', style: { alignItems: 'center' } },
            h(
              Field,
              { label: '拉取覆盖前的本地备份保留份数', grow: '0 0 220px' },
              h('input', {
                className: 'qs-input',
                type: 'number',
                min: 1,
                max: 100,
                value: preferences.keepBackups ?? 10,
                'aria-label': '备份保留份数',
                onChange: (event) => void savePreferences({ keepBackups: Number(event.target.value) || 10 }, null),
              }),
            ),
          ),
        ),

        // ── 7. 产出文件目录 ────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h('h3', { className: 'qs-card-title' }, '产出文件目录'),
            h(
              'div',
              { className: 'qs-row', style: { alignItems: 'center' } },
              h('span', { className: 'qs-hint' }, `已选 ${roots.length} 个目录`),
              h(Switch, {
                checked: sections.files === true,
                label: '产出文件',
                busy: busy !== null,
                onChange: (next) => toggleSection('files', next),
              }),
            ),
          ),
          h(
            'span',
            { className: 'qs-hint' },
            '这些目录按「设备 / 目录」分开归档到云端，不会覆盖别的机器；node_modules、.git、dist 等自动跳过。拉取时不会写回工作区，需要时在「云端内容」里单独下载。',
          ),
          roots.length === 0
            ? h('div', { className: 'qs-empty' }, '还没有选择目录。')
            : h(
                'div',
                { className: 'qs-list' },
                ...roots.map((root, index) =>
                  h(Item, {
                    key: `${root.path}-${index}`,
                    title: root.path,
                    mono: true,
                    note: root.label === '' ? '未命名' : root.label,
                    side: h(
                      'button',
                      { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null, onClick: () => void removeRoot(index) },
                      '移除',
                    ),
                  }),
                ),
              ),
          h(
            'div',
            { className: 'qs-row', style: { alignItems: 'flex-end' } },
            h(
              Field,
              { label: '添加目录（绝对路径）', grow: '2 1 320px' },
              h('input', {
                className: 'qs-input',
                value: drafts.rootPath,
                spellCheck: false,
                placeholder: '例如 F:\\项目\\报告',
                'aria-label': '产出文件目录',
                onChange: (event) => patch({ rootPath: event.target.value }),
              }),
            ),
            h(
              'button',
              { type: 'button', className: 'qs-btn', disabled: busy !== null || drafts.rootPath.trim() === '', onClick: () => void addRoot() },
              '添加目录',
            ),
          ),
        ),

        // ── 8. 路径映射 ────────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h('h3', { className: 'qs-card-title' }, '路径映射'),
            h(
              'button',
              {
                type: 'button',
                className: 'qs-btn qs-btn-sm',
                disabled: busy !== null || ready === false,
                onClick: () => void loadSuggestions(),
              },
              busy === 'plan' ? '检查中…' : mapSuggest === null ? '检查云端工作区' : '重新检查',
            ),
          ),
          busy === null || busy === 'save'
            ? null
            : h('span', { className: 'qs-busy' }, `后台正在执行：${busyText}；完成后按钮会自动恢复。`),
          h(
            'span',
            { className: 'qs-hint' },
            '两台机器把同一个项目放在不同盘符时，在这里把「原机器路径」对到「本机路径」：拉取时按右边落盘，上传时再换回左边，云端只保留一套目录。会话、工作区、Skills 与产出文件都按这张表换算；不配置时一律按原路径。',
          ),
          pathMap.length === 0
            ? h('div', { className: 'qs-empty' }, '还没有映射。')
            : h(
                'div',
                { className: 'qs-list' },
                ...pathMap.map((entry, index) =>
                  h(Item, {
                    key: `${entry.from}-${index}`,
                    title: `${entry.from}  →  ${entry.to}`,
                    mono: true,
                    note: '拉取落到右边；上传换回左边',
                    side: h(
                      'button',
                      { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null, onClick: () => void removeMapping(index) },
                      '移除',
                    ),
                  }),
                ),
              ),
          mapSuggest === null
            ? null
            : mapSuggest.suggestions.length === 0
              ? h(
                  'div',
                  { className: 'qs-notice' },
                  `云端工作区：${mapSuggest.remote.join('、') || '（空）'}；本机工作区：${mapSuggest.local.join('、') || '（空）'}。没有可自动匹配的一对，请手工填写。`,
                )
              : h(
                  'div',
                  { className: 'qs-list' },
                  ...mapSuggest.suggestions.map((entry, index) =>
                    h(Item, {
                      key: `sug-${index}`,
                      title: `${entry.from}  →  ${entry.to}`,
                      mono: true,
                      note: entry.reason,
                      side: h(
                        'button',
                        { type: 'button', className: 'qs-btn qs-btn-sm qs-btn-primary', disabled: busy !== null, onClick: () => void addMapping(entry) },
                        '应用',
                      ),
                    }),
                  ),
                ),
          mapSuggest === null || mapSuggest.suggestions.length < 2
            ? null
            : h(
                'div',
                { className: 'qs-row' },
                h(
                  'button',
                  { type: 'button', className: 'qs-btn', disabled: busy !== null, onClick: () => void applyAllSuggestions() },
                  `全部应用（${mapSuggest.suggestions.length} 条）`,
                ),
              ),
          h(
            'div',
            { className: 'qs-row', style: { alignItems: 'flex-end' } },
            h(
              Field,
              { label: '云端 / 原机器路径', grow: '1 1 240px' },
              h('input', {
                className: 'qs-input',
                value: mapDraft.from,
                spellCheck: false,
                placeholder: 'F:\\AI化\\deepseekharness',
                'aria-label': '云端路径',
                onChange: (event) => setMapDraft((current) => ({ ...current, from: event.target.value })),
              }),
            ),
            h(
              Field,
              { label: '本机路径', grow: '1 1 240px' },
              h('input', {
                className: 'qs-input',
                value: mapDraft.to,
                spellCheck: false,
                placeholder: 'D:\\work\\deepseekharness',
                'aria-label': '本机路径',
                onChange: (event) => setMapDraft((current) => ({ ...current, to: event.target.value })),
              }),
            ),
            h(
              'button',
              { type: 'button', className: 'qs-btn', disabled: busy !== null, onClick: () => addMapping() },
              busy === 'save' ? '保存中…' : '添加映射',
            ),
          ),
        ),

        // ── 9. 云端与备份 ──────────────────────────────────────────────────────
        h(
          'section',
          { className: 'qs-card' },
          h(
            'div',
            { className: 'qs-card-head' },
            h(
              'div',
              { className: 'qs-tabs', role: 'tablist', 'aria-label': '云端与备份' },
              h(
                'button',
                { type: 'button', className: 'qs-tab', role: 'tab', 'aria-selected': tab === 'cloud' ? 'true' : 'false', onClick: () => switchTab('cloud') },
                '云端内容',
              ),
              h(
                'button',
                { type: 'button', className: 'qs-tab', role: 'tab', 'aria-selected': tab === 'backups' ? 'true' : 'false', onClick: () => switchTab('backups') },
                '本机备份',
              ),
            ),
            h(
              'div',
              { className: 'qs-row', style: { alignItems: 'center' } },
              tab === 'cloud'
                ? h(
                    'button',
                    { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null || ready === false, onClick: () => void loadCloud() },
                    cloud === null ? '列出' : '刷新',
                  )
                : h(
                    'div',
                    { className: 'qs-row', style: { alignItems: 'center' } },
                    h(
                      'button',
                      { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null, onClick: () => void loadBackups() },
                      backups === null ? '查看' : '刷新',
                    ),
                    h(ConfirmButton, {
                      label: '清理旧备份',
                      confirmLabel: `再点一次：只保留 ${preferences.keepBackups ?? 10} 份`,
                      busy: busy !== null || backups === null,
                      onConfirm: () =>
                        void run('prune', () => call('/prune-backups', {}), (value) => `已清理 ${value.removed} 份旧备份`).then(() => loadBackups()),
                    }),
                  ),
            ),
          ),

          tab === 'cloud'
            ? h(
                'div',
                null,
                h('span', { className: 'qs-hint qs-mono' }, ready ? `${remote.endpoint ?? ''} / ${remote.bucket ?? ''} / ${remote.prefix ?? ''}` : '未连接'),
                cloud === null || fileGroups.length === 0
                  ? null
                  : h(
                      'div',
                      { className: 'qs-list' },
                      ...fileGroups.map((group) => {
                        const localRoot = (local.fileRoots ?? []).find((root) => root.label === group.label)
                        return h(Item, {
                          key: `g-${group.device}-${group.label}`,
                          title: `产出文件：${group.name}（来自 ${group.device}）`,
                          note:
                            `${group.files} 个文件 · ${formatBytes(group.bytes)}` +
                            (localRoot === undefined ? ' · 本机未配置这个目录：先加目录，或加一条路径映射' : ` → ${localRoot.path}`),
                          side: h(
                            'button',
                            { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null, onClick: () => void restoreFolder(group) },
                            localRoot === undefined ? '恢复到映射目录' : '恢复到本机目录',
                          ),
                        })
                      }),
                    ),
                cloud === null
                  ? h('div', { className: 'qs-empty' }, ready ? '点「列出」查看云端已备份的内容。' : '先完成上面的空间与密钥配置。')
                  : h(
                      'div',
                      { className: 'qs-list qs-scroll-tall' },
                      ...(cloud.rows.length === 0
                        ? [h('div', { key: 'empty', className: 'qs-empty' }, '云端前缀下还没有对象。')]
                        : cloud.rows.slice(0, cloudLimit).map((row) =>
                            h(Item, {
                              key: row.key,
                              title: row.path,
                              mono: true,
                              note: `${formatBytes(row.size)} · ${formatTime(row.at)}`,
                              side:
                                row.path === 'vault.json'
                                  ? null
                                  : h(
                                      'div',
                                      { className: 'qs-item-side' },
                                      row.path.startsWith('files/')
                                        ? h(
                                            'button',
                                            { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null || roots.length === 0, onClick: () => void download(row, 'root') },
                                            '下载到对应目录',
                                          )
                                        : null,
                                      h(
                                        'button',
                                        { type: 'button', className: 'qs-btn qs-btn-sm', disabled: busy !== null, onClick: () => void download(row) },
                                        '下载',
                                      ),
                                    ),
                            }),
                          )),
                    ),
                cloud === null || cloud.rows.length <= cloudLimit
                  ? null
                  : h(
                      'div',
                      { className: 'qs-row' },
                      h('span', { className: 'qs-hint' }, `已显示前 ${cloudLimit} 个，共 ${cloud.rows.length} 个对象${cloud.truncated ? '（云端更多）' : ''}`),
                      h(
                        'button',
                        { type: 'button', className: 'qs-btn qs-btn-sm', onClick: () => setCloudLimit((current) => current + 300) },
                        '显示更多',
                      ),
                    ),
                cloud === null || cloud.rows.length <= cloudLimit
                  ? cloud === null
                    ? null
                    : h('span', { className: 'qs-hint' }, `共 ${cloud.rows.length} 个对象`)
                  : null,
              )
            : h(
                'div',
                null,
                h('span', { className: 'qs-hint qs-mono' }, status.paths?.backups ?? ''),
                backups === null
                  ? h('div', { className: 'qs-empty' }, '点「查看」列出本机备份。')
                  : h(
                      'div',
                      { className: 'qs-list qs-scroll' },
                      ...(backups.length === 0
                        ? [h('div', { key: 'empty', className: 'qs-empty' }, '还没有备份。拉取覆盖文件前会自动备份到这里。')]
                        : backups.map((backup) =>
                            h(Item, {
                              key: backup.name,
                              title: backup.source ?? backup.name,
                              mono: true,
                              note: `${formatBytes(backup.size)} · ${formatTime(backup.time)}`,
                              side: h(ConfirmButton, {
                                label: '还原到本机',
                                confirmLabel: '再点一次：覆盖现在的文件',
                                busy: busy !== null,
                                onConfirm: () => void restore(backup.name),
                              }),
                            }),
                          )),
                    ),
              ),
        ),
      )
    }

    /** Display label for a vault section id. */
    function sectionLabel(section) {
      const found = ALL_SECTIONS.get(section)
      if (found !== undefined) return found[1]
      const map = {
        storages: '工作区',
        profile: '插件清单',
        customization: '自定义提示词',
        credentials: 'API 凭据',
        sessions: '会话',
        skills: 'Skills',
        files: '产出文件',
        presets: 'Agent 预设',
        attachments: '附件',
        vault: '清单',
      }
      return map[section] ?? section
    }

    /** Nav glyph: a cloud with an upward arrow, matching the plugin icon. */
    function NavIcon() {
      return h(
        'svg',
        { viewBox: '0 0 20 20', width: 16, height: 16, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M6.4 14.6h7.4a2.9 2.9 0 0 0 .4-5.8 4.3 4.3 0 0 0-8.3-.5 3.2 3.2 0 0 0 .5 6.3Z',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M10 12.4V7.8M8 9.8 10 7.8l2 2',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    const name = 'dsh-qiniu-sync-client'
    const inject = ['slots']

    function apply(ctx) {
      if (typeof document !== 'undefined') {
        ctx.effect(() => {
          const cssId = 'dsh-qiniu-sync/client.css'
          const selector = `style[data-plugin-css="${cssId}"]`
          const existing = document.querySelector(selector)
          if (existing !== null) {
            existing.textContent = CSS
          } else {
            const tag = document.createElement('style')
            tag.dataset.plugin = 'dsh-qiniu-sync'
            tag.dataset.pluginCss = cssId
            tag.textContent = CSS
            document.head.appendChild(tag)
          }
          return () => {
            const owned = document.querySelector(selector)
            if (owned !== null) owned.remove()
          }
        }, 'dsh-qiniu-sync: stylesheet')
      }

      // The page and its glyph share one callback: the section declaration is what
      // makes the glyph addressable, and registering both here means neither can
      // outlive the other.
      ctx.slots.inject('settings.section', () => {
        const disposers = [
          ctx.slots.register(
            { name: 'settings.section', id: 'dsh-qiniu-sync', order: 38, label: () => '七牛云同步' },
            SyncPage,
          ),
        ]
        try {
          const iconInject = ctx.slots.inject('settings.section.icon', () => {
            const dispose = ctx.slots.register({ name: 'settings.section.icon', id: 'dsh-qiniu-sync' }, NavIcon)
            disposers.push(dispose)
            return dispose
          })
          if (typeof iconInject === 'function') disposers.push(iconInject)
        } catch (failure) {
          console.error('[dsh-qiniu-sync] settings nav icon failed to register (page unaffected):', failure)
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              // Already disposed by the slot service.
            }
          }
        }
      })
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = name
    return module.exports
  },
})
