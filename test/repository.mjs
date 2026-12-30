import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function makeRepository() {
  const root = await mkdtemp(join(tmpdir(), 'git-graph-test-'))
  const exec = (args, env = {}) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Sam Rivera',
      GIT_AUTHOR_EMAIL: 'sam@example.invalid', GIT_COMMITTER_NAME: 'Sam Rivera', GIT_COMMITTER_EMAIL: 'sam@example.invalid', ...env }
  }).trim()
  const put = (name, content) => writeFile(join(root, name), content)
  const commit = (subject, parents, date) => {
    const tree = exec(['write-tree'])
    const hash = exec(['-c', 'commit.gpgSign=false', 'commit-tree', tree, '-m', subject, ...parents.flatMap((parent) => ['-p', parent])],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
    exec(['update-ref', 'HEAD', hash])
    return hash
  }
  exec(['init', '-q', '-b', 'main'])
  exec(['config', 'core.hooksPath', '/dev/null'])
  await put('overview.md', '# Release notes\n\nInitial overview.\n')
  await put('legacy.txt', 'Retired option.\n')
  exec(['add', '--', '.'])
  const first = commit('chore: initialize repository', [], '2026-12-22T17:00:00Z')
  const history = []
  for (const [i, subject] of ['docs: add workspace notes', 'fix: preserve selected workspace', 'chore: update fixture labels',
    'refactor: separate repository discovery', 'fix: shorten long branch names', 'docs: explain branch scopes',
    'test: cover root commits', 'feat: show relative dates', 'fix: keep scroll position', 'test: cover empty history',
    'docs: list supported platforms', 'refactor: simplify graph layout', 'test: add fixture histories',
    'docs: describe repository limits', 'fix: guard deleted source files', 'feat: show merge parents'].entries()) {
    await put('overview.md', `# Release notes\n\nCheckpoint ${i + 1}.\n`)
    exec(['add', '--', 'overview.md'])
    history.push(commit(subject, [history.at(-1) || first], new Date(Date.UTC(2026, 11, 23, i + 1)).toISOString()))
  }
  const anchor = history.at(-1)
  exec(['switch', '-q', '-c', 'feature/search'])
  await mkdir(join(root, 'src'))
  await put('src/search.ts', 'export const query = "old";\n')
  exec(['add', '--', 'src/search.ts'])
  const feature = commit('feat: add workspace search', [anchor], '2026-12-25T11:00:00Z')
  await put('src/search.ts', 'export const query = "new";\nexport const limit = 25;\n')
  exec(['add', '--', 'src/search.ts'])
  const featureHead = commit('fix: limit the number of search results', [feature], '2026-12-26T11:00:00Z')
  exec(['switch', '-q', 'main'])
  await put('overview.md', '# Release notes\n\nDocument the local graph.\n')
  exec(['add', '--', 'overview.md'])
  const main = commit('docs: explain local history', [anchor], '2026-12-27T11:00:00Z')
  exec(['checkout', featureHead, '--', 'src/search.ts'])
  const merge = commit('Merge branch feature/search', [main, featureHead], '2026-12-28T11:00:00Z')
  await put('src/search.ts', 'export const query = "release";\nexport const limit = 50;\n')
  await rm(join(root, 'legacy.txt'))
  exec(['add', '-A'])
  const release = commit('perf: improve search responsiveness', [merge], '2026-12-29T11:00:00Z')
  exec(['-c', 'tag.gpgSign=false', 'tag', '-a', 'v1.1.0', feature, '-m', 'Release'])
  exec(['update-ref', 'refs/remotes/origin/main', merge])
  exec(['update-ref', 'refs/remotes/origin/remote-only', first])
  exec(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
  exec(['switch', '-q', '-c', 'remote-tip', anchor])
  await put('remote-only.txt', 'Only reachable from the remote-tracking ref.\n')
  exec(['add', '--', 'remote-only.txt'])
  const remote = commit('feat: prepare a remote-only experiment', [anchor], '2026-12-24T11:00:00Z')
  exec(['switch', '-q', 'main'])
  exec(['update-ref', 'refs/remotes/origin/remote-only', remote])
  exec(['branch', '-D', 'remote-tip'])
  await put('src/search.ts', 'export const query = "staged";\nexport const limit = 70;\n')
  exec(['add', '--', 'src/search.ts'])
  await put('src/search.ts', 'export const query = "worktree";\nexport const limit = 100;\n')
  await put('--draft [notes]\n새.txt', 'Draft notes\nAnother line\n')
  await put('overview.md', '# Release notes\n\nKeep this draft private.\n')
  return { root, exec, put, first, main, feature, featureHead, merge, release, remote, cleanup: () => rm(root, { recursive: true, force: true }) }
}
