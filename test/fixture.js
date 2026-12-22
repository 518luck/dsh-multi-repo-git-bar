import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function workspace(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'git-bar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function git(dir, ...args) {
  return execFileSync('git', [
    '-C', dir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=test',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args,
  ], { encoding: 'utf8' }).trim()
}

export function repo(root, name, initial = true) {
  const dir = join(root, name)
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  if (initial) {
    writeFileSync(join(dir, 'a'), 'one\ntwo\n')
    git(dir, 'add', 'a')
    git(dir, 'commit', '-qm', 'initial')
  }
  return dir
}

export function host(plugin) {
  let route
  const disposers = []
  plugin.apply({
    sessions: { get: id => id === 'missing' ? undefined : { header: { cwd: id } } },
    workingDirectory: { get: session => session.header.cwd },
    connection: { fetch: { register: handler => { route = handler; return () => {} } } },
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  })
  async function load(sessionId, { force = false, wait, since, signal } = {}) {
    const body = { sessionId }
    if (force) body.force = true
    if (wait !== undefined) body.wait = wait
    if (since !== undefined) body.since = since
    const response = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', body: JSON.stringify(body), signal,
    }))
    return response.json()
  }
  load.close = async () => {
    for (const dispose of disposers.splice(0)) await dispose()
  }
  return load
}
