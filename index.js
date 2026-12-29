/** Git snapshots for the current DSH Session. Scans are read-only; fetch only updates remote-tracking refs. */
import { spawn } from 'node:child_process'
import { createReadStream, watch as watchFs } from 'node:fs'
import { access, lstat, readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

export const name = 'multi-repo-git-bar'
export const inject = ['connection', 'sessions', 'workingDirectory']

const ROUTE = '/api/multi-repo-git-bar'
const GIT_TIMEOUT_MS = 5000
const FETCH_TIMEOUT_MS = 15_000
const FETCH_INTERVAL_MS = 180_000
const MAX_REPOS = 8
const FILE_WORKERS = 8
const CACHE_LIMIT = 16384
const WATCH_DEBOUNCE_MS = 400
const WATCH_IDLE_MS = 90_000
const AUDIT_INTERVAL_MS = 120_000

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

// Stream one record at a time. Never accept a partial result on timeout or failure.
function git(dir, args, separator = '\n', consume, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-optional-locks', '-C', dir, ...args], {
      timeout: options.timeout ?? GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: options.env,
    })
    let pending = ''
    child.on('error', reject)
    child.stdout.setEncoding('utf8')
    child.stdout.on('error', reject)
    child.stdout.on('data', chunk => {
      pending += chunk
      if (!consume) return
      const records = pending.split(separator)
      pending = records.pop()
      for (const record of records) consume(record)
    })
    child.on('close', (code, signal) => {
      if (code !== 0 || signal || (consume && pending)) {
        reject(Object.assign(new Error('Git command failed'), { code }))
      } else {
        resolve(pending.replace(/\r?\n$/, ''))
      }
    })
  })
}

async function countLines(path, size) {
  if (!size) return 0
  const chunks = size <= 65536 ? [await readFile(path)] : createReadStream(path)
  let lines = 0
  let last
  for await (const bytes of chunks) {
    if (bytes.includes(0)) return 0
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines++
    last = bytes[bytes.length - 1]
  }
  return lines + Number(last !== undefined && last !== 10)
}

// Keep the hot subset even if a single scan is bigger than the cache.
function lineCounter() {
  const cache = new Map()
  let nextSweep = 0
  return async path => {
    const info = await lstat(path)
    if (!info.isFile()) return 0
    const { size, mtimeMs, ctimeMs } = info
    const cached = cache.get(path)
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs) {
      cached.used = Date.now()
      return cached.lines
    }
    const lines = await countLines(path, size)
    const now = Date.now()
    if (cache.size >= CACHE_LIMIT && now >= nextSweep) {
      for (const [key, entry] of cache) if (now - entry.used > 120000) cache.delete(key)
      nextSweep = now + 30000
    }
    if (cached || cache.size < CACHE_LIMIT) cache.set(path, { size, mtimeMs, ctimeMs, lines, used: now })
    return lines
  }
}

async function repoStatus({ dir, name }, countFile) {
  let branch, oid, upstream, ahead = null, behind = null, tracked = false
  const files = []
  // -z preserves tabs and newlines in paths. --no-renames avoids a second
  // path record here. The actual diff still honors Git's rename settings.
  await git(dir, [
    'status', '--porcelain=v2', '--branch', '--no-renames',
    '--untracked-files=all', '-z',
  ], '\0', record => {
    if (record.startsWith('# branch.head ')) branch = record.slice(14)
    else if (record.startsWith('# branch.oid ')) oid = record.slice(13)
    else if (record.startsWith('# branch.upstream ')) upstream = record.slice(18)
    else if (record.startsWith('# branch.ab ')) {
      const match = /^\+(\d+) -(\d+)$/.exec(record.slice(12))
      if (match) {
        ahead = Number(match[1])
        behind = Number(match[2])
      }
    }
    else if (record.startsWith('? ')) files.push(record.slice(2))
    else if (!record.startsWith('# ')) tracked = true
  })
  if (!oid || !branch) throw new Error('Missing branch information')
  if (branch === '(detached)') branch = '@' + await git(dir, ['rev-parse', '--short', oid])

  const result = { name, branch, additions: 0, deletions: 0 }
  if (upstream) Object.assign(result, { upstream, ahead, behind })
  if (tracked) {
    // Empty stdin gives the repo's empty-tree ID (including SHA-256 repos).
    // hash-object without -w does not store an object.
    const base = oid === '(initial)' ? await git(dir, ['hash-object', '-t', 'tree', '--stdin']) : oid
    await git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', base, '--'], '\n', line => {
      const match = /^(\d+)\t(\d+)\t/.exec(line)
      if (match) {
        result.additions += Number(match[1])
        result.deletions += Number(match[2])
      } else if (!line.startsWith('-\t-\t')) {
        result.partial = true
      }
    })
  }
  await mapLimit(files, FILE_WORKERS, async file => {
    try {
      const lines = await countFile(join(dir, file))
      result.additions += lines
    } catch (error) {
      if (error.code !== 'ENOENT') result.partial = true
    }
  })
  return result
}

async function hasGitEntry(dir) {
  try {
    await access(join(dir, '.git'))
    return true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

async function discoverRepos(cwd) {
  let root = cwd
  if (!(await hasGitEntry(cwd))) {
    try {
      root = await git(cwd, ['rev-parse', '--show-toplevel'])
    } catch (error) {
      if (error.code !== 128) throw error
      root = null
    }
  }
  if (root) return { kind: 'repo', root, repos: [{ dir: root, name: basename(root) || root }] }

  const entries = await readdir(cwd, { withFileTypes: true })
  const candidates = entries.filter(entry =>
    entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
  const found = await mapLimit(candidates, 16, async ({ name }) => {
    const dir = join(cwd, name)
    try {
      return await hasGitEntry(dir) ? { dir, name } : null
    } catch {
      return null
    }
  })
  return { kind: 'children', root: cwd, repos: found.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name)) }
}

function jsonResponse(status, payload) {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } })
}

/** Resolve as soon as the cwd revision moves or the long-poll wait ends. */
function waitForChange(state, since, waitMs, signal) {
  if (state.stopped || state.revision !== since || waitMs <= 0) return Promise.resolve()
  return new Promise(resolve => {
    let settled = false
    let timer
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      state.waiters.delete(done)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    state.waiters.add(done)
    // The timer belongs to an in-flight request; keep the process alive for it.
    timer = setTimeout(done, waitMs)
    signal?.addEventListener('abort', done, { once: true })
    if (state.stopped || state.revision !== since || signal?.aborted) done()
  })
}

async function snapshot(ctx, request, scan) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'POST only' })
  let body
  try {
    body = await request.json()
  } catch {
    return jsonResponse(400, { ok: false, error: 'invalid JSON' })
  }
  const id = body?.sessionId
  const session = typeof id === 'string' && id && ctx.sessions.get(id)
  if (!session) return jsonResponse(200, { ok: true, repos: [], revision: 0 })

  let cwd
  try {
    cwd = ctx.workingDirectory.get(session)
  } catch {
    // A Session may only have its original working directory.
  }
  cwd ||= session.header?.cwd
  if (!cwd) return jsonResponse(200, { ok: true, repos: [], revision: 0 })
  const force = body?.force === true
  const waitMs = Number.isFinite(body?.wait) ? Math.min(Math.max(0, Math.floor(body.wait)), 300_000) : 0
  const since = Number.isFinite(body?.since) ? body.since : undefined
  try {
    const state = await scan(cwd, force)
    if (waitMs > 0 && !request.signal.aborted) {
      const seen = since === undefined ? state.revision : since
      if (seen === state.revision) await waitForChange(state, seen, waitMs, request.signal)
    }
    return jsonResponse(200, { ok: true, repos: state.repos ?? [], revision: state.revision })
  } catch {
    return jsonResponse(503, { ok: false, error: 'workspace unavailable' })
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const states = new Map()
    const countFile = lineCounter()
    const fetchAttempts = new Map()
    const fetchResults = new Map()
    const inflightFetches = new Map()

    function unavailable(candidate) {
      return { name: candidate.name, branch: '—', additions: null, deletions: null, unavailable: true }
    }

    function withFetchInfo(candidate, repo) {
      if (!repo.upstream) return repo
      const fetched = fetchResults.get(candidate.dir)
      if (fetched?.at != null) repo.fetchedAt = fetched.at
      if (fetched?.failed) repo.fetchFailed = true
      return repo
    }

    async function scanRepo(candidate) {
      try {
        return withFetchInfo(candidate, await repoStatus(candidate, countFile))
      } catch {
        return unavailable(candidate)
      }
    }

    async function scanRepos(discovery) {
      return mapLimit(discovery.repos, MAX_REPOS, scanRepo)
    }

    function startFetch(candidate) {
      let pending = inflightFetches.get(candidate.dir)
      if (!pending) {
        pending = git(candidate.dir, ['fetch', '--no-tags', '--quiet'], '\n', undefined, {
          timeout: FETCH_TIMEOUT_MS,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        })
        inflightFetches.set(candidate.dir, pending)
        const clear = () => {
          if (inflightFetches.get(candidate.dir) === pending) inflightFetches.delete(candidate.dir)
        }
        pending.then(clear, clear)
      }
      return pending
    }

    function finishFetch(candidate, failed) {
      const previous = fetchResults.get(candidate.dir)
      fetchResults.set(candidate.dir, {
        at: failed ? previous?.at ?? null : Date.now(),
        failed,
      })
      // A shared checkout can be listed by more than one workspace state.
      for (const state of [...states.values()]) {
        if (state.stopped) continue
        let dirty = false
        for (const [name, other] of state.meta) {
          if (other.dir === candidate.dir) {
            state.dirty.add(name)
            dirty = true
          }
        }
        if (dirty) void requestSync(state).catch(() => {})
      }
    }

    // Fetch is attempted at most once per interval across all workspaces and
    // never blocks a snapshot: the panel first shows cached tracking refs, then
    // publish() wakes its long poll when the refreshed numbers are ready.
    function kickFetch(state) {
      if (state.stopped || !state.repos) return
      const now = Date.now()
      for (const repo of state.repos) {
        if (!repo.upstream || repo.unavailable) continue
        const candidate = state.meta.get(repo.name)
        if (!candidate || inflightFetches.has(candidate.dir)) continue
        const last = fetchAttempts.get(candidate.dir) ?? 0
        if (now - last < FETCH_INTERVAL_MS) continue
        fetchAttempts.set(candidate.dir, now)
        startFetch(candidate).then(
          () => finishFetch(candidate, false),
          () => finishFetch(candidate, true),
        ).catch(() => {})
      }
    }

    function closeWatcher(state) {
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer)
        state.debounceTimer = null
      }
      const watcher = state.watcher
      state.watcher = null
      state.watchRoot = null
      if (watcher) {
        try { watcher.close() } catch {}
      }
    }

    function scheduleSync(state) {
      if (state.stopped || state.debounceTimer) return
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null
        if (!state.stopped) void requestSync(state).catch(() => {})
      }, WATCH_DEBOUNCE_MS)
      state.debounceTimer.unref?.()
    }

    function onWatchEvent(state, filename) {
      if (state.stopped) return
      const parts = String(filename ?? '').replaceAll('\\', '/').split('/').filter(Boolean)
      let changed = false
      if (parts.length === 0) {
        state.needsDiscovery = true
        changed = true
      } else if (!parts.includes('node_modules')) {
        const gitAt = parts.indexOf('.git')
        // Git object and reflog churn is irrelevant; index/HEAD and the working
        // tree are covered by the same watcher or the periodic audit.
        const noisyGit = gitAt !== -1 && (parts[gitAt + 1] === 'objects' || parts[gitAt + 1] === 'logs')
        if (!noisyGit) {
          if (state.discovery?.kind === 'repo') {
            const repo = state.discovery.repos[0]
            if (repo) state.dirty.add(repo.name)
            changed = true
          } else {
            const name = parts[0]
            if (state.meta.has(name)) {
              state.dirty.add(name)
              // A top-level repo entry changed: it may have been added or removed.
              if (parts.length === 1) state.needsDiscovery = true
              changed = true
            } else {
              state.needsDiscovery = true
              changed = true
            }
          }
        }
      }
      if (changed) scheduleSync(state)
    }

    function ensureWatcher(state) {
      if (state.stopped) return
      const discovery = state.discovery
      if (!discovery || discovery.repos.length === 0) {
        closeWatcher(state)
        return
      }
      if (state.watcher && state.watchRoot === discovery.root) return
      closeWatcher(state)
      try {
        const watcher = watchFs(discovery.root, { recursive: true }, (_event, filename) => {
          onWatchEvent(state, filename)
        })
        watcher.on('error', () => {
          if (state.watcher !== watcher) return
          state.watcher = null
          state.watchRoot = null
          try { watcher.close() } catch {}
          // Without a watcher the next request forces a full scan again.
        })
        watcher.unref?.()
        state.watcher = watcher
        state.watchRoot = discovery.root
      } catch {
        state.watcher = null
        state.watchRoot = null
      }
    }

    function stopState(state) {
      if (state.stopped) return
      state.stopped = true
      closeWatcher(state)
      for (const wake of [...state.waiters]) wake()
      state.waiters.clear()
      if (state.idleTimer) {
        clearTimeout(state.idleTimer)
        state.idleTimer = null
      }
      if (states.get(state.cwd) === state) states.delete(state.cwd)
    }

    function touch(state) {
      state.lastAccess = Date.now()
      if (state.idleTimer) clearTimeout(state.idleTimer)
      state.idleTimer = setTimeout(() => {
        state.idleTimer = null
        if (state.waiters.size > 0) {
          touch(state)
          return
        }
        stopState(state)
      }, WATCH_IDLE_MS)
      state.idleTimer.unref?.()
    }

    function publish(state) {
      const signature = JSON.stringify(state.repos)
      if (signature === state.signature) return
      state.signature = signature
      state.revision += 1
      for (const wake of [...state.waiters]) wake()
    }

    async function syncLoop(state) {
      while (!state.stopped) {
        if (state.repos === null || state.force || state.needsDiscovery) {
          // Consume the request before awaiting so events arriving during the
          // scan schedule another pass instead of being forgotten.
          state.force = false
          state.needsDiscovery = false
          state.dirty.clear()
          state.inflightFull = true
          let discovery
          let repos
          try {
            discovery = await discoverRepos(state.cwd)
            repos = await scanRepos(discovery)
          } catch (error) {
            state.inflightFull = false
            state.needsDiscovery = true
            state.force = true
            throw error
          }
          state.discovery = discovery
          state.meta = new Map(discovery.repos.map(candidate => [candidate.name, candidate]))
          state.repos = repos
          state.lastFullAt = Date.now()
          state.inflightFull = false
          publish(state)
          ensureWatcher(state)
          continue
        }
        if (state.dirty.size === 0 || state.repos === null) break
        const names = [...state.dirty]
        state.dirty.clear()
        await mapLimit(names, MAX_REPOS, async name => {
          const candidate = state.meta.get(name)
          const index = state.repos.findIndex(repo => repo.name === name)
          if (!candidate || index === -1) {
            state.needsDiscovery = true
            return
          }
          try {
            state.repos[index] = await scanRepo(candidate)
          } catch {
            state.repos[index] = unavailable(candidate)
          }
        })
        publish(state)
      }
      return state
    }

    function requestSync(state) {
      if (!state.syncPromise) {
        state.syncPromise = syncLoop(state).finally(() => { state.syncPromise = null })
      }
      return state.syncPromise
    }

    function scan(cwd, force = false) {
      let state = states.get(cwd)
      if (!state) {
        state = {
          cwd,
          repos: null,
          discovery: null,
          meta: new Map(),
          dirty: new Set(),
          needsDiscovery: false,
          force: false,
          lastFullAt: 0,
          syncPromise: null,
          watcher: null,
          watchRoot: null,
          debounceTimer: null,
          idleTimer: null,
          lastAccess: 0,
          stopped: false,
          inflightFull: false,
          revision: 0,
          signature: '',
          waiters: new Set(),
        }
        states.set(cwd, state)
      }
      touch(state)
      // Concurrent requests share the scan that is already running. While a
      // full scan is in flight a forced request is already covered by it.
      const covered = state.syncPromise !== null && state.inflightFull
      if (!covered && (force || state.repos === null || !state.watcher || Date.now() - state.lastFullAt >= AUDIT_INTERVAL_MS)) {
        state.force = true
      }
      return requestSync(state).then(result => {
        kickFetch(state)
        return result
      })
    }

    const dispose = ctx.connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => snapshot(ctx, request, scan),
    })
    return () => {
      for (const state of [...states.values()]) stopState(state)
      void dispose()
    }
  }, 'multi-repo-git-bar: snapshot route')
}
