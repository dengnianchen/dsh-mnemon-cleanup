/**
 * dsh-mnemon-cleanup — Client half.
 *
 * Settings → Mnemon 清理: show the next/last run, edit the daily time and
 * retention, preview what would be removed, and trigger a manual cleanup.
 * All data comes from the Host's same-origin routes.
 */
window.__ModuleLoader__.load({
  id: '@dyapple/dsh-mnemon-cleanup',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'mnemon-cleanup'
    const PACKAGE_NAME = '@dyapple/dsh-mnemon-cleanup'
    const STATE_ROUTE = '/api/dsh-mnemon-cleanup/state'
    const CONFIG_ROUTE = '/api/dsh-mnemon-cleanup/config'
    const RUN_ROUTE = '/api/dsh-mnemon-cleanup/run'
    const POLL_MS = 30_000
    const MNEMON_SESSION_ID_RE = /^mnemon-(?:task|run|review-owner|review)-v\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

    /**
     * DSH keeps a durable subagent/catalog fact in the parent Session. Deleting
     * a child does not remove that fact, so the parent's cached catalog can
     * still list a child whose session directory is gone (clicking it shows
     * "subagent is unavailable"). Hide only missing Mnemon child ids here; all
     * existing children, external subagents and non-Mnemon entries stay.
     */
    function filterMissingMnemonChildren(snapshot) {
      if (snapshot === null || typeof snapshot !== 'object') return snapshot
      const byId = snapshot.byId
      const projections = snapshot.projectionsBySession
      if (byId === null || typeof byId !== 'object' || projections === null || typeof projections !== 'object') return snapshot
      let nextProjections = null
      for (const [parentId, projection] of Object.entries(projections)) {
        const catalog = projection?.values?.subagentCatalog
        if (!Array.isArray(catalog)) continue
        const kept = catalog.filter((entry) => {
          const id = entry?.id
          if (typeof id !== 'string' || !MNEMON_SESSION_ID_RE.test(id)) return true
          // The client synthesizes a byId row for every catalog child with
          // updatedAt: 0 when the server has no Session summary for it. That
          // is exactly the ghost case; real sessions always carry createdAt
          // as a positive updatedAt.
          const summary = byId[id]
          return summary !== undefined && summary !== null && Number(summary.updatedAt) > 0
        })
        if (kept.length === catalog.length) continue
        if (nextProjections === null) nextProjections = { ...projections }
        nextProjections[parentId] = {
          ...projection,
          values: { ...projection.values, subagentCatalog: kept },
        }
      }
      return nextProjections === null ? snapshot : { ...snapshot, projectionsBySession: nextProjections }
    }

    const CSS = `
.mnc-page{box-sizing:border-box;width:100%;height:100%;overflow:auto;padding:28px 32px 48px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}
.mnc-inner{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:18px}
.mnc-head{display:flex;align-items:flex-start;gap:12px}
.mnc-head-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:5px}
.mnc-title{font-size:18px;font-weight:660;letter-spacing:-.01em}
.mnc-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.mnc-refresh{display:inline-flex;align-items:center;justify-content:center;gap:6px;box-sizing:border-box;height:30px;padding:0 11px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;flex:none}
.mnc-refresh:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.mnc-refresh:disabled{opacity:.55;cursor:default}
.mnc-banner{padding:9px 12px;border:.5px solid var(--dsw-alias-state-error-primary);border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.mnc-banner[data-tone="ok"]{border-color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent);color:var(--dsw-alias-state-success-primary)}
.mnc-banner[data-tone="warn"]{border-color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent);color:var(--dsw-alias-state-warn-primary)}
.mnc-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.mnc-stat{padding:13px 15px;border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);min-width:0}
.mnc-stat-label{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-secondary);margin-bottom:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mnc-stat-value{font-size:16px;line-height:24px;font-weight:640;letter-spacing:-.01em;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.mnc-stat-sub{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);margin-top:3px;overflow-wrap:anywhere}
.mnc-card{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;padding:16px 18px;border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.mnc-card-title{font-size:14px;font-weight:640}
.mnc-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 18px}
.mnc-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.mnc-label{font-size:12px;font-weight:560}
.mnc-help{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary)}
.mnc-input{box-sizing:border-box;height:32px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;min-width:0}
.mnc-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.mnc-check{display:flex;align-items:center;gap:8px;font-size:13px;line-height:20px;min-height:32px}
.mnc-check input{width:15px;height:15px;accent-color:var(--dsw-alias-brand-primary)}
.mnc-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.mnc-btn{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:32px;padding:0 13px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer}
.mnc-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.mnc-btn:disabled{opacity:.55;cursor:default}
.mnc-btn[data-tone="primary"]{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.mnc-btn[data-tone="danger"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.mnc-list{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}
.mnc-item{display:flex;align-items:baseline;gap:8px;padding:7px 9px;border:.5px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);font-size:12px;line-height:18px;min-width:0}
.mnc-item-id{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
.mnc-item-meta{flex:none;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.mnc-empty{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.mnc-muted{color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:17px}
@media (max-width:720px){.mnc-page{padding:20px 16px 40px}.mnc-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.mnc-form{grid-template-columns:minmax(0,1fr)}}
`

    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return value
      return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    }

    const REASON = {
      'not-old-enough': '未满保留期',
      pinned: '已置顶',
      live: '正在运行',
      'active-writer': '仍在写入',
      'recent-activity': '最近有活动',
      'no-artifact': '无持久化文件',
      'unknown-created-at': '缺少创建时间',
      'child-not-deleted': '子会话未删除',
    }

    function reasonLabel(reason) {
      return REASON[reason] ?? reason ?? '未知原因'
    }

    function resultLine(result) {
      if (result === null || result === undefined) return '尚未执行'
      if (typeof result.error === 'string') return `失败：${result.error}`
      const summary = result.summary ?? result
      const parts = []
      if (Number.isFinite(summary.deleted)) parts.push(`删除 ${summary.deleted} 个会话`)
      if (Number.isFinite(summary.staleArchiveRemoved)) parts.push(`清理 ${summary.staleArchiveRemoved} 条归档记录`)
      if (Number.isFinite(summary.skipped) && summary.skipped > 0) parts.push(`跳过 ${summary.skipped} 个`)
      if (Number.isFinite(summary.failed) && summary.failed > 0) parts.push(`失败 ${summary.failed} 个`)
      return parts.length > 0 ? parts.join('，') : '没有需要清理的会话'
    }

    function errorOf(caught) {
      return caught instanceof Error ? caught.message : String(caught)
    }

    async function readJson(response) {
      const text = await response.text()
      const body = text === '' ? undefined : JSON.parse(text)
      if (!response.ok || body === undefined) {
        throw new Error(body !== undefined && typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      }
      return body
    }

    function formOf(config) {
      return {
        enabled: config.enabled !== false,
        time: typeof config.time === 'string' ? config.time : '04:00',
        timezone: typeof config.timezone === 'string' ? config.timezone : '',
        retentionDays: String(config.retentionDays ?? 1),
        minAgeMinutes: String(config.minAgeMinutes ?? 10),
        cleanStaleArchiveEntries: config.cleanStaleArchiveEntries !== false,
        catchUp: config.catchUp !== false,
      }
    }

    function PreviewList({ preview }) {
      if (preview === null || preview === undefined) return null
      const plan = preview.plan ?? preview
      const trees = Array.isArray(plan.trees) ? plan.trees : []
      const skipped = Array.isArray(plan.skipped) ? plan.skipped : []
      const stale = Array.isArray(plan.staleArchiveIds) ? plan.staleArchiveIds : []
      return h('div', { className: 'mnc-card' },
        h('div', { className: 'mnc-card-title' }, '清理预演'),
        h('div', { className: 'mnc-muted' },
          `将删除 ${plan.summary?.sessions ?? 0} 个会话（${plan.summary?.roots ?? 0} 棵会话树，约 ${formatBytes(plan.summary?.bytes ?? 0)}），并移除 ${plan.summary?.staleArchiveIds ?? 0} 条失效归档记录；保留期截止 ${formatTime(plan.cutoff)}。`),
        trees.length === 0 && stale.length === 0
          ? h('div', { className: 'mnc-empty' }, '没有符合条件、可以清理的会话。')
          : h('div', { className: 'mnc-list' },
            trees.slice(0, 25).map((tree) => h('div', { className: 'mnc-item', key: tree.rootId },
              h('span', { className: 'mnc-item-id' }, tree.rootId),
              h('span', { className: 'mnc-item-meta' }, `${tree.count} 个会话 · ${formatBytes(tree.bytes)}`),
            )),
            trees.length > 25 ? h('div', { className: 'mnc-muted' }, `另有 ${trees.length - 25} 棵树未列出`) : null,
            stale.length > 0
              ? h('div', { className: 'mnc-muted' }, `失效归档记录 ${stale.length} 条（例如 ${stale.slice(0, 3).join('、')}）`)
              : null,
          ),
        skipped.length > 0
          ? h('div', null,
            h('div', { className: 'mnc-muted', style: { margin: '4px 0 6px' } }, `跳过的会话树：${skipped.length}`),
            h('div', { className: 'mnc-list' },
              skipped.slice(0, 15).map((item) => h('div', { className: 'mnc-item', key: item.rootId },
                h('span', { className: 'mnc-item-id' }, item.rootId),
                h('span', { className: 'mnc-item-meta' }, reasonLabel(item.reason)),
              )),
              skipped.length > 15 ? h('div', { className: 'mnc-muted' }, `另有 ${skipped.length - 15} 棵树未列出`) : null,
            ),
          )
          : null,
      )
    }

    function SettingsPanel() {
      const [status, setStatus] = React.useState(null)
      const [form, setForm] = React.useState(formOf({}))
      const [loading, setLoading] = React.useState(true)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [preview, setPreview] = React.useState(null)
      const [runResult, setRunResult] = React.useState(null)
      const hydrated = React.useRef(false)
      const alive = React.useRef(true)

      const applyStatus = (body) => {
        if (!alive.current) return
        setStatus(body)
        if (!hydrated.current && body?.config !== undefined) {
          hydrated.current = true
          setForm(formOf(body.config))
        }
      }

      const loadStatus = async () => {
        try {
          const body = await readJson(await fetch(STATE_ROUTE, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
          }))
          applyStatus(body)
          if (alive.current) setError(null)
        } catch (caught) {
          if (alive.current) setError(errorOf(caught))
        } finally {
          if (alive.current) setLoading(false)
        }
      }

      React.useEffect(() => {
        alive.current = true
        void loadStatus()
        const timer = setInterval(() => { void loadStatus() }, POLL_MS)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [])

      const setField = (key, value) => setForm((previous) => ({ ...previous, [key]: value }))

      const save = async () => {
        if (busy) return
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const payload = {
            enabled: form.enabled,
            time: form.time,
            timezone: form.timezone,
            retentionDays: Number(form.retentionDays),
            minAgeMinutes: Number(form.minAgeMinutes),
            cleanStaleArchiveEntries: form.cleanStaleArchiveEntries,
            catchUp: form.catchUp,
          }
          const body = await readJson(await fetch(CONFIG_ROUTE, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(payload),
          }))
          applyStatus(body)
          setForm(formOf(body.config))
          setNotice('已保存')
        } catch (caught) {
          setError(errorOf(caught))
        } finally {
          setBusy(false)
        }
      }

      const run = async (dryRun) => {
        if (busy) return
        if (!dryRun) {
          const ok = typeof window.confirm === 'function'
            ? window.confirm('立即清理会永久删除符合条件的 Mnemon 会话和子智能体，确定继续？')
            : true
          if (!ok) return
        }
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const body = await readJson(await fetch(RUN_ROUTE, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ dryRun }),
          }))
          if (dryRun) {
            setPreview(body)
            const sessionCount = body.plan?.summary?.sessions ?? 0
            const staleCount = body.plan?.summary?.staleArchiveIds ?? 0
            const parts = []
            if (sessionCount > 0) parts.push(`将删除 ${sessionCount} 个会话`)
            if (staleCount > 0) parts.push(`将移除 ${staleCount} 条失效归档记录`)
            setNotice(parts.length > 0 ? `预演完成：${parts.join('，')}` : '预演完成：没有需要清理的内容')
          } else {
            setPreview(null)
            setRunResult(body.result ?? null)
            setNotice(`清理完成：${resultLine(body.result)}`)
            await loadStatus()
          }
        } catch (caught) {
          setError(errorOf(caught))
        } finally {
          setBusy(false)
        }
      }

      const config = status?.config
      const last = status?.lastResult

      return h('div', { className: 'mnc-page' },
        h('style', null, CSS),
        h('div', { className: 'mnc-inner' },
          h('div', { className: 'mnc-head' },
            h('div', { className: 'mnc-head-main' },
              h('div', { className: 'mnc-title' }, 'Mnemon 清理'),
              h('div', { className: 'mnc-sub' },
                '每天在固定时间清理超过保留期的 Mnemon 后台会话及其子智能体，并同步清掉会话文件、投影缓存和失效的归档记录。',
                status?.version ? ` · v${status.version}` : '',
              ),
            ),
            h('button', {
              className: 'mnc-refresh',
              type: 'button',
              disabled: busy || loading,
              onClick: () => { void loadStatus() },
            }, loading ? '读取中…' : '刷新'),
          ),
          error !== null ? h('div', { className: 'mnc-banner' }, error) : null,
          notice !== null ? h('div', { className: 'mnc-banner', 'data-tone': 'ok' }, notice) : null,
          h('div', { className: 'mnc-stats' },
            h('div', { className: 'mnc-stat' },
              h('div', { className: 'mnc-stat-label' }, '下次执行'),
              h('div', { className: 'mnc-stat-value' }, status === null ? '—' : (status.config?.enabled === false ? '已停用' : formatTime(status.nextRunAt))),
              h('div', { className: 'mnc-stat-sub' }, config?.timezone ? `时区 ${config.timezone}` : '使用本机时区'),
            ),
            h('div', { className: 'mnc-stat' },
              h('div', { className: 'mnc-stat-label' }, '上次执行'),
              h('div', { className: 'mnc-stat-value' }, formatTime(status?.lastRunAt)),
              h('div', { className: 'mnc-stat-sub' }, status?.lastRunReason === 'scheduled' ? '定时执行' : status?.lastRunReason === 'manual' ? '手动执行' : '—'),
            ),
            h('div', { className: 'mnc-stat' },
              h('div', { className: 'mnc-stat-label' }, '上次结果'),
              h('div', { className: 'mnc-stat-value', style: { fontSize: '14px', lineHeight: '25px' } }, resultLine(last)),
              h('div', { className: 'mnc-stat-sub' }, status?.lastError ? `错误：${status.lastError}` : (status?.running ? '正在执行…' : '—')),
            ),
            h('div', { className: 'mnc-stat' },
              h('div', { className: 'mnc-stat-label' }, '保留期'),
              h('div', { className: 'mnc-stat-value' }, `${config?.retentionDays ?? 1} 天`),
              h('div', { className: 'mnc-stat-sub' }, `活动保护 ${config?.minAgeMinutes ?? 10} 分钟`),
            ),
          ),
          h('div', { className: 'mnc-card' },
            h('div', { className: 'mnc-card-title' }, '计划'),
            h('div', { className: 'mnc-form' },
              h('label', { className: 'mnc-field' },
                h('span', { className: 'mnc-label' }, '执行时刻'),
                h('input', {
                  className: 'mnc-input',
                  type: 'time',
                  value: form.time,
                  onChange: (event) => setField('time', event.target.value),
                }),
                h('span', { className: 'mnc-help' }, '每天按这个本地时间执行一次，格式 HH:MM。'),
              ),
              h('label', { className: 'mnc-field' },
                h('span', { className: 'mnc-label' }, '时区（可选）'),
                h('input', {
                  className: 'mnc-input',
                  type: 'text',
                  value: form.timezone,
                  placeholder: '留空 = 跟随宿主本机时区',
                  onChange: (event) => setField('timezone', event.target.value),
                }),
                h('span', { className: 'mnc-help' }, 'IANA 时区名，例如 Asia/Shanghai。'),
              ),
              h('label', { className: 'mnc-field' },
                h('span', { className: 'mnc-label' }, '保留天数'),
                h('input', {
                  className: 'mnc-input',
                  type: 'number',
                  min: 1,
                  max: 365,
                  step: 1,
                  value: form.retentionDays,
                  onChange: (event) => setField('retentionDays', event.target.value),
                }),
                h('span', { className: 'mnc-help' }, '会话创建时间早于这个天数才会被清理，最小 1 天。'),
              ),
              h('label', { className: 'mnc-field' },
                h('span', { className: 'mnc-label' }, '活动保护（分钟）'),
                h('input', {
                  className: 'mnc-input',
                  type: 'number',
                  min: 0,
                  max: 1440,
                  step: 1,
                  value: form.minAgeMinutes,
                  onChange: (event) => setField('minAgeMinutes', event.target.value),
                }),
                h('span', { className: 'mnc-help' }, '最近这段时间内被写过的会话先跳过，避免碰到正在收尾的任务。'),
              ),
              h('label', { className: 'mnc-check' },
                h('input', {
                  type: 'checkbox',
                  checked: form.enabled,
                  onChange: (event) => setField('enabled', event.target.checked),
                }),
                h('span', null, '启用每日定时清理'),
              ),
              h('label', { className: 'mnc-check' },
                h('input', {
                  type: 'checkbox',
                  checked: form.cleanStaleArchiveEntries,
                  onChange: (event) => setField('cleanStaleArchiveEntries', event.target.checked),
                }),
                h('span', null, '同时清理已不存在的 Mnemon 归档记录'),
              ),
              h('label', { className: 'mnc-check' },
                h('input', {
                  type: 'checkbox',
                  checked: form.catchUp,
                  onChange: (event) => setField('catchUp', event.target.checked),
                }),
                h('span', null, '宿主启动时补跑错过的那次清理'),
              ),
            ),
            h('div', { className: 'mnc-actions' },
              h('button', { className: 'mnc-btn', 'data-tone': 'primary', type: 'button', disabled: busy, onClick: () => { void save() } }, busy ? '处理中…' : '保存'),
              h('button', { className: 'mnc-btn', type: 'button', disabled: busy || config?.enabled === false, onClick: () => { void run(true) } }, '预演'),
              h('button', { className: 'mnc-btn', 'data-tone': 'danger', type: 'button', disabled: busy, onClick: () => { void run(false) } }, '立即清理'),
            ),
            h('div', { className: 'mnc-muted' }, '预演只列出候选，不删除任何东西；立即清理只处理当前符合条件的 Mnemon 会话及其子智能体。'),
          ),
          h(PreviewList, { preview }),
          runResult !== null
            ? h('div', { className: 'mnc-card' },
              h('div', { className: 'mnc-card-title' }, '本次清理结果'),
              h('div', { className: 'mnc-empty' }, resultLine(runResult)),
              Array.isArray(runResult.failed) && runResult.failed.length > 0
                ? h('div', { className: 'mnc-list' },
                  runResult.failed.slice(0, 10).map((item) => h('div', { className: 'mnc-item', key: `${item.kind}-${item.id}` },
                    h('span', { className: 'mnc-item-id' }, item.id),
                    h('span', { className: 'mnc-item-meta' }, item.error ?? '失败'),
                  )),
                )
                : null,
            )
            : null,
          h('div', { className: 'mnc-muted' },
            '配置保存在宿主存储的插件目录中；修改后立即重新计算下一次执行时间。清理只针对 Mnemon 内部会话，不动普通对话、置顶会话或用户自己的分叉。',
          ),
        ),
      )
    }

    function SettingsIcon() {
      return h('svg', {
        width: 18,
        height: 18,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M4 12h10' }),
        h('path', { d: 'M4 17h6' }),
        h('path', { d: 'M17.5 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z' }),
        h('path', { d: 'M17.5 6v3.5M17.5 14.5V18' }),
      )
    }

    /** Render the cleanup page only on this bundle's own Plugins detail page. */
    function PluginSettingsEntry(props) {
      const subject = props?.subject
      if (subject === null || typeof subject !== 'object' || subject.kind !== 'bundle' ||
          subject.pkg === null || typeof subject.pkg !== 'object' || subject.pkg.name !== PACKAGE_NAME) {
        return null
      }
      return h(SettingsPanel, props)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.inject(['sessions'], (scope) => {
          scope.effect(() => {
            const store = scope.sessions?.list
            if (!store || typeof store.getSnapshot !== 'function') return
            const original = store.getSnapshot
            let lastSource
            let lastFiltered
            const wrapped = function () {
              const snapshot = original.call(this)
              if (snapshot === lastSource) return lastFiltered
              lastSource = snapshot
              lastFiltered = filterMissingMnemonChildren(snapshot)
              return lastFiltered
            }
            store.getSnapshot = wrapped
            return () => {
              if (store.getSnapshot === wrapped) store.getSnapshot = original
            }
          }, 'mnemon-cleanup: hide missing Mnemon subagents')
        })
        ctx.effect(() => ctx.slots.inject('plugins.bundle.settings', () => ctx.slots.register({
          name: 'plugins.bundle.settings',
          id: PANEL_ID,
          order: 95,
        }, PluginSettingsEntry)), 'mnemon-cleanup: plugin settings page')
      },
    }
  },
})
