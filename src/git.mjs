import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

export const HISTORY_PAGE = 150
export const HISTORY_LIMIT = 900
const FILE_LIMIT = 400
const PATCH_BYTES = 480_000
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=dirty']

export function localEnv() {
  const env = { ...process.env }
  const absolute = (env.PATH || '').split(path.delimiter).filter((dir) => path.isAbsolute(dir))
  env.PATH = absolute.length ? absolute.join(path.delimiter) : (process.platform === 'win32' ? '' : '/usr/bin:/bin')
  return env
}

function gitEnv() {
  const env = localEnv()
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key]
  return {
    ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1'
  }
}

export function run(executable, args, options) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { shell: false, windowsHide: true, encoding: 'utf8', timeout: 9000, ...options }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }))
      else resolve(stdout)
    })
  })
}

async function git(cwd, args, { signal, config = [], ok = [], maxBuffer = 12 * 1024 * 1024, truncate = false } = {}) {
  try {
    const text = await run(gitExecutable, [
      '--no-pager', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
      ...config.flatMap((entry) => ['-c', entry]), ...args
    ], { cwd, env: gitEnv(), signal, maxBuffer })
    return truncate ? { text, truncated: false } : text
  } catch (error) {
    if (ok.includes(error.code)) return truncate ? { text: error.stdout, truncated: false } : error.stdout
    if (truncate && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { text: error.stdout.slice(0, error.stdout.lastIndexOf('\n') + 1), truncated: true }
    }
    if (error.code === 'ABORT_ERR') throw error
    const reason = error.stderr?.trim().split('\n')[0]?.slice(0, 300)
    throw new Error(reason || (error.code === 'ENOENT' ? 'Git or the workspace directory is unavailable.' : `Git ${args[0]} did not finish.`))
  }
}

const singleLine = (text) => text.replace(/\r?\n$/, '')
const fields = (text) => text ? text.replace(/\0$/, '').split('\0') : []
const gitExecutable = process.platform === 'darwin' ? '/usr/bin/git' : 'git'

export async function commonDirectory(root, signal) {
  return realpath(path.resolve(root, singleLine(await git(root, ['rev-parse', '--git-common-dir'], { signal }))))
}

export async function fetchRepository(root, signal) {
  const remotes = await git(root, ['remote'], { signal })
  if (!remotes.trim()) return { state: 'no-remote' }
  const env = gitEnv()
  env.GIT_ALLOW_PROTOCOL = 'file:git:http:https:ssh'
  delete env.GIT_ASKPASS
  delete env.SSH_ASKPASS
  env.SSH_ASKPASS_REQUIRE = 'never'
  env.GCM_INTERACTIVE = 'never'
  env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
  try {
    await run(gitExecutable, ['--no-pager', '-c', 'core.askPass=', '-c', 'core.hooksPath=/dev/null', '-c', 'fetch.all=false',
      'fetch', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--'],
    { cwd: root, env, signal, maxBuffer: 1024 * 1024, timeout: 45_000 })
    return { state: 'fetched' }
  } catch (error) {
    if (signal?.aborted) throw error
    // Git's stderr can contain a credential-bearing remote URL.
    if (error.killed) throw new Error('Git fetch timed out. Check the remote and try again.')
    throw new Error('Git fetch failed. Check the remote and its credentials, then try again.')
  }
}

export async function repositoryRoot(cwd, signal) {
  try {
    return singleLine(await git(cwd, ['rev-parse', '--show-toplevel'], { signal }))
  } catch (error) {
    if (/not a git repository|must be run in a work tree/.test(error.message)) return null
    throw error
  }
}

async function workingConfig(root, signal) {
  // Git status and worktree diffs can invoke a repository's clean or long-running process filter.
  const keys = await git(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'], { signal, ok: [1] })
  return [...new Set(fields(keys))].map((key) => `${key}=${key.endsWith('.required') ? 'false' : ''}`)
}

async function workingStatus(root, config, signal) {
  const records = fields(await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty'], { signal, config }))
  return { count: records.length, untracked: records.filter((record) => record.startsWith('?? ')).map((record) => record.slice(3)) }
}

function refsByCommit(raw, remotes) {
  const result = new Map()
  for (const line of raw.split('\n').filter(Boolean)) {
    const [object, peeled, ref, symref] = line.split('\0')
    if (symref) continue
    const parts = [['refs/heads/', 'local'], ['refs/tags/', 'tag'], ...(remotes ? [['refs/remotes/', 'remote']] : [])]
    const info = parts.find(([prefix]) => ref.startsWith(prefix))
    if (!info) continue
    const [prefix, kind] = info
    const id = peeled || object
    if (!result.has(id)) result.set(id, [])
    result.get(id).push({ kind, name: ref.slice(prefix.length) })
  }
  return result
}

export async function readGraph(root, { scope, remotes, limit }, signal) {
  const config = await workingConfig(root, signal)
  const [commit, symbolic, status, refs] = await Promise.all([
    git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { signal, ok: [1] }),
    git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, ok: [1] }),
    workingStatus(root, config, signal),
    git(root, ['for-each-ref', '--format=%(objectname)%00%(*objectname)%00%(refname)%00%(symref)', 'refs/heads/', 'refs/tags/', 'refs/remotes/'], { signal })
  ])
  const head = commit.trim() || null
  const branch = symbolic.trim() || null
  const byId = refsByCommit(refs, remotes)
  const revisions = scope === 'current' ? (head ? [head] : []) : ['--branches', '--tags', ...(remotes ? ['--remotes'] : []), ...(head ? [head] : [])]
  const history = revisions.length ? await git(root, ['log', '--date-order', '--no-decorate', '--no-show-signature', '--no-notes', '-z',
    '--format=%H%x00%P%x00%s%x00%aI', `--max-count=${limit + 1}`, ...revisions, '--'], { signal }) : ''
  const records = fields(history)
  const commits = []
  let budget = 800_000
  for (let i = 0; i + 3 < records.length && commits.length < limit; i += 4) {
    const [hash, parents, subject, date] = records.slice(i, i + 4)
    const allRefs = byId.get(hash) || []
    const row = { hash, parents: parents ? parents.split(' ') : [], subject: subject.slice(0, 300), date, refs: allRefs.slice(0, 24), extraRefs: Math.max(0, allRefs.length - 24) }
    budget -= Buffer.byteLength(JSON.stringify(row))
    if (budget < 0) break
    commits.push(row)
  }
  return { head, branch, changes: status.count, commits, more: records.length / 4 > commits.length && commits.length === limit && limit < HISTORY_LIMIT,
    limited: records.length / 4 > commits.length && (commits.length < limit || limit >= HISTORY_LIMIT) }
}

export function oid(value) {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) throw new Error('Expected a full Git commit ID.')
  return value
}

export function filePath(value) {
  if (typeof value !== 'string' || path.isAbsolute(value) || value.includes('\0') ||
      (process.platform === 'win32' && /[\\:]/.test(value)) ||
      value.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Expected a file path inside the workspace.')
  }
  return value
}

export function isInside(root, target) {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export async function readCommit(root, value, signal) {
  const hash = oid(value)
  const raw = await git(root, ['show', '--no-patch', '--no-show-signature', '--no-notes', '--no-decorate',
    '--format=format:%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b', `${hash}^{commit}`, '--'], { signal })
  const [resolved, parents, author, email, date, subject, ...body] = raw.split('\0')
  if (resolved !== hash) throw new Error('The selected ID is not a commit.')
  return { hash, parents: parents ? parents.split(' ') : [], author, email, date, subject: subject.slice(0, 1_000), body: body.join('\0').slice(0, 12_000).trimEnd() }
}

async function range(root, target, signal) {
  if (target?.kind === 'commit') {
    const commit = await readCommit(root, target.hash, signal)
    const parent = target.parent ?? commit.parents[0] ?? null
    if (parent !== null && !commit.parents.includes(parent)) throw new Error('The selected base is not a parent of this commit.')
    return { commit, parent, command: parent ? ['diff', parent, commit.hash] : ['diff-tree', '--root', '-r', '--no-commit-id', commit.hash] }
  }
  if (target?.kind === 'compare') {
    const [base, head] = await Promise.all([readCommit(root, target.base, signal), readCommit(root, target.head, signal)])
    return { base, head, command: ['diff', base.hash, head.hash] }
  }
  throw new Error('Select a commit or two commits to compare.')
}

function parseStats(raw) {
  const data = fields(raw)
  const counts = new Map()
  for (let i = 0; i < data.length; i++) {
    const [, add, del, name] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(data[i]) || []
    if (!add) continue
    const file = name || data[i += 2]
    counts.set(file, { add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del) })
  }
  return counts
}

function parseNames(raw) {
  const data = fields(raw)
  const files = []
  for (let i = 0; i < data.length;) {
    const status = data[i++][0]
    const oldPath = status === 'R' || status === 'C' ? data[i++] : null
    const path = data[i++]
    files.push({ status, path, oldPath })
  }
  return files
}

async function fileStats(root, command, signal, config = []) {
  const [names, stats] = await Promise.all(['--name-status', '--numstat'].map((format) =>
    git(root, [...command, ...diffOptions, '--find-renames', format, '-z', '--'], { signal, config })))
  const counts = parseStats(stats)
  return parseNames(names).map((file) => ({ ...file, ...(counts.get(file.path) || { add: null, del: null }) }))
}

async function untrackedDiff(root, relative, args, options) {
  const absolute = path.resolve(root, filePath(relative))
  const [canonicalRoot, parent] = await Promise.all([realpath(root), realpath(path.dirname(absolute))])
  if (parent !== canonicalRoot && !isInside(canonicalRoot, parent)) throw new Error('The file is outside the workspace.')
  const entry = await lstat(absolute)
  if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('The path is not a file.')
  return git(root, ['diff', '--no-index', ...diffOptions, ...args, '--', process.platform === 'win32' ? 'NUL' : '/dev/null', `./${relative}`], { ...options, ok: [1] })
}

function listGroup(name, files, total = files.length) {
  return { name, count: total, files: files.slice(0, FILE_LIMIT),
    add: files.reduce((sum, file) => sum + (file.add ?? 0), 0), del: files.reduce((sum, file) => sum + (file.del ?? 0), 0) }
}

export async function readDetails(root, target, signal) {
  if (target?.kind === 'working') {
    const config = await workingConfig(root, signal)
    const [staged, unstaged, status] = await Promise.all([
      fileStats(root, ['diff', '--cached'], signal, config), fileStats(root, ['diff'], signal, config), workingStatus(root, config, signal)
    ])
    const untracked = []
    // Keep the number of subprocesses bounded even when an untracked directory has many files.
    const statLimit = 64
    for (let i = 0; i < Math.min(status.untracked.length, statLimit); i += 8) {
      const batch = await Promise.all(status.untracked.slice(i, i + 8).map(async (file) => {
        try {
          const raw = await untrackedDiff(root, file, ['--numstat', '-z'], { signal, config })
          return { path: file, oldPath: null, status: 'A', ...([...parseStats(raw).values()][0] || { add: 0, del: 0 }) }
        } catch (error) {
          if (signal?.aborted) throw error
          return { path: file, oldPath: null, status: 'A', add: null, del: null }
        }
      }))
      untracked.push(...batch)
    }
    untracked.push(...status.untracked.slice(statLimit, FILE_LIMIT).map((file) => ({ path: file, oldPath: null, status: 'A', add: null, del: null })))
    return { groups: [listGroup('staged', staged), listGroup('unstaged', unstaged), listGroup('untracked', untracked, status.untracked.length)],
      total: new Set([...staged.map((file) => file.path), ...unstaged.map((file) => file.path), ...status.untracked]).size,
      partialStats: status.untracked.length > statLimit }
  }
  const { command, ...details } = await range(root, target, signal)
  const files = await fileStats(root, command, signal)
  return { ...details, total: files.length, groups: [listGroup('historical', files)] }
}

export async function readPatch(root, target, group, file, oldFile, signal) {
  const relative = filePath(file)
  const paths = oldFile ? [filePath(oldFile), relative] : [relative]
  const opts = { signal, maxBuffer: PATCH_BYTES, truncate: true }
  const format = ['--patch', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3']
  if (target?.kind === 'working') {
    const config = await workingConfig(root, signal)
    if (group === 'untracked') {
      const { untracked } = await workingStatus(root, config, signal)
      if (!untracked.includes(relative)) throw new Error('The file is no longer untracked.')
      return untrackedDiff(root, relative, format, { ...opts, config })
    }
    if (group !== 'staged' && group !== 'unstaged') throw new Error('Select a working-tree change.')
    return git(root, ['diff', ...(group === 'staged' ? ['--cached'] : []), ...diffOptions, ...format, '--', ...paths], { ...opts, config })
  }
  const { command } = await range(root, target, signal)
  return git(root, [...command, ...diffOptions, ...format, '--', ...paths], opts)
}
