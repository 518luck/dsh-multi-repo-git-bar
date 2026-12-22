const { test } = require('node:test')
const assert = require('node:assert/strict')
const { JSDOM } = require('jsdom')
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')

test('panel queues turn completion, isolates sessions, marks stale data and stops on unmount', async t => {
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
  global.fetch = (_, opts) => new Promise(resolve => requests.push({
    ...JSON.parse(opts.body), signal: opts.signal,
    answer: repos => resolve(repos ? Response.json({ ok: true, repos }) : new Response(null, {status: 503})),
  }))
  async function render(sessionId, running = false) {
    await act(async () => root.render(panel({
      sessionId, useSessionStatus: selector => selector(new Map([[sessionId, {running}]])),
    })))
  }
  const first = { name: 'app', branch: 'main', additions: 3, deletions: 1 }
  await render('A')
  await render('A', true)
  await render('A')
  assert.equal(requests.length, 1)
  await act(async () => requests[0].answer([first]))
  assert.equal(requests.length, 2)
  assert.match(container.textContent, /appmain\+3−1/)
  await act(async () => requests[1].answer(null))
  assert.match(container.textContent, /刷新失败.*app/)
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  await render('B')
  assert(requests[2].signal.aborted)
  assert.equal(requests[3].sessionId, 'B')
  assert.equal(container.textContent, '')
  await act(async () => requests[3].answer([{...first, name:'lib', unavailable:true}]))
  await act(async () => requests[2].answer([first]))
  assert.equal(container.textContent, 'lib统计失败')
  Object.defineProperty(document, 'visibilityState', { configurable:true, value:'hidden' })
  window.dispatchEvent(new window.Event('focus'))
  assert.equal(requests.length, 4)
  Object.defineProperty(document, 'visibilityState', { configurable:true, value:'visible' })
  document.dispatchEvent(new window.Event('visibilitychange'))
  assert.equal(requests.length, 5)
  await act(async () => root.render(null))
  assert(requests[4].signal.aborted)
  window.dispatchEvent(new window.Event('focus'))
  assert.equal(requests.length, 5)
})
