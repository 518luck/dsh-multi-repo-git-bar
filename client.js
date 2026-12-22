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
    // Agent turns arrive through Session status; this only catches edits made outside DSH.
    const FALLBACK_REFRESH_MS = 30000

    const ZH = { title: '工作区 Git 仓库', panelTitle: 'Git 仓库' }
    const EN = { title: 'Workspace Git repositories', panelTitle: 'Git repositories' }

    function textOf(t, key) {
      try {
        const value = t(key)
        if (typeof value === 'string' && value && value !== key) return value
      } catch {
        // Fall back to Chinese if a locale lookup is unavailable.
      }
      return ZH[key] || key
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
          repo.deletions === other.deletions
        )
      })
    }

    function useGitRepos(sessionId, running) {
      const [snapshot, setSnapshot] = React.useState({ sessionId: null, repos: null })

      React.useEffect(() => {
        if (!sessionId) return undefined
        let stopped = false
        let busy = false

        async function load() {
          if (busy || document.visibilityState === 'hidden') return
          busy = true
          try {
            const response = await fetch(ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId }),
              cache: 'no-store',
            })
            if (!response.ok) return
            const payload = await response.json()
            if (!stopped && payload?.ok && Array.isArray(payload.repos)) {
              setSnapshot((current) =>
                current.sessionId === sessionId && sameRepos(current.repos, payload.repos)
                  ? current
                  : { sessionId, repos: payload.repos },
              )
            }
          } catch {
            // Keep the last successful snapshot; the next poll retries.
          } finally {
            busy = false
          }
        }

        void load()
        // The panel unmounts this component when it closes, which clears the timer.
        const interval = setInterval(load, FALLBACK_REFRESH_MS)
        const onFocus = () => void load()
        const onVisibility = () => {
          if (document.visibilityState === 'visible') void load()
        }
        window.addEventListener('focus', onFocus)
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          stopped = true
          clearInterval(interval)
          window.removeEventListener('focus', onFocus)
          document.removeEventListener('visibilitychange', onVisibility)
        }
        // A running -> idle transition means the Agent has finished a turn.
      }, [sessionId, running])

      // Never show the previous Session's repositories after switching Sessions.
      return snapshot.sessionId === sessionId ? snapshot.repos : null
    }

    const branchPillStyle = {
      display: 'inline-block',
      flex: 'none',
      marginLeft: 6,
      padding: '0 5px',
      borderRadius: 5,
      lineHeight: '17px',
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
      background: 'var(--dsw-alias-bg-layer-2)',
      maxWidth: 120,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    function GitPanel({ sessionId, t, useSessionStatus }) {
      const running = useSessionStatus((statuses) => statuses.get(sessionId)?.running === true)
      const repos = useGitRepos(sessionId, running)
      if (repos === null || repos.length === 0) return null

      return h(
        'div',
        { role: 'list', 'aria-label': textOf(t, 'title') },
        repos.map((repo) =>
          h(
            'div',
            {
              key: `${repo.name}:${repo.branch}`,
              role: 'listitem',
              'data-session-panel-row': '',
              title: `${repo.name} · ${repo.branch} · +${repo.additions} −${repo.deletions}`,
              style: { cursor: 'default' },
            },
            h(
              'div',
              { 'data-row-part': 'body', style: { gap: 6 } },
              h(
                'span',
                { 'data-row-part': 'icon', style: { color: 'var(--dsw-alias-label-tertiary)' } },
                h(BranchIcon),
              ),
              h(
                'span',
                {
                  'data-row-part': 'content',
                  style: { display: 'flex', alignItems: 'center', minWidth: 0 },
                },
                h(
                  'span',
                  { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  repo.name,
                ),
                h('span', { style: branchPillStyle }, repo.branch),
              ),
            ),
            h(
              'span',
              {
                'data-row-part': 'trailing',
                style: { fontSize: 12, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
              },
              h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, `+${repo.additions}`),
              h(
                'span',
                { style: { color: 'var(--dsw-alias-state-error-primary)', marginLeft: 4 } },
                `−${repo.deletions}`,
              ),
            ),
          ),
        ),
      )
    }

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
