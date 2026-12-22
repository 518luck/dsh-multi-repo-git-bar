/** Read-only Git snapshots for the current DSH Session. */
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { access, lstat, readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

export const name = 'multi-repo-git-bar'
export const inject = ['connection', 'sessions', 'workingDirectory']

const ROUTE = '/api/multi-repo-git-bar'
const GIT_TIMEOUT_MS = 5000
const MAX_REPOS = 8
const FILE_WORKERS = 8
const CACHE_LIMIT = 16384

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
function git(dir, args, separator = '\n', consume) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-optional-locks', '-C', dir, ...args], {
      timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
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
  let branch, oid, tracked = false
  const files = []
  // -z preserves tabs and newlines in paths. --no-renames avoids a second
  // path record here. The actual diff still honors Git's rename settings.
  await git(dir, [
    'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--no-renames',
    '--untracked-files=all', '-z',
  ], '\0', record => {
    if (record.startsWith('# branch.head ')) branch = record.slice(14)
    else if (record.startsWith('# branch.oid ')) oid = record.slice(13)
    else if (record.startsWith('? ')) files.push(record.slice(2))
    else if (!record.startsWith('# ')) tracked = true
  })
  if (!oid || !branch) throw new Error('Missing branch information')
  if (branch === '(detached)') branch = '@' + await git(dir, ['rev-parse', '--short', oid])

  const result = { name, branch, additions: 0, deletions: 0 }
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
  if (root) return [{ dir: root, name: basename(root) || root }]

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
  return found.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name))
}

function jsonResponse(status, payload) {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } })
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
  if (!session) return jsonResponse(200, { ok: true, repos: [] })

  let cwd
  try {
    cwd = ctx.workingDirectory.get(session)
  } catch {
    // A Session may only have its original working directory.
  }
  cwd ||= session.header?.cwd
  if (!cwd) return jsonResponse(200, { ok: true, repos: [] })
  try {
    return jsonResponse(200, { ok: true, repos: await scan(cwd) })
  } catch {
    return jsonResponse(503, { ok: false, error: 'workspace unavailable' })
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const pending = new Map()
    const countFile = lineCounter()
    async function readWorkspace(cwd) {
      return mapLimit(await discoverRepos(cwd), MAX_REPOS, async candidate => {
        try {
          return await repoStatus(candidate, countFile)
        } catch {
          return { name: candidate.name, branch: '—', additions: null, deletions: null, unavailable: true }
        }
      })
    }
    function scan(cwd) {
      if (!pending.has(cwd)) {
        pending.set(cwd, readWorkspace(cwd).finally(() => pending.delete(cwd)))
      }
      return pending.get(cwd)
    }
    const dispose = ctx.connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => snapshot(ctx, request, scan),
    })
    return () => { void dispose() }
  }, 'multi-repo-git-bar: snapshot route')
}
