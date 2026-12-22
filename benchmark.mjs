// node benchmark.mjs /path/to/original/index.js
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

async function measure(label, load, path, repeats = 7, parallel = 1) {
  const times = []
  peak = count = 0
  let output
  for (let i = 0; i < repeats; i++) {
    const start = performance.now()
    const results = await Promise.all(Array.from({length: parallel}, () => load(path)))
    times.push(Math.round(performance.now() - start))
    output = results[0]
    assert(output.ok && output.repos.length > 0)
    for (const result of results) assert.deepEqual(result, output)
  }
  console.log(label, 'ms', times.join(','), 'median', times.slice().sort((a,b) => a-b)[times.length >> 1], 'git', count/repeats, 'peak', peak, 'repos', output.repos.length, 'added', output.repos[0].additions)
  return output
}

try {
  const group = join(dir, 'group')
  mkdirSync(group)
  const dirs = Array.from({length:24}, (_, i) => repo(group, 'repo-' + i))
  const many = repo(dir, 'many')
  for (let i=0; i<5001; i++) writeFileSync(join(many, 'item-' + i), 'a\nb')
  const versions = []
  for (const file of [process.argv[2], './index.js'].filter(Boolean)) {
    versions.push([file, host(await import(pathToFileURL(resolve(file))))])
  }
  async function compare(...args) {
    let previous
    for (const [label, load] of versions) {
      const result = await measure(label + ' ' + args[0], load, ...args.slice(1))
      if (previous) assert.deepEqual(result, previous)
      previous = result
    }
  }
  await compare('clean', group)
  await compare('3 simultaneous', group, 5, 3)
  for (const path of dirs) writeFileSync(join(path, 'a'), 'three\n')
  await compare('changed', group)
  await compare('5001 cold', many, 1)
  await compare('5001 repeat', many, 5)
} finally {
  cleanups.forEach(fn => fn())
}
