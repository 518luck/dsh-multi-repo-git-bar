/**
 * Host half of dsh-multi-repo-git-bar.
 *
 * One read-only, session-scoped endpoint: return the current branch and the
 * uncommitted line totals of every repository directly under the Session's
 * workspace directory. Nothing is written to any repository.
 */
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { promisify } from 'node:util'
import { readdir, stat, access } from 'node:fs/promises'
import { basename, join } from 'node:path'

const execFileAsync = promisify(execFile)

export const name = 'multi-repo-git-bar'
export const inject = ['connection', 'sessions', 'workingDirectory']

const ROUTE = '/api/multi-repo-git-bar'
const GIT_TIMEOUT_MS = 5000

/** Untracked-file line counts, reused across polls until the file's size or mtime changes. */
const untrackedCache = new Map()

async function runGit(dir, args) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
    return stdout
  } catch {
    return null
  }
}

function emptyStats() {
  return { additions: 0, deletions: 0 }
}

function addNumstat(summary, text) {
  if (!text) return
  for (const line of text.split('\n')) {
    if (!line) continue
    const [added, deleted] = line.split('\t')
    if (added === '-' || deleted === '-') continue
    const a = Number(added)
    const d = Number(deleted)
    if (Number.isFinite(a)) summary.additions += a
    if (Number.isFinite(d)) summary.deletions += d
  }
}

/** Count newline-delimited lines without loading a large file into memory; null for binary. */
async function countLines(file) {
  let lines = 0
  let lastByte = -1
  for await (const chunk of createReadStream(file, { highWaterMark: 64 * 1024 })) {
    if (chunk.includes(0)) return null
    let at = -1
    while ((at = chunk.indexOf(10, at + 1)) !== -1) lines += 1
    lastByte = chunk[chunk.length - 1]
  }
  if (lastByte !== -1 && lastByte !== 10) lines += 1
  return lines
}

/** Count lines in untracked text files, the same way `git diff --numstat` counts new files. */
async function countUntracked(repoDir, summary) {
  const output = await runGit(repoDir, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (!output) return
  for (const relative of output.split('\0').filter(Boolean)) {
    let full
    try {
      full = join(repoDir, relative)
      const info = await stat(full)
      if (!info.isFile()) continue
      const cached = untrackedCache.get(full)
      let lines = cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs ? cached.lines : undefined
      if (lines === undefined) {
        lines = await countLines(full)
        untrackedCache.set(full, { size: info.size, mtimeMs: info.mtimeMs, lines })
      }
      if (lines !== null) summary.additions += lines
    } catch {
      // A file that vanished or is unreadable between listing and reading is ignored.
      if (full) untrackedCache.delete(full)
    }
  }
  if (untrackedCache.size > 5000) untrackedCache.clear()
}

async function readBranch(repoDir) {
  const symbolic = await runGit(repoDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (symbolic && symbolic.trim()) return symbolic.trim()
  const detached = await runGit(repoDir, ['rev-parse', '--short', 'HEAD'])
  return detached && detached.trim() ? `@${detached.trim()}` : '—'
}

async function repoStatus(repoDir, repoName) {
  const [branch, numstat] = await Promise.all([
    readBranch(repoDir),
    runGit(repoDir, ['diff', '--numstat', 'HEAD']),
  ])
  const summary = emptyStats()
  if (numstat !== null) addNumstat(summary, numstat)
  else {
    // A repository without an initial commit has no HEAD yet.
    addNumstat(summary, await runGit(repoDir, ['diff', '--cached', '--numstat']))
  }
  await countUntracked(repoDir, summary)
  return { name: repoName, branch, ...summary }
}

async function hasGitEntry(dir) {
  try {
    await access(join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

/** The workspace itself when it is a checkout, otherwise its direct child checkouts. */
async function discoverRepos(cwd) {
  const root = await runGit(cwd, ['rev-parse', '--show-toplevel'])
  if (root && root.trim()) {
    const resolved = root.trim()
    return [{ dir: resolved, name: basename(resolved) || resolved }]
  }

  const found = []
  let entries
  try {
    entries = await readdir(cwd, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const child = join(cwd, entry.name)
    if (await hasGitEntry(child)) found.push({ dir: child, name: entry.name })
  }
  found.sort((left, right) => left.name.localeCompare(right.name))
  return found
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function snapshot(ctx, request) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'POST only' })
  let body
  try {
    body = await request.json()
  } catch {
    return jsonResponse(400, { ok: false, error: 'invalid JSON' })
  }
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId : ''
  const session = sessionId ? ctx.sessions.get(sessionId) : undefined
  if (!session) return jsonResponse(200, { ok: true, repos: [] })

  let cwd
  try {
    cwd = ctx.workingDirectory.get(session)
  } catch {
    cwd = undefined
  }
  if (!cwd) cwd = session.header && session.header.cwd
  if (!cwd) return jsonResponse(200, { ok: true, repos: [] })

  const candidates = await discoverRepos(cwd)
  const repos = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        return await repoStatus(candidate.dir, candidate.name)
      } catch {
        // A broken or disappearing checkout is left out; other repositories still show.
        return null
      }
    }),
  )
  return jsonResponse(200, { ok: true, repos: repos.filter(Boolean) })
}

export function apply(ctx) {
  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => snapshot(ctx, request),
    })
    return () => {
      void dispose()
    }
  }, 'multi-repo-git-bar: snapshot route')
}
