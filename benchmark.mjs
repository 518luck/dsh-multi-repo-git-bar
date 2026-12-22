// node benchmark.mjs /path/to/older/index.js
import { ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { host, repo, workspace } from './test/fixture.js'
import assert from 'node:assert/strict'

const cleanups = []
const dir = workspace({ after: fn => cleanups.push(fn) })
let count = 0, peak = 0, live = 0
const spawn = ChildProcess.prototype.spawn
ChildProcess.prototype.spawn = function (opts) {
  if (opts.file === 'git') {
    count++
    peak = Math.max(peak, ++live)
    this.once('exit', () => live--)
  }
  return spawn.call(this, opts)
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

// Full-scan rows force a rescan for versions that cache; older versions ignore
// the flag and always scan. `force = false` measures the warm-cache poll.
async function measure(label, load, path, repeats = 7, parallel = 1, force = true) {
  const times = []
  peak = count = 0
  let output
  for (let i = 0; i < repeats; i++) {
    const start = performance.now()
    const results = await Promise.all(Array.from({ length: parallel }, () => load(path, force ? { force: true } : undefined)))
    times.push(Math.round(performance.now() - start))
    output = results[0]
    assert(output.ok && output.repos.length > 0)
    for (const result of results) assert.deepEqual(result, output)
  }
  console.log(label, 'ms', times.join(','), 'median', times.slice().sort((a, b) => a - b)[times.length >> 1], 'git', count / repeats, 'peak', peak, 'repos', output.repos.length, 'added', output.repos[0].additions)
  return output
}

async function waitForSnapshot(load, path, predicate, timeout = 5000) {
  const started = performance.now()
  let output
  while (performance.now() - started < timeout) {
    output = await load(path)
    if (predicate(output)) return output
    await pause(10)
  }
  throw new Error('timed out waiting for snapshot')
}

let versions = []
try {
  const group = join(dir, 'group')
  mkdirSync(group)
  const dirs = Array.from({ length: 24 }, (_, i) => repo(group, 'repo-' + i))
  const many = repo(dir, 'many')
  for (let i = 0; i < 5001; i++) writeFileSync(join(many, 'item-' + i), 'a\nb')
  for (const file of [process.argv[2], './index.js'].filter(Boolean)) {
    versions.push([file, host(await import(pathToFileURL(resolve(file))))])
  }
  const latest = versions.at(-1)[1]
  async function compare(...args) {
    let previous
    for (const [label, load] of versions) {
      const result = await measure(label + ' ' + args[0], load, ...args.slice(1))
      if (previous) assert.deepEqual(result.repos, previous.repos)
      previous = result
    }
  }
  await compare('clean', group)
  await compare('3 simultaneous', group, 5, 3)
  for (const path of dirs) writeFileSync(join(path, 'a'), 'three\n')
  await waitForSnapshot(latest, group, result => result.repos.every(repository => repository.additions === 1))
  await compare('changed', group)
  await compare('5001 cold', many, 1)
  await compare('5001 repeat', many, 5)

  // 0.7.0 P0: warm polls hit the in-memory snapshot and start no Git.
  const cached = await measure('cached poll', latest, group, 7, 1, false)

  // 0.7.0 P1: editing one repository wakes the pending long poll via the watcher.
  count = peak = 0
  const pending = latest(group, { since: cached.revision, wait: 10000 })
  await pause(30)
  const started = performance.now()
  writeFileSync(join(dirs[0], 'a'), 'watcher\nedit\n')
  const edited = await pending
  console.log('long poll wake ms', Math.round(performance.now() - started), 'git', count, 'peak', peak, 'repo', JSON.stringify(edited.repos[0]))
  assert.equal(edited.repos[0].additions, 2)
  assert.equal(edited.repos[0].deletions, 2)
  assert(edited.revision > cached.revision)
} finally {
  for (const [, load] of versions) await load.close?.()
  cleanups.forEach(fn => fn())
  ChildProcess.prototype.spawn = spawn
}
