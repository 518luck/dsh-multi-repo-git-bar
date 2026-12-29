import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, host, repo, tracked, workspace } from './fixture.js'
import * as plugin from '../index.js'

const clean = { name: 'app', branch: 'main', additions: 0, deletions: 0 }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

function fresh(t) {
  const load = host(plugin)
  t.after(() => load.close())
  return load
}

async function waitFor(load, sessionId, predicate, timeout = 5000) {
  const started = Date.now()
  let last
  for (;;) {
    last = await load(sessionId)
    if (predicate(last)) return last
    if (Date.now() - started > timeout) {
      throw new Error('timed out waiting for snapshot: ' + JSON.stringify(last))
    }
    await pause(25)
  }
}

test('discovers only immediate siblings and prefers a containing checkout', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const lib = repo(root, 'lib')
  const app = repo(root, 'app')
  repo(root, '.hidden')
  repo(root, 'node_modules')
  const sub = join(app, 'src')
  mkdirSync(sub)
  repo(app, 'nested')
  assert.deepEqual((await load(root)).repos, [clean, { ...clean, name: 'lib' }])
  assert.deepEqual((await load(sub)).repos, [clean])
  assert.deepEqual((await load(lib)).repos, [{ ...clean, name: 'lib' }])
})

test('first commit counts both staged and subsequent edits, including a staged file deleted locally', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app', false)
  writeFileSync(join(app, 'a'), '1\n')
  writeFileSync(join(app, 'b'), 'x\ny\n')
  git(app, 'add', 'a', 'b')
  writeFileSync(join(app, 'a'), '1\n2\n3')
  unlinkSync(join(app, 'b'))
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 3 }])
})

test('counts the net HEAD diff when the working tree reverses staged changes', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app')
  writeFileSync(join(app, 'a'), '3\n')
  git(app, 'add', 'a')
  writeFileSync(join(app, 'a'), 'one\ntwo\n')
  assert.deepEqual((await load(app)).repos, [clean])
  writeFileSync(join(app, 'a'), '1\n2\n3\n')
  const { repos } = await waitFor(load, app,
    result => result.repos[0].additions === 3 && result.repos[0].deletions === 2)
  assert.deepEqual(repos, [{ ...clean, additions: 3, deletions: 2 }])
})

test('untracked files handle unusual paths, binary, ignored files, symlinks and final lines', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const app = repo(root, 'app')
  writeFileSync(join(app, 'a\tb\nc'), '中文\r\nend')
  writeFileSync(join(app, 'binary'), 'a\n'.repeat(40000) + '\0')
  writeFileSync(join(app, 'empty'), '')
  writeFileSync(join(app, 'large'), 'a\n'.repeat(40000) + 'last')
  writeFileSync(join(root, 'outside'), 'outside\n')
  symlinkSync(join(root, 'outside'), join(app, 'link'))
  writeFileSync(join(app, '.git/info/exclude'), 'ignored\n')
  writeFileSync(join(app, 'ignored'), 'x\ny\n')
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 40003 }])
  writeFileSync(join(app, 'a\tb\nc'), 'x\ny\nz')
  await waitFor(load, app, result => result.repos[0].additions === 40004)
})

test('linked worktree and detached HEAD use the Git abbreviation', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const app = repo(root, 'app')
  git(app, 'worktree', 'add', '-q', '--detach', join(root, 'other'))
  const branch = '@' + git(app, 'rev-parse', '--short', 'HEAD')
  assert.deepEqual((await load(root)).repos, [clean, { ...clean, name: 'other', branch }])
})

test('rename with tabs/newlines is not misread as another untracked file', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app')
  git(app, 'mv', 'a', '? moved\t\n')
  writeFileSync(join(app, 'x'), 'a')
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 1 }])
})

test('one invalid checkout does not turn into a clean repository or suppress its neighbor', async t => {
  const load = fresh(t)
  const root = workspace(t)
  repo(root, 'app')
  mkdirSync(join(root, 'bad'))
  writeFileSync(join(root, 'bad', '.git'), 'invalid')
  const { repos } = await load(root)
  assert.deepEqual(repos[0], clean)
  assert.equal(repos[1].unavailable, true)
  assert.equal(repos[1].additions, null)
})

test('read-only scans do not refresh the index and subsequent scans see edits', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app')
  const index = join(app, '.git/index')
  const bytes = readFileSync(index)
  const mtime = statSync(index).mtimeMs
  writeFileSync(join(app, 'a'), 'one\ntwo\n')
  const results = await Promise.all([load(app), load(app), load(app)])
  for (const result of results) assert.deepEqual(result.repos, [clean])
  assert.equal(statSync(index).mtimeMs, mtime)
  assert.deepEqual(readFileSync(index), bytes)
  writeFileSync(join(app, 'a'), 'one\n')
  await waitFor(load, app, result => result.repos[0].deletions === 1)
})

test('missing session and workspace without a repository are empty', async t => {
  const load = fresh(t)
  for (const id of ['missing', workspace(t)]) assert.deepEqual((await load(id)).repos, [])
})

test('Git output over 4 MiB keeps both untracked and tracked counts', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app')
  const deep = join(app, ...Array(4).fill('x'.repeat(180)))
  mkdirSync(deep, { recursive: true })
  for (let i = 0; i < 6000; i++) writeFileSync(join(deep, 'f' + i), 'a\n')
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 6000 }])
  git(app, 'add', '.')
  git(app, 'commit', '-qm', 'many long paths')
  for (let i = 0; i < 6000; i++) writeFileSync(join(deep, 'f' + i), 'x\ny\n')
  const { repos } = await waitFor(load, app,
    result => result.repos[0].additions === 12000 && result.repos[0].deletions === 6000, 15000)
  assert.deepEqual(repos, [{ ...clean, additions: 12000, deletions: 6000 }])
})

test('caches a poll and rescans only the repository named by a watcher event', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const app = repo(root, 'app')
  repo(root, 'lib')
  const original = ChildProcess.prototype.spawn
  let spawns = 0
  ChildProcess.prototype.spawn = function (...args) {
    spawns++
    return original.apply(this, args)
  }
  t.after(() => { ChildProcess.prototype.spawn = original })

  await load(root)
  spawns = 0
  await load(root)
  assert.equal(spawns, 0, 'a cached poll must not start Git')
  writeFileSync(join(app, 'a'), 'one\ntwo\nthree\n')
  await waitFor(load, root, result => result.repos.find(repo => repo.name === 'app')?.additions === 1)
  assert.equal(spawns, 2, 'only the dirty repository runs status and diff')
})

test('a forced request bypasses the cache and sees an edit immediately', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app')
  await load(app)
  writeFileSync(join(app, 'a'), 'one\ntwo\nthree\n')
  const { repos } = await load(app, { force: true })
  assert.deepEqual(repos, [{ ...clean, additions: 1 }])
})

test('coalesces simultaneous forced requests into one scan', async t => {
  const load = fresh(t)
  const root = workspace(t)
  repo(root, 'app')
  repo(root, 'lib')
  await load(root)
  const original = ChildProcess.prototype.spawn
  let spawns = 0
  ChildProcess.prototype.spawn = function (...args) {
    spawns++
    return original.apply(this, args)
  }
  t.after(() => { ChildProcess.prototype.spawn = original })
  spawns = 0
  const results = await Promise.all([load(root, { force: true }), load(root, { force: true }), load(root, { force: true })])
  assert.deepEqual(results[0], results[1])
  assert.deepEqual(results[0], results[2])
  assert.equal(spawns, 3, 'one discovery and two status calls for the shared scan')
})

test('long poll wakes on a watcher change before its timeout', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const app = repo(root, 'app')
  const first = await load(root)
  assert.equal(first.repos[0].additions, 0)
  const pending = load(root, { since: first.revision, wait: 10000 })
  await pause(50)
  writeFileSync(join(app, 'a'), 'one\ntwo\nthree\n')
  const result = await pending
  assert.equal(result.revision > first.revision, true)
  assert.equal(result.repos[0].additions, 1)
})

test('long poll times out unchanged, then wakes for a later change', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app')
  const first = await load(app)
  const started = Date.now()
  const unchanged = await load(app, { since: first.revision, wait: 120 })
  assert.equal(unchanged.revision, first.revision)
  assert(Date.now() - started >= 80)
  writeFileSync(join(app, 'a'), 'one\ntwo\nthree\n')
  const changed = await load(app, { since: first.revision, wait: 5000 })
  assert.equal(changed.repos[0].additions, 1)
  assert.equal(changed.revision > first.revision, true)
})

test('aborting a long poll releases it promptly', async t => {
  const load = fresh(t)
  const app = repo(workspace(t), 'app')
  const first = await load(app)
  const controller = new AbortController()
  const pending = load(app, { since: first.revision, wait: 10000, signal: controller.signal })
  await pause(50)
  const started = Date.now()
  controller.abort()
  const result = await pending
  assert.equal(result.revision, first.revision)
  assert(Date.now() - started < 1500)
})

test('watches for repository additions and removals', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const app = repo(root, 'app')
  repo(root, 'lib')
  await load(root)
  await pause(50)
  repo(root, 'later')
  const added = await waitFor(load, root, result => result.repos.length === 3)
  assert.deepEqual(added.repos.map(repo => repo.name), ['app', 'later', 'lib'])
  rmSync(app, { recursive: true, force: true })
  const removed = await waitFor(load, root, result => result.repos.length === 2 && result.repos[0].name === 'later')
  assert.deepEqual(removed.repos.map(repo => repo.name), ['later', 'lib'])
})

test('reports upstream ahead/behind and fetches new remote commits in the background', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const { dir: app, remote } = tracked(root)
  writeFileSync(join(app, 'local.txt'), 'local\n')
  git(app, 'add', 'local.txt')
  git(app, 'commit', '-qm', 'local')

  git(root, 'clone', '-q', remote, 'peer')
  const peer = join(root, 'peer')
  writeFileSync(join(peer, 'peer.txt'), 'peer\n')
  git(peer, 'add', 'peer.txt')
  git(peer, 'commit', '-qm', 'peer')
  git(peer, 'push', '-q')

  // Before any fetch the local tracking ref cannot see the peer's commit.
  const before = await load(app)
  assert.equal(before.repos[0].upstream, 'origin/main')
  assert.equal(before.repos[0].ahead, 1)

  const { repos } = await waitFor(load, app, result =>
    result.repos[0]?.ahead === 1 &&
    result.repos[0]?.behind === 1 &&
    Number.isFinite(result.repos[0]?.fetchedAt))
  assert.equal(repos[0].upstream, 'origin/main')
  assert.equal(repos[0].fetchFailed, undefined)
})

test('a pending long poll wakes when the background fetch refreshes ahead/behind', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const { dir: app, remote } = tracked(root)
  git(root, 'clone', '-q', remote, 'peer')
  const peer = join(root, 'peer')
  writeFileSync(join(peer, 'peer.txt'), 'peer\n')
  git(peer, 'add', 'peer.txt')
  git(peer, 'commit', '-qm', 'peer')
  git(peer, 'push', '-q')

  const first = await load(app)
  const pending = load(app, { since: first.revision, wait: 5000 })
  const result = await pending
  assert.equal(result.repos[0].behind, 1)
  assert.equal(result.revision > first.revision, true)
})

test('a failed fetch keeps the cached comparison and reports the failure', async t => {
  const load = fresh(t)
  const root = workspace(t)
  const { dir: app, remote } = tracked(root)
  rmSync(remote, { recursive: true, force: true })
  const { repos } = await waitFor(load, app, result => result.repos[0]?.fetchFailed === true)
  assert.equal(repos[0].upstream, 'origin/main')
  assert.equal(repos[0].ahead, 0)
  assert.equal(repos[0].behind, 0)
  assert.equal(repos[0].fetchedAt, undefined)
})

test('only fetches repositories with an upstream, at most once per interval', async t => {
  const load = fresh(t)
  const root = workspace(t)
  repo(root, 'plain')
  tracked(root)
  const original = ChildProcess.prototype.spawn
  let fetches = 0
  ChildProcess.prototype.spawn = function (options, ...rest) {
    if (Array.isArray(options?.args) && options.args.includes('fetch')) fetches++
    return original.call(this, options, ...rest)
  }
  t.after(() => { ChildProcess.prototype.spawn = original })

  await load(root)
  const { repos } = await waitFor(load, root, result => {
    const app = result.repos.find(repo => repo.name === 'app')
    return Number.isFinite(app?.fetchedAt)
  })
  assert.equal(fetches, 1)
  assert.equal(repos.find(repo => repo.name === 'plain').upstream, undefined)
  await load(root, { force: true })
  await pause(80)
  assert.equal(fetches, 1, 'a forced refresh inside the interval reuses the fetched tracking refs')
})
