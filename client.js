/**
 * Browser half of dsh-multi-repo-git-bar.
 *
 * One read-only "Git 仓库" section in the Session panel (the right-side 环境
 * panel): each repository under the current workspace with its checked-out
 * branch and uncommitted line totals.
 */
window.__ModuleLoader__.load({
  id: 'dsh-multi-repo-git-bar',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/api/multi-repo-git-bar'
    const NS = 'multi-repo-git-bar'
    // Long-poll timeouts; quiet rounds back off to five minutes. The server
    // resolves a wait immediately when a watcher event changes its revision.
    const POLL_WAITS = [30000, 60000, 120000, 300000]
    const FORCE_TIMEOUT_MS = 30000
    const WAIT_MARGIN_MS = 15000

    const ZH = {
      title: '工作区 Git 仓库（未提交行数）',
      panelTitle: 'Git 仓库 · 未提交',
      failed: '统计失败', failedHint: '无法读取仓库状态',
      partial: '不完整', partialHint: '部分文件无法读取，行数可能偏少',
      stale: '刷新失败，显示上次结果',
      uncommitted: '未提交',
      rowSummary: '{name}，分支 {branch}，未提交：新增 {additions} 行，删除 {deletions} 行',
      rowSummaryPartial: '{summary}；{hint}',
      rowSummaryFailed: '{name}，统计失败：{hint}',
    }
    const EN = {
      title: 'Workspace Git repositories (uncommitted line changes)',
      panelTitle: 'Git repositories · uncommitted',
      failed: 'Unavailable', failedHint: 'Unable to read repository status',
      partial: 'Partial', partialHint: 'Some files could not be read; totals may be low',
      stale: 'Refresh failed. Showing previous results.',
      uncommitted: 'Uncommitted',
      rowSummary: '{name}, branch {branch}, uncommitted: {additions} added, {deletions} deleted',
      rowSummaryPartial: '{summary}; {hint}',
      rowSummaryFailed: '{name}, unavailable: {hint}',
    }

    function textOf(t, key) {
      try {
        const value = t(key)
        if (typeof value === 'string' && value && value !== key) return value
      } catch {
        // Fall back to Chinese if a locale lookup is unavailable.
      }
      return ZH[key] || key
    }

    function fillTemplate(template, values) {
      return template.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match))
    }

    function BranchIcon({ size = 15 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('circle', { cx: 4, cy: 3, r: 1.6 }),
        h('circle', { cx: 12, cy: 5, r: 1.6 }),
        h('circle', { cx: 4, cy: 13, r: 1.6 }),
        h('path', { d: 'M4 4.6v6.8M12 6.6c0 2.8-8 2.2-8 4.8' }),
      )
    }

    function sameRepos(left, right) {
      if (left === right) return true
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
      return left.every((repo, index) => {
        const other = right[index]
        return (
          repo.name === other.name &&
          repo.branch === other.branch &&
          repo.additions === other.additions &&
          repo.deletions === other.deletions &&
          repo.unavailable === other.unavailable &&
          repo.partial === other.partial
        )
      })
    }

    function repoText(repo, t) {
      if (repo.unavailable) {
        const hint = textOf(t, 'failedHint')
        return {
          titleText: `${repo.name} · ${textOf(t, 'failed')} · ${hint}`,
          ariaLabel: fillTemplate(textOf(t, 'rowSummaryFailed'), { name: repo.name, hint }),
        }
      }
      let ariaLabel = fillTemplate(textOf(t, 'rowSummary'), {
        name: repo.name,
        branch: repo.branch,
        additions: repo.additions,
        deletions: repo.deletions,
      })
      if (repo.partial) {
        ariaLabel = fillTemplate(textOf(t, 'rowSummaryPartial'), {
          summary: ariaLabel,
          hint: textOf(t, 'partialHint'),
        })
      }
      return {
        titleText: `${repo.name} · ${repo.branch} · ${textOf(t, 'uncommitted')} +${repo.additions} −${repo.deletions}${repo.partial ? ` · ${textOf(t, 'partial')}` : ''}`,
        ariaLabel,
      }
    }

    function useGitRepos(sessionId, running) {
      const [snapshot, setSnapshot] = React.useState(null)
      const refresh = React.useRef(null)
      const previous = React.useRef({ sessionId, running })

      React.useEffect(() => {
        if (!sessionId) return
        let stopped = false
        let looping = false
        let controller = null
        let requestTimer = null
        let cancelPause = null
        let revision
        let quiet = 0
        let failures = 0
        let forceNext = true

        function pause(ms) {
          return new Promise(resolve => {
            const timer = setTimeout(() => { cancelPause = null; resolve() }, ms)
            cancelPause = () => { clearTimeout(timer); cancelPause = null; resolve() }
          })
        }

        function applyPayload(payload) {
          setSnapshot(current =>
            current?.sessionId === sessionId && !current.stale && sameRepos(current.repos, payload.repos)
              ? current
              : { sessionId, repos: payload.repos },
          )
        }

        // A turn ending, window focus or becoming visible preempts the current
        // long poll and starts with a forced full snapshot.
        function triggerForce() {
          if (stopped) return
          forceNext = true
          failures = 0
          controller?.abort()
          cancelPause?.()
          if (!looping && document.visibilityState !== 'hidden') void loop()
        }

        async function loop() {
          if (looping || stopped || document.visibilityState === 'hidden') return
          looping = true
          try {
            while (!stopped) {
              if (document.visibilityState === 'hidden') break
              const force = forceNext || revision === undefined
              forceNext = false
              const wait = POLL_WAITS[Math.min(quiet, POLL_WAITS.length - 1)]
              const abort = new AbortController()
              controller = abort
              requestTimer = setTimeout(() => abort.abort(), force ? FORCE_TIMEOUT_MS : wait + WAIT_MARGIN_MS)
              let payload
              try {
                const response = await fetch(ROUTE, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(force
                    ? { sessionId, force: true }
                    : { sessionId, since: revision, wait }),
                  cache: 'no-store',
                  signal: abort.signal,
                })
                if (!response.ok) throw new Error('Git unavailable')
                payload = await response.json()
                if (!payload?.ok || !Array.isArray(payload.repos)) throw new Error('Invalid Git response')
              } catch {
                clearTimeout(requestTimer)
                controller = null
                if (stopped || document.visibilityState === 'hidden') break
                if (forceNext) continue
                failures = Math.min(failures + 1, POLL_WAITS.length)
                setSnapshot(current => ({
                  sessionId,
                  stale: true,
                  repos: current?.sessionId === sessionId ? current.repos : [],
                }))
                await pause(POLL_WAITS[failures - 1])
                continue
              }
              clearTimeout(requestTimer)
              controller = null
              failures = 0
              if (stopped) break
              if (!Number.isFinite(payload.revision)) {
                // Mixed reload: an older Host ignores wait/since and always
                // answers at once. Keep showing its snapshot, then retry on a
                // backoff instead of spinning or declaring the scan failed.
                applyPayload(payload)
                quiet = Math.min(quiet + 1, POLL_WAITS.length - 1)
                await pause(POLL_WAITS[quiet - 1])
                continue
              }
              if (payload.revision === revision) quiet = Math.min(quiet + 1, POLL_WAITS.length - 1)
              else {
                revision = payload.revision
                quiet = 0
              }
              applyPayload(payload)
            }
          } finally {
            looping = false
            if (!stopped && forceNext && document.visibilityState !== 'hidden') void loop()
          }
        }

        refresh.current = triggerForce
        const onFocus = () => { triggerForce() }
        const onVisibility = () => {
          if (document.visibilityState === 'visible') {
            triggerForce()
          } else {
            forceNext = true
            controller?.abort()
            cancelPause?.()
          }
        }
        window.addEventListener('focus', onFocus)
        document.addEventListener('visibilitychange', onVisibility)
        void loop()
        return () => {
          stopped = true
          refresh.current = null
          clearTimeout(requestTimer)
          controller?.abort()
          cancelPause?.()
          window.removeEventListener('focus', onFocus)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [sessionId])

      React.useEffect(() => {
        const last = previous.current
        previous.current = { sessionId, running }
        if (last.sessionId === sessionId && last.running && !running) refresh.current?.()
      }, [sessionId, running])

      return snapshot?.sessionId === sessionId ? snapshot : null
    }

    const branchPillStyle = {
      display: 'inline-block',
      flex: '0 0 auto',
      minWidth: 0,
      padding: '0 5px',
      borderRadius: 5,
      lineHeight: '17px',
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
      background: 'var(--dsw-alias-bg-layer-2)',
      maxWidth: '100%',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    const repoNameStyle = {
      flex: '1 1 auto',
      minWidth: 0,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    function GitPanel({ sessionId, t, useSessionStatus }) {
      const running = useSessionStatus(statuses => statuses.get(sessionId)?.running === true)
      const snapshot = useGitRepos(sessionId, running)
      if (!snapshot || (!snapshot.stale && !snapshot.repos.length)) return null
      return h(
        React.Fragment,
        null,
        snapshot.stale && h(
          'div',
          {
            role: 'status',
            'data-session-panel-row': '',
            title: snapshot.repos.length ? undefined : textOf(t, 'failedHint'),
            style: { color: 'var(--dsw-alias-state-warn-primary)' },
          },
          textOf(t, snapshot.repos.length ? 'stale' : 'failed'),
        ),
        snapshot.repos.length > 0 && h(
          'div',
          { role: 'list', 'aria-label': textOf(t, 'title') },
          snapshot.repos.map(repo => h(GitRow, {
            key: repo.name,
            ...repo,
            ...repoText(repo, t),
            warning: repo.unavailable ? textOf(t, 'failed') : repo.partial ? textOf(t, 'partial') : '',
            hint: repo.unavailable ? textOf(t, 'failedHint') : repo.partial ? textOf(t, 'partialHint') : '',
          })),
        ),
      )
    }

    const GitRow = React.memo(function GitRow({
      name, branch, additions, deletions, unavailable, warning, hint, titleText, ariaLabel,
    }) {
      return h(
        'div',
        {
          role: 'listitem',
          'data-session-panel-row': '',
          title: titleText,
          'aria-label': ariaLabel,
          style: { cursor: 'default' },
        },
        h(
          'div',
          { 'data-row-part': 'body', style: { gap: 6, height: 'auto' } },
          h('span', { 'data-row-part': 'icon', style: { color: 'var(--dsw-alias-label-tertiary)' } }, h(BranchIcon)),
          h(
            'span',
            {
              'data-row-part': 'content',
              style: {
                display: 'flex', alignItems: 'center', flexWrap: 'wrap',
                columnGap: 4, rowGap: 1, minWidth: 0,
              },
            },
            h('span', { style: repoNameStyle, title: name }, name),
            h('span', { style: branchPillStyle, title: branch }, branch),
          ),
        ),
        h(
          'span',
          {
            'data-row-part': 'trailing',
            style: { fontSize: 12, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
          },
          warning && h('span', {
            style: { color: 'var(--dsw-alias-state-warn-primary)', marginRight: 4 },
            title: hint,
          }, warning),
          !unavailable && h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, `+${additions}`),
          !unavailable && h('span', { style: { color: 'var(--dsw-alias-state-error-primary)', marginLeft: 4 } }, `−${deletions}`),
        ),
      )
    })

    return {
      inject: ['slots', 'locale', 'uiSession.sessionStatus'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'multi-repo-git-bar: locale')
        const t = ctx.locale.bind(NS)

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.session.panel.section', () =>
              ctx.slots.register(
                {
                  name: 'conversation.session.panel.section',
                  id: 'multi-repo-git',
                  order: 50,
                  locale: NS,
                  label: () => textOf(t, 'panelTitle'),
                },
                (props) => h(GitPanel, { sessionId: props.sessionId, t, useSessionStatus: props.useSessionStatus }),
              ),
            ),
          'multi-repo-git-bar: Session panel section',
        )
      },
    }
  },
})
