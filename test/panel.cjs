const { test } = require('node:test')
const assert = require('node:assert/strict')
const { JSDOM } = require('jsdom')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')

test('panel long-polls, backs off, preempts, marks stale and stops on unmount', async t => {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true })
  global.window = dom.window
  global.document = window.document
  global.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.querySelector('main')
  const root = createRoot(container)
  t.after(async () => {
    await act(() => root.unmount())
    dom.window.close()
  })
  let panel
  window.__ModuleLoader__ = {
    load({ factory }) {
      factory(require).apply({
        effect: fn => fn(),
        locale: { register() {}, bind: () => key => key },
        slots: {
          inject: (id, fn) => fn(),
          register: (options, fn) => { panel = fn },
        },
      })
    },
  }
  await import('../client.js')
  const requests = []
  global.fetch = (_, opts) => new Promise((resolve, reject) => {
    const entry = { ...JSON.parse(opts.body), signal: opts.signal }
    entry.answer = (repos, revision) => resolve(Response.json({ ok: true, repos, revision }))
    entry.fail = () => resolve(new Response(null, { status: 503 }))
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    requests.push(entry)
  })
  async function render(sessionId, running = false) {
    await act(async () => root.render(panel({
      sessionId, useSessionStatus: selector => selector(new Map([[sessionId, { running }]])),
    })))
  }
  const first = { name: 'app', branch: 'main', additions: 3, deletions: 1 }
  const second = { ...first, additions: 4 }
  const last = () => requests[requests.length - 1]

  await render('A')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].force, true)

  // A turn ending while the first request is in flight preempts it.
  await render('A', true)
  await render('A')
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].force, true)

  await act(async () => requests[1].answer([first], 1))
  assert.match(container.textContent, /appmain\+3−1/)
  const firstRow = container.querySelector('[role="listitem"]')
  assert.equal(firstRow.getAttribute('title'), 'app · main · 未提交 +3 −1')
  assert.equal(firstRow.getAttribute('aria-label'), 'app，分支 main，未提交：新增 3 行，删除 1 行')
  assert.equal(container.querySelector('[role="list"]').style.display, 'grid')
  assert.equal(firstRow.style.display, 'grid')
  assert.equal(firstRow.style.gridTemplateColumns, 'subgrid')
  const firstCells = [...firstRow.children]
  assert.equal(firstCells[1].getAttribute('data-row-part'), 'content')
  assert.equal(firstCells[1].textContent, 'app')
  assert.equal(firstCells[2].textContent, 'main')
  assert.equal(requests.length, 3)
  assert.equal(last().since, 1)
  assert.equal(last().wait, 30000)
  assert.equal(last().force, undefined)

  // Unchanged long-poll responses back off 30 → 60 → 120 → 300 seconds.
  await act(async () => requests[2].answer([first], 1))
  assert.equal(last().wait, 60000)
  await act(async () => requests[3].answer([first], 1))
  assert.equal(last().wait, 120000)
  await act(async () => requests[4].answer([first], 1))
  assert.equal(last().wait, 300000)

  // A revision change updates the panel and resets the backoff.
  await act(async () => requests[5].answer([second], 2))
  assert.match(container.textContent, /appmain\+4−1/)
  assert.equal(last().wait, 30000)
  assert.equal(last().since, 2)

  // Focus preempts the pending long poll with a forced full snapshot.
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  assert.equal(requests[6].signal.aborted, true)
  assert.equal(requests.length, 8)
  assert.equal(requests[7].force, true)
  await act(async () => requests[7].fail())
  assert.match(container.textContent, /刷新失败.*appmain\+4−1/)
  assert.equal(container.querySelector('[role="status"]').hasAttribute('data-session-panel-row'), true)

  // A focus while a failure retry is pending restarts immediately.
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  assert.equal(requests.length, 9)
  assert.equal(requests[8].force, true)
  const secondPartial = { ...second, partial: true }
  await act(async () => requests[8].answer([secondPartial], 2))
  assert.doesNotMatch(container.textContent, /刷新失败/)
  assert.match(container.textContent, /appmain\+4−1不完整/)
  const partialRow = container.querySelector('[role="listitem"]')
  assert.match(partialRow.getAttribute('title'), /未提交 \+4 −1 · 不完整/)
  assert.match(partialRow.getAttribute('aria-label'), /部分文件无法读取，行数可能偏少/)
  assert.equal(last().wait, 60000)

  // Hidden pages abort the wait and send nothing; becoming visible forces again.
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')))
  assert.equal(requests[9].signal.aborted, true)
  assert.equal(requests.length, 10)
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  assert.equal(requests.length, 10)
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')))
  assert.equal(requests.length, 11)
  assert.equal(requests[10].force, true)

  // Switching Session cancels the old long poll and isolates the new snapshot.
  await render('B')
  assert.equal(requests[10].signal.aborted, true)
  assert.equal(requests.length, 12)
  assert.equal(requests[11].sessionId, 'B')
  assert.equal(requests[11].force, true)
  assert.equal(container.textContent, '')
  await act(async () => requests[11].answer([{
    ...first, name: 'lib', branch: '—', unavailable: true, additions: null, deletions: null,
  }], 1))
  assert.equal(container.textContent, 'lib—统计失败')
  assert.equal(
    container.querySelector('[role="listitem"]').getAttribute('aria-label'),
    'lib，统计失败：无法读取仓库状态',
  )
  assert.equal(last().since, 1)
  assert.equal(last().wait, 30000)

  // Ahead/behind badges and fetch metadata from the tracking refs.
  await act(async () => requests[12].answer([{
    name: 'app', branch: 'main', additions: 1, deletions: 0,
    upstream: 'origin/main', ahead: 2, behind: 1, fetchedAt: Date.now(),
  }], 2))
  assert.match(container.textContent, /appmain↑2 ↓1\+1−0/)
  const trackingRow = container.querySelector('[role="listitem"]')
  assert.match(trackingRow.getAttribute('title'), /本地领先 2，落后 1（相对 origin\/main） · 更新于/)
  assert.match(trackingRow.getAttribute('aria-label'), /本地领先 2，落后 1（相对 origin\/main）；更新于/)

  // A synced branch hides the arrows but keeps the fetch metadata and failure note.
  await act(async () => requests[13].answer([{
    name: 'app', branch: 'main', additions: 1, deletions: 0,
    upstream: 'origin/main', ahead: 0, behind: 0, fetchedAt: Date.now(), fetchFailed: true,
  }], 3))
  assert.doesNotMatch(container.textContent, /[↑↓]/)
  const syncedRow = container.querySelector('[role="listitem"]')
  assert.match(container.textContent, /appmain✓\+1−0/)
  assert.match(syncedRow.getAttribute('title'), /与 origin\/main 同步 · 更新于 .+ · 上次 fetch 失败，显示缓存结果/)
  assert.match(syncedRow.getAttribute('aria-label'), /与 origin\/main 同步；更新于 .+；上次 fetch 失败，显示缓存结果/)

  await act(async () => root.render(null))
  assert.equal(requests[14].signal.aborted, true)
  window.dispatchEvent(new window.Event('focus'))
  assert.equal(requests.length, 15)
})
