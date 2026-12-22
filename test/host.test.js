import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, host, repo, workspace } from './fixture.js'
import * as plugin from '../index.js'

const load = host(plugin)
const clean = { name: 'app', branch: 'main', additions: 0, deletions: 0 }

test('discovers only immediate siblings and prefers a containing checkout', async t => {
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
  const app = repo(workspace(t), 'app', false)
  writeFileSync(join(app, 'a'), '1\n')
  writeFileSync(join(app, 'b'), 'x\ny\n')
  git(app, 'add', 'a', 'b')
  writeFileSync(join(app, 'a'), '1\n2\n3')
  unlinkSync(join(app, 'b'))
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 3 }])
})

test('counts the net HEAD diff when the working tree reverses staged changes', async t => {
  const app = repo(workspace(t), 'app')
  writeFileSync(join(app, 'a'), '3\n')
  git(app, 'add', 'a')
  writeFileSync(join(app, 'a'), 'one\ntwo\n')
  assert.deepEqual((await load(app)).repos, [clean])
  writeFileSync(join(app, 'a'), '1\n2\n3\n')
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 3, deletions: 2 }])
})

test('untracked files handle unusual paths, binary, ignored files, symlinks and final lines', async t => {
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
  assert.equal((await load(app)).repos[0].additions, 40004)
})

test('linked worktree and detached HEAD use the Git abbreviation', async t => {
  const root = workspace(t)
  const app = repo(root, 'app')
  git(app, 'worktree', 'add', '-q', '--detach', join(root, 'other'))
  const branch = '@' + git(app, 'rev-parse', '--short', 'HEAD')
  assert.deepEqual((await load(root)).repos, [clean, { ...clean, name: 'other', branch }])
})

test('rename with tabs/newlines is not misread as another untracked file', async t => {
  const app = repo(workspace(t), 'app')
  git(app, 'mv', 'a', '? moved\t\n')
  writeFileSync(join(app, 'x'), 'a')
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 1 }])
})

test('one invalid checkout does not turn into a clean repository or suppress its neighbor', async t => {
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
  assert.deepEqual((await load(app)).repos, [{ ...clean, deletions: 1 }])
})

test('missing session and workspace without a repository are empty', async t => {
  for (const id of ['missing', workspace(t)]) assert.deepEqual(await load(id), { ok: true, repos: [] })
})

test('Git output over 4 MiB keeps both untracked and tracked counts', async t => {
  const app = repo(workspace(t), 'app')
  const deep = join(app, ...Array(4).fill('x'.repeat(180)))
  mkdirSync(deep, { recursive: true })
  for (let i = 0; i < 6000; i++) writeFileSync(join(deep, 'f' + i), 'a\n')
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 6000 }])
  git(app, 'add', '.')
  git(app, 'commit', '-qm', 'many long paths')
  for (let i = 0; i < 6000; i++) writeFileSync(join(deep, 'f' + i), 'x\ny\n')
  assert.deepEqual((await load(app)).repos, [{ ...clean, additions: 12000, deletions: 6000 }])
})
