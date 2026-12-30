import { access, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { commonDirectory, fetchRepository, filePath, HISTORY_LIMIT, HISTORY_PAGE, isInside, localEnv, readDetails, readGraph, readPatch, repositoryRoot, run } from './git.mjs'

function supportedLocal(workspace) {
  return (workspace.hostId === 'local' || (workspace.hostId === null && workspace.kind === 'folder')) &&
    path.isAbsolute(workspace.path) && !/^[\\/]{2}/.test(workspace.path)
}

async function sources(orca, signal) {
  const [context, { workspaces }, { projects }] = await Promise.all([
    orca.host.call('workspace.readContext', {}, { signal }),
    orca.host.call('workspace.list', {}, { signal }),
    orca.host.call('project.list', {}, { signal })
  ])
  const localProjects = new Map(projects.filter((row) => row.kind === 'git' && row.hostId === 'local').map((row) => [row.id, row]))
  const worktrees = workspaces.filter((row) => row.kind === 'worktree' && supportedLocal(row) && localProjects.has(row.projectId))
  const counts = new Map()
  for (const { projectId } of worktrees) counts.set(projectId, (counts.get(projectId) || 0) + 1)
  const choices = worktrees.map((workspace) => {
    const project = localProjects.get(workspace.projectId)
    const label = counts.get(project.id) > 1 ? `${project.name} · ${workspace.name}` : project.name
    return { workspace, label }
  })
  const labels = new Map()
  for (const { label } of choices) labels.set(label, (labels.get(label) || 0) + 1)
  for (const choice of choices) if (labels.get(choice.label) > 1) choice.label += ` · ${choice.workspace.path}`
  choices.sort((a, b) => a.label.localeCompare(b.label))
  return { workspaces, choices, context }
}

async function repository(source, pin, signal) {
  const focusedId = source.context?.workspaceId ?? null
  const workspaceId = pin?.id ?? focusedId
  if (!workspaceId) return { state: 'no-workspace' }
  const choice = source.choices.find(({ workspace }) => workspace.id === workspaceId)
  const workspace = pin ? choice?.workspace : source.workspaces.find(({ id }) => id === workspaceId)
  if (!workspace) return { state: 'workspace-unavailable' }
  if (!supportedLocal(workspace)) return { state: 'remote' }
  const cwd = await realpath(workspace.path)
  const root = await repositoryRoot(cwd, signal)
  if (!root || (pin && path.relative(cwd, root) !== '')) return { state: 'not-git' }
  return { state: 'ready', workspace, cwd, root, focused: workspaceId === focusedId }
}

async function workspaceFile(repo, file, allowMissing) {
  const absolute = path.resolve(repo.root, filePath(file))
  if (!isInside(repo.cwd, absolute)) throw new Error('The file is outside the selected Orca workspace.')
  let candidate = absolute
  for (;;) {
    try {
      const real = await realpath(candidate)
      if (real !== repo.cwd && !isInside(repo.cwd, real)) throw new Error('The file points outside the selected workspace.')
      break
    } catch (error) {
      if (!allowMissing || error.code !== 'ENOENT' || candidate === repo.cwd) throw error
      candidate = path.dirname(candidate)
    }
  }
  if (!allowMissing && !(await stat(absolute)).isFile()) throw new Error('There is no current file to open in the editor.')
  return { absolute, relative: path.relative(repo.cwd, absolute).split(path.sep).join('/') }
}

async function orcaExecutable(env) {
  const name = process.platform === 'win32' ? 'orca.exe' : 'orca'
  const candidates = [env.ORCA_CLI_COMMAND, process.resourcesPath && path.join(process.resourcesPath, 'bin', name),
    ...(process.platform === 'darwin' ? ['/Applications/Orca.app/Contents/Resources/bin/orca'] : []),
    ...(env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, name))]
  for (const candidate of new Set(candidates)) {
    if (candidate && path.isAbsolute(candidate)) {
      try { await access(candidate, constants.X_OK); return candidate } catch { /* Try the next local executable. */ }
    }
  }
  return null
}

async function openFocusedTab(repo, command, target, options, signal) {
  const env = localEnv()
  delete env.ORCA_PAIRING_CODE
  delete env.ORCA_ENVIRONMENT
  const cli = await orcaExecutable(env)
  if (!cli) return false
  const selector = /^(folder|identity):/.test(repo.workspace.id) ? repo.workspace.id : `path:${repo.workspace.path}`
  const args = ['file', command, '--path', target.absolute, '--worktree', selector, '--environment', 'local', '--focus', '--json', ...options]
  try {
    const output = JSON.parse(await run(cli, args, { cwd: repo.cwd, env, signal, maxBuffer: 64 * 1024, timeout: 5000 }))
    return output.ok === true && output.result?.opened === true
  } catch (error) {
    if (signal?.aborted) throw error
    return false
  }
}

async function openNativeDiff(repo, group, file, signal) {
  if (!['staged', 'unstaged', 'untracked'].includes(group)) throw new Error('Select a working-tree change.')
  filePath(file)
  let target
  try { target = await workspaceFile(repo, file, group !== 'untracked') } catch { return false }
  return openFocusedTab(repo, 'diff', target, group === 'staged' ? ['--staged'] : [], signal)
}

export default function activate(orca) {
  // Keep the pin across panel remounts without requesting persistent storage access.
  let pin = null, selection = 0
  const fetching = new Set()

  async function requiredRepository(input, signal) {
    if (typeof input?.workspaceId !== 'string') throw new Error('Select a workspace first.')
    const activePin = pin
    const source = await sources(orca, signal)
    if ((activePin?.id ?? source.context?.workspaceId) !== input.workspaceId || activePin !== pin) {
      throw new Error('The selected workspace changed. Select the item again.')
    }
    const result = await repository(source, activePin, signal)
    if (activePin !== pin) throw new Error('The selected workspace changed. Select the item again.')
    if (result.state !== 'ready') throw new Error('The selected workspace is not an available local Git worktree.')
    return result
  }

  orca.panels.handle('git.select', async (input, { signal }) => {
    signal?.throwIfAborted()
    const version = ++selection
    const id = input?.workspaceId
    if (id === null) { pin = null; return null }
    if (typeof id !== 'string') throw new Error('Select a registered local Git project.')
    const { choices } = await sources(orca, signal)
    const choice = choices.find(({ workspace }) => workspace.id === id)
    if (!choice) throw new Error('Select a registered local Git project.')
    signal?.throwIfAborted()
    if (version !== selection) throw new Error('A newer project selection was made.')
    pin = { id, label: choice.label }
    return pin
  })

  orca.panels.handle('git.snapshot', async (input, { signal }) => {
    const activePin = pin
    const source = await sources(orca, signal)
    const focusedId = source.context?.workspaceId ?? null
    const workspaceId = activePin?.id ?? focusedId
    const projects = source.choices.map(({ workspace, label }) => ({ id: workspace.id, label }))
    const focusName = projects.find(({ id }) => id === focusedId)?.label ?? source.context?.displayName
    const context = { workspaceId, pin: activePin, focusedId, focusName, projects }
    try {
      const repo = await repository(source, activePin, signal)
      if (repo.state !== 'ready') return { ...context, state: repo.state }
      const limit = input?.workspaceId === workspaceId && Number.isSafeInteger(input.limit)
        ? Math.max(HISTORY_PAGE, Math.min(input.limit, HISTORY_LIMIT)) : HISTORY_PAGE
      const graph = await readGraph(repo.root, { scope: input?.scope === 'current' ? 'current' : 'all', remotes: input?.remotes !== false, limit }, signal)
      return { ...context, state: 'ready', ...graph }
    } catch (error) {
      if (signal?.aborted) throw error
      return { ...context, state: 'error', message: error.message }
    }
  })

  orca.panels.handle('git.details', async (input, { signal }) => {
    const repo = await requiredRepository(input, signal)
    const details = await readDetails(repo.root, input.target, signal)
    let budget = 730_000
    for (const group of details.groups) group.files = group.files.filter((file) => {
      budget -= Buffer.byteLength(JSON.stringify(file))
      return budget > 0
    })
    return details
  })

  orca.panels.handle('git.fetch', async (input, { signal }) => {
    const version = selection
    const repo = await requiredRepository(input, signal)
    const directory = await commonDirectory(repo.root, signal)
    signal?.throwIfAborted()
    if (version !== selection) throw new Error('The selected workspace changed. Select the item again.')
    if (fetching.has(directory)) return { state: 'fetching' }
    fetching.add(directory)
    try { return await fetchRepository(repo.root, signal) } finally { fetching.delete(directory) }
  })

  orca.panels.handle('git.diff', async (input, { signal }) => {
    const repo = await requiredRepository(input, signal)
    if (input.target?.kind === 'working' && await openNativeDiff(repo, input.group, input.path, signal)) {
      return { native: true }
    }
    const patch = await readPatch(repo.root, input.target, input.group, input.path, input.oldPath, signal)
    return { native: false, ...patch }
  })

  orca.panels.handle('git.open', async (input, { signal }) => {
    const repo = await requiredRepository(input, signal)
    let target
    try { target = await workspaceFile(repo, input.path, false) } catch (error) {
      if (error.code === 'ENOENT') {
        if (input.allowMissing === true) return { missing: true }
        throw new Error('This file does not exist in the current working tree.')
      }
      throw error
    }
    signal?.throwIfAborted()
    if (repo.focused) return orca.host.call('editor.open', { workspaceId: repo.workspace.id, path: target.relative }, { signal })
    if (await openFocusedTab(repo, 'open', target, [], signal)) return { opened: true }
    throw new Error('Orca could not show the file in the selected workspace. Open that workspace and try again.')
  })
}
