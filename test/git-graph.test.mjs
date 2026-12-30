import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { readFile, chmod, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { mockHost, mountWorker } from 'orca/testing'
import { filePath, readDetails, readGraph, readPatch, repositoryRoot } from '../src/git.mjs'
import { layoutLanes } from '../src/lanes.mjs'
import * as main from '../src/worker.mjs'
import { makeRepository } from './repository.mjs'

let repo
const all = { scope: 'all', remotes: true, limit: 150 }
const historical = (hash, parent) => ({ kind: 'commit', hash, parent })
const work = { kind: 'working' }
const unusual = '--draft [notes]\n새.txt'
before(async () => { repo = await makeRepository() })
after(async () => { await repo?.cleanup() })

test('real history scopes, remote refs, tags, HEAD and merge lanes', async () => {
  const graph = await readGraph(repo.root, all)
  assert.equal(graph.head, repo.release)
  assert.equal(graph.branch, 'main')
  assert.equal(graph.changes, 3)
  assert.deepEqual(graph.commits.find((row) => row.hash === repo.merge).parents, [repo.main, repo.featureHead])
  assert.ok(graph.commits.find((row) => row.hash === repo.feature).refs.some((ref) => ref.kind === 'tag' && ref.name === 'v1.1.0'))
  assert.deepEqual(graph.commits.find((row) => row.hash === repo.merge).refs, [{ kind: 'remote', name: 'origin/main' }])
  assert.ok(graph.commits.some((row) => row.hash === repo.remote))
  assert.ok(!(await readGraph(repo.root, { ...all, remotes: false })).commits.some((row) => row.hash === repo.remote))
  assert.ok(!(await readGraph(repo.root, { ...all, scope: 'current' })).commits.some((row) => row.hash === repo.remote))
  assert.equal((await readGraph(repo.root, { ...all, limit: 3 })).more, true)
  const rows = [{ hash: 'working', parents: [graph.head], dashed: true }, ...graph.commits]
  const layout = layoutLanes(rows)
  assert.ok(layout.width >= 2)
  assert.ok(layout.rows[0].segments.some((segment) => segment[5]))
  assert.ok(layout.rows[rows.findIndex((row) => row.hash === repo.merge)].segments.some(([from, , to]) => from !== to))
})

test('root, historical merge parents and comparisons read exact Git trees', async () => {
  const root = await readDetails(repo.root, historical(repo.first))
  assert.equal(root.total, 2)
  assert.ok(root.groups[0].files.every((file) => file.status === 'A'))
  const firstParent = await readDetails(repo.root, historical(repo.merge))
  const secondParent = await readDetails(repo.root, historical(repo.merge, repo.featureHead))
  assert.equal(firstParent.parent, repo.main)
  assert.deepEqual(firstParent.groups[0].files.map((file) => [file.path, file.status, file.add]), [['src/search.ts', 'A', 2]])
  assert.deepEqual(secondParent.groups[0].files.map((file) => file.path), ['overview.md'])
  const patch = await readPatch(repo.root, historical(repo.release), 'historical', 'src/search.ts')
  assert.match(patch.text, /-export const query = "new";/)
  assert.match(patch.text, /\+export const query = "release";/)
  assert.doesNotMatch(patch.text, /staged|worktree/)
  const target = { kind: 'compare', base: repo.feature, head: repo.release }
  const comparison = await readPatch(repo.root, target, 'historical', 'src/search.ts')
  assert.match(comparison.text, /-export const query = "old";/)
  assert.match(comparison.text, /\+export const query = "release";/)
  const deleted = (await readDetails(repo.root, historical(repo.release))).groups[0].files.find((file) => file.path === 'legacy.txt')
  assert.deepEqual(deleted, { status: 'D', path: 'legacy.txt', oldPath: null, add: 0, del: 1 })
  await assert.rejects(readDetails(repo.root, historical(repo.merge, repo.first)), /not a parent/)
})

test('staged and unstaged patches differ; unusual paths are literal and index bytes do not change', async () => {
  const index = join(repo.root, '.git', 'index')
  const before = await readFile(index)
  const details = await readDetails(repo.root, work)
  assert.equal(details.total, 3)
  const [staged, unstaged, untracked] = details.groups
  assert.deepEqual(staged.files.map((file) => file.path), ['src/search.ts'])
  assert.deepEqual(unstaged.files.map((file) => file.path), ['overview.md', 'src/search.ts'])
  assert.deepEqual(untracked.files, [{ status: 'A', path: unusual, oldPath: null, add: 2, del: 0 }])
  const stagedDiff = await readPatch(repo.root, work, 'staged', 'src/search.ts')
  const unstagedDiff = await readPatch(repo.root, work, 'unstaged', 'src/search.ts')
  assert.match(stagedDiff.text, /\+export const query = "staged";/)
  assert.doesNotMatch(stagedDiff.text, /worktree/)
  assert.match(unstagedDiff.text, /\+export const query = "worktree";/)
  assert.match((await readPatch(repo.root, work, 'untracked', unusual)).text, /\+Draft notes/)
  await assert.rejects(readPatch(repo.root, work, 'untracked', 'overview.md'), /no longer untracked/)
  assert.deepEqual(await readFile(index), before)
  assert.throws(() => filePath('../outside'), /inside/)
  assert.throws(() => filePath('/etc/passwd'), /inside/)
  assert.throws(() => filePath('.git/config'), /inside/)
  await assert.rejects(readDetails(repo.root, historical('--help')), /full Git commit ID/)
})

test('workspace switch, editor request, symlink boundary and native Diff arguments', async () => {
  const workspaceId = 'fixture-id'
  const context = { workspaceId, branch: 'main', displayName: 'Fixture', terminals: [] }
  const fixture = { id: workspaceId, kind: 'worktree', name: 'Fixture', path: repo.root, branch: 'main', hostId: 'local' }
  const host = mockHost({ capabilities: ['workspace:read', 'workspace:write'], results: {
    'workspace.readContext': context, 'workspace.list': { workspaces: [fixture, { ...fixture, id: 'remote-id', hostId: 'ssh:example' }], truncated: false },
    'project.list': { projects: [], truncated: false }, 'editor.open': { opened: true }
  } })
  const worker = await mountWorker(main, { host })
  const originalCLI = process.env.ORCA_CLI_COMMAND
  try {
    const graph = await worker.request('git.snapshot', all)
    assert.equal(graph.head, repo.release)
    assert.deepEqual(await worker.request('git.open', { workspaceId, path: 'src/search.ts' }), { opened: true })
    assert.deepEqual(host.callsOf('editor.open').at(-1), { workspaceId, path: 'src/search.ts' })
    await symlink('/etc/passwd', join(repo.root, 'external-file'))
    await assert.rejects(worker.request('git.open', { workspaceId, path: 'external-file' }), /outside/)
    const symlinkPatch = await readPatch(repo.root, work, 'untracked', 'external-file')
    assert.match(symlinkPatch.text, /\+\/etc\/passwd/)
    assert.doesNotMatch(symlinkPatch.text, /root:/)
    await assert.rejects(worker.request('git.open', { workspaceId, path: 'legacy.txt' }), /does not exist/)
    assert.deepEqual(await worker.request('git.open', { workspaceId, path: 'legacy.txt', allowMissing: true }), { missing: true })
    // The fake executable proves argument boundaries without opening any real Orca tabs.
    const mockCLI = join(repo.root, 'orca cli stub')
    const log = join(repo.root, 'orca argv.json')
    await repo.put('orca cli stub', `#!/usr/bin/env node\nconst fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({ ok: true, result: { opened: true } }));\n`)
    await chmod(mockCLI, 0o755)
    process.env.ORCA_CLI_COMMAND = mockCLI
    const response = await worker.request('git.diff', { workspaceId, target: work, group: 'staged', path: 'src/search.ts' })
    assert.deepEqual(response, { native: true })
    const native = JSON.parse(await readFile(log, 'utf8'))
    assert.deepEqual(native, ['file', 'diff', '--path', join(await repositoryRoot(repo.root), 'src/search.ts'), '--worktree', `path:${repo.root}`, '--environment', 'local', '--focus', '--json', '--staged'])
    await repo.put('orca cli stub', `#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: false, error: { code: 'file_not_opened' } }));\n`)
    const fallback = await worker.request('git.diff', { workspaceId, target: work, group: 'staged', path: 'src/search.ts' })
    assert.equal(fallback.native, false)
    assert.match(fallback.text, /\+export const query = "staged";/)
    assert.doesNotMatch(fallback.text, /worktree/)
    const past = await worker.request('git.diff', { workspaceId, target: historical(repo.release), group: 'historical', path: 'src/search.ts' })
    assert.equal(past.native, false)
    assert.match(past.text, /"release"/)
    host.respond('workspace.readContext', { ...context, workspaceId: 'remote-id' })
    assert.equal((await worker.request('git.snapshot', all)).state, 'remote')
    await assert.rejects(worker.request('git.details', { workspaceId, target: work }), /selected workspace changed/)
    assert.deepEqual(worker.refusals, [])
  } finally {
    if (originalCLI === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = originalCLI
    await worker.deactivate()
  }
})

test('pinning uses only registered local Git worktrees and keeps reads and file opens on that target', async () => {
  const second = await makeRepository()
  const checkout = join(second.root, 'extra')
  const first = { id: 'repo-a-main', kind: 'worktree', name: 'main', projectId: 'a', path: repo.root, hostId: 'local', branch: 'main' }
  const other = { ...first, id: 'repo-b-main', projectId: 'b', path: second.root }
  const extra = { ...other, id: 'repo-b-extra', name: 'review', path: checkout, branch: null }
  const context = { workspaceId: 'chat', displayName: 'Example bot', branch: '', terminals: [] }
  const workspaces = [first, other, extra,
    { ...first, id: 'remote', hostId: 'ssh:example' },
    { ...first, id: 'chat', kind: 'folder' },
    { ...first, id: 'unknown-project', projectId: 'missing' }]
  const projects = [{ id: 'a', name: 'Alpha', kind: 'git', hostId: 'local', path: repo.root },
    { id: 'b', name: 'Beta', kind: 'git', hostId: 'local', path: second.root }]
  const host = mockHost({ capabilities: ['workspace:read', 'workspace:write'], results: {
    'workspace.readContext': context, 'workspace.list': { workspaces, truncated: false },
    'project.list': { projects, truncated: false }, 'editor.open': { opened: true }
  } })
  const worker = await mountWorker(main, { host })
  const originalCLI = process.env.ORCA_CLI_COMMAND
  try {
    second.exec(['worktree', 'add', '--detach', checkout, second.featureHead])
    const initial = await worker.request('git.snapshot', all)
    assert.equal(initial.pin, null)
    assert.deepEqual(initial.projects, [{ id: first.id, label: 'Alpha' },
      { id: other.id, label: 'Beta · main' }, { id: extra.id, label: 'Beta · review' }])
    for (const id of ['remote', 'chat', 'unknown-project', second.root]) {
      await assert.rejects(worker.request('git.select', { workspaceId: id, path: second.root }), /registered local Git/)
    }
    await worker.request('git.select', { workspaceId: extra.id })
    host.respond('workspace.readContext', { ...context, workspaceId: first.id })
    const graph = await worker.request('git.snapshot', all)
    assert.equal(graph.workspaceId, extra.id)
    assert.equal(graph.focusedId, first.id)
    assert.equal(graph.head, second.featureHead)
    const details = await worker.request('git.details', { workspaceId: extra.id, target: historical(graph.head) })
    assert.equal(details.commit.hash, second.featureHead)
    await second.put('extra/src/search.ts', 'export const query = "review-worktree";\n')
    const mockCLI = join(second.root, 'orca cli stub')
    const log = join(second.root, 'orca argv.json')
    await second.put('orca cli stub', `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({ ok: true, result: { opened: true } }));\n`)
    await chmod(mockCLI, 0o755)
    process.env.ORCA_CLI_COMMAND = mockCLI
    const response = await worker.request('git.diff', { workspaceId: extra.id, target: work, group: 'unstaged', path: 'src/search.ts' })
    assert.deepEqual(response, { native: true })
    const nativeArgs = ['--path', join(await repositoryRoot(checkout), 'src/search.ts'), '--worktree', `path:${checkout}`, '--environment', 'local', '--focus', '--json']
    assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), ['file', 'diff', ...nativeArgs])
    assert.deepEqual(await worker.request('git.open', { workspaceId: extra.id, path: 'src/search.ts' }), { opened: true })
    assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), ['file', 'open', ...nativeArgs])
    assert.equal(host.callsOf('editor.open').length, 0)
    assert.deepEqual((await worker.request('git.snapshot', all)).pin, { id: extra.id, label: 'Beta · review' })
    await assert.rejects(worker.request('git.open', { workspaceId: extra.id, path: '../src/search.ts' }), /inside/)
    await worker.request('git.select', { workspaceId: other.id })
    await assert.rejects(worker.request('git.details', { workspaceId: extra.id, target: work }), /selected workspace changed/)
    assert.equal((await worker.request('git.snapshot', all)).workspaceId, other.id)
    host.respond('workspace.list', { workspaces: workspaces.filter(({ id }) => id !== other.id), truncated: false })
    const removed = await worker.request('git.snapshot', all)
    assert.equal(removed.state, 'workspace-unavailable')
    assert.equal(removed.pin.id, other.id)
    await worker.request('git.select', { workspaceId: null })
    assert.equal((await worker.request('git.snapshot', all)).workspaceId, first.id)
    assert.deepEqual(worker.refusals, [])
  } finally {
    if (originalCLI === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = originalCLI
    await worker.deactivate()
    await second.cleanup()
  }
})

test('manual fetch updates remote refs without pruning or touching HEAD or the index', async () => {
  const local = await makeRepository()
  const origin = await makeRepository()
  const workspaceId = 'fixture-fetch'
  const fixture = { id: workspaceId, kind: 'worktree', name: 'Fixture', path: local.root, hostId: 'local', projectId: 'fixture', branch: 'main' }
  const host = mockHost({ capabilities: ['workspace:read', 'workspace:write'], results: {
    'workspace.readContext': { workspaceId: 'chat', branch: '', displayName: 'Chat', terminals: [] },
    'workspace.list': { workspaces: [fixture], truncated: false },
    'project.list': { projects: [{ id: 'fixture', name: 'Fixture', kind: 'git', hostId: 'local', path: local.root }], truncated: false }
  } })
  const worker = await mountWorker(main, { host })
  try {
    await assert.rejects(worker.request('git.fetch', { workspaceId }), /selected workspace changed/)
    await worker.request('git.select', { workspaceId })
    assert.deepEqual(await worker.request('git.fetch', { workspaceId }), { state: 'no-remote' })
    origin.exec(['branch', 'new-remote-branch', origin.featureHead])
    local.exec(['remote', 'add', 'origin', origin.root])
    local.exec(['config', 'fetch.prune', 'true'])
    local.exec(['config', 'fetch.pruneTags', 'true'])
    local.exec(['update-ref', 'refs/tags/local-only', local.first])
    const upload = join(origin.root, 'upload')
    await origin.put('upload', '#!/bin/sh\nsleep 0.2\nexec git upload-pack "$@"\n')
    await chmod(upload, 0o755)
    local.exec(['config', 'remote.origin.uploadpack', upload])
    const index = join(local.root, '.git', 'index')
    const before = await readFile(index)
    const snapshot = () => worker.request('git.snapshot', all)
    const hasNewRemote = (graph) => graph.commits.some((row) => row.refs.some(({ name }) => name === 'origin/new-remote-branch'))
    assert.equal(hasNewRemote(await snapshot()), false)
    const fetch = () => worker.request('git.fetch', { workspaceId })
    const outcomes = await Promise.all([fetch(), fetch()])
    assert.deepEqual(outcomes.map(({ state }) => state).sort(), ['fetched', 'fetching'])
    assert.equal(hasNewRemote(await snapshot()), true)
    assert.equal(local.exec(['rev-parse', 'refs/remotes/origin/remote-only']), local.remote)
    assert.equal(local.exec(['rev-parse', 'refs/tags/local-only']), local.first)
    assert.equal(local.exec(['rev-parse', 'HEAD']), local.release)
    assert.deepEqual(await readFile(index), before)
    local.exec(['remote', 'set-url', 'origin', join(origin.root, 'missing')])
    await assert.rejects(fetch(), { message: 'Git fetch failed. Check the remote and its credentials, then try again.' })
    local.exec(['remote', 'set-url', 'origin', origin.root])
    assert.deepEqual(await fetch(), { state: 'fetched' })
  } finally {
    await worker.deactivate()
    await local.cleanup()
    await origin.cleanup()
  }
})

test('worktree reads do not run configured clean, process, fsmonitor or external diff commands', async () => {
  const fixture = await makeRepository()
  try {
    const marker = join(fixture.root, 'filter-ran')
    const executable = join(fixture.root, 'unsafe-filter')
    await fixture.put('unsafe-filter', '#!/bin/sh\n: > filter-ran\nexit 1\n')
    await chmod(executable, 0o755)
    await fixture.put('.gitattributes', '*.ts filter=testing diff=testing\n')
    for (const key of ['filter.testing.clean', 'filter.testing.process', 'diff.testing.command', 'diff.testing.textconv', 'core.fsmonitor']) {
      fixture.exec(['config', key, executable])
    }
    fixture.exec(['config', 'filter.testing.required', 'true'])
    assert.equal((await readGraph(fixture.root, all)).head, fixture.release)
    assert.match((await readPatch(fixture.root, work, 'unstaged', 'src/search.ts')).text, /worktree/)
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
  } finally { await fixture.cleanup() }
})
