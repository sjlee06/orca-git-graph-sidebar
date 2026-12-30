import { layoutLanes } from './lanes.mjs'

const $ = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]))
const make = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}
const button = (className, text, label) => {
  const node = make('button', className, text)
  node.type = 'button'
  if (label) { node.title = label; node.setAttribute('aria-label', label) }
  return node
}
const svg = (tag, attrs) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  return node
}
const short = (hash) => hash.slice(0, 8)
const plural = (count, unit) => `${count} ${unit}${count === 1 ? '' : 's'}`
const WORKING = 'working'
const pageSize = 150
let scope = 'all', limit = pageSize, focusedId, snapshot, snapshotKey, graphRequest
let pin = null, projects = [], focusName, projectKey, projectRequest
let selected, detailRequest, detailKey, base, fileRequest, detailPercent = 25, menuAnchor, toastTimer
const fetching = new Set()

function ask(name, data, signal, timeoutMs = 14_000) {
  return orca.plugin.request(`git.${name}`, data, { signal, timeoutMs })
}

function toast(text) {
  $.toast.hidden = false
  $.toast.textContent = text
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { $.toast.hidden = true }, 3200)
}

function relativeDate(date) {
  const seconds = Math.floor((Date.now() - Date.parse(date)) / 1000)
  if (!Number.isFinite(seconds)) return ''
  for (const [length, suffix] of [[31_536_000, 'y'], [2_592_000, 'mo'], [86_400, 'd'], [3600, 'h'], [60, 'm']]) {
    if (Math.abs(seconds) >= length) return `${seconds < 0 ? '−' : ''}${Math.floor(Math.abs(seconds) / length)}${suffix}`
  }
  return '<1m'
}

function branchBadge(value) {
  const icon = svg('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.35, 'aria-hidden': true })
  for (const [cx, cy] of [[4, 3], [4, 13], [12, 3]]) icon.append(svg('circle', { cx, cy, r: 1.5 }))
  icon.append(svg('path', { d: 'M4 4.5v7M12 4.5c0 4.5-8 2-8 7' }))
  $.branch.hidden = !value
  $.branch.title = value || ''
  $.branch.replaceChildren(icon, make('span', '', value || ''))
}

const laneColor = (color) => `var(--lane-${color % 8})`
function drawLane(row, shape, width, head) {
  const graph = svg('svg', { viewBox: `0 0 ${width} 21`, preserveAspectRatio: 'none', 'aria-hidden': true })
  const x = (lane) => 12 + lane * 10
  for (const [from, y1, to, y2, color, dashed] of shape.segments) {
    const a = x(from), b = x(to), ya = y1 * 21, yb = y2 * 21, mid = (ya + yb) / 2
    const d = a === b ? `M${a} ${ya}V${yb}` : `M${a} ${ya}C${a} ${mid} ${b} ${mid} ${b} ${yb}`
    const line = svg('path', { d, fill: 'none', stroke: dashed ? 'var(--muted)' : laneColor(color), 'stroke-width': 1.15, 'vector-effect': 'non-scaling-stroke' })
    if (dashed) line.setAttribute('stroke-dasharray', '2 2')
    graph.append(line)
  }
  const ring = row.dashed || head
  const color = row.dashed ? 'var(--muted)' : laneColor(shape.lane)
  graph.append(svg('circle', { cx: x(shape.lane), cy: 10.5, r: ring ? 3 : 2.7, fill: ring ? 'var(--bg)' : color,
    stroke: color, 'stroke-width': ring ? 1.4 : 0, 'vector-effect': 'non-scaling-stroke' }))
  return graph
}

function rowFor(hash) {
  return [...$.rows.children].find((node) => node.dataset.hash === hash)
}

function paintSelection() {
  for (const row of $.rows.children) {
    const hash = row.dataset.hash
    const isSelected = selected?.kind === 'working' ? hash === WORKING : selected?.kind === 'commit' && selected.hash === hash
    row.setAttribute('aria-pressed', String(isSelected))
    row.classList.toggle('compare-base', base?.hash === hash)
  }
}

function renderFetch() {
  const active = fetching.has(snapshot?.workspaceId)
  $.fetch.disabled = snapshot?.state !== 'ready' || active
  $.fetch.textContent = active ? 'Fetching…' : 'Fetch'
  $.fetch.setAttribute('aria-busy', String(active))
}

async function fetchRemote() {
  const workspaceId = snapshot?.workspaceId
  if (snapshot?.state !== 'ready' || fetching.has(workspaceId)) return
  const isCurrent = () => snapshot?.state === 'ready' && snapshot.workspaceId === workspaceId
  fetching.add(workspaceId)
  renderFetch()
  try {
    const { state } = await ask('fetch', { workspaceId }, undefined, 60_000)
    if (!isCurrent()) return
    if (state === 'fetched') { toast('Fetch complete.'); refresh(true) }
    else toast(state === 'no-remote' ? 'This repository has no Git remote.' : 'A fetch is already running for this repository.')
  } catch (error) {
    if (isCurrent()) toast(error?.message || 'Git fetch failed.')
  } finally {
    fetching.delete(workspaceId)
    renderFetch()
  }
}

function renderGraph() {
  const data = snapshot
  renderFetch()
  const scroll = $.history.scrollTop
  const focusedRow = document.activeElement?.dataset.hash
  $.rows.replaceChildren()
  $.notice.hidden = false
  $.more.hidden = true
  $.count.textContent = ''
  branchBadge(null)
  if (data?.state !== 'ready') {
    const target = pin ? 'selected' : 'focused'
    const messages = { 'no-workspace': 'Select a project or open a local Git workspace to see its history.',
      'workspace-unavailable': `The ${target} workspace is not available.`, remote: 'Git history is available for local workspaces only.',
      'not-git': `The ${target} workspace is not a Git worktree.` }
    $.notice.textContent = data?.message || messages[data?.state] || 'Loading Git history…'
    return
  }
  const commits = [...data.commits]
  if (data.changes) commits.unshift({ hash: WORKING, parents: data.head ? [data.head] : [], dashed: true, subject: `Uncommitted changes (${data.changes})`, date: null, refs: [] })
  branchBadge(data.branch || (data.head ? `Detached · ${short(data.head)}` : 'No branch'))
  $.count.textContent = `${data.more || data.limited ? 'Showing ' : ''}${plural(data.commits.length, 'commit')}`
  const layout = layoutLanes(commits)
  const width = Math.max(48, 20 + 10 * layout.width)
  $.panel.style.setProperty('--graph-width', `${width}px`)
  const fragment = document.createDocumentFragment()
  commits.forEach((row, index) => {
    const head = row.hash === data.head
    const node = button(`commit graph-grid${head ? ' head' : ''}${row.parents.length > 1 ? ' merge' : ''}${row.dashed ? ' working' : ''}`)
    node.dataset.hash = row.hash
    const refNames = [...(head ? ['HEAD'] : []), ...row.refs.map((ref) => ref.name), ...(row.extraRefs ? [`+${row.extraRefs} more refs`] : [])]
    node.title = [row.subject || '(no subject)', refNames.join(', '), row.date].filter(Boolean).join('\n')
    node.setAttribute('aria-label', [row.subject || '(no subject)', ...refNames, row.date].filter(Boolean).join(', '))
    const description = make('span', 'description')
    if (refNames.length) {
      const refs = make('span', 'refs')
      refs.setAttribute('aria-hidden', 'true')
      const labels = [...(head ? [{ kind: 'head', name: 'HEAD' }] : []), ...row.refs.slice(0, 4)]
      if (row.refs.length > 4 || row.extraRefs) labels.push({ kind: 'local', name: `+${Math.max(0, row.refs.length - 4) + (row.extraRefs || 0)}` })
      for (const ref of labels) {
        const chip = make('span', `ref ref-${ref.kind}`, ref.name)
        chip.title = ref.name
        chip.dataset.ref = ref.name
        refs.append(chip)
      }
      description.append(refs)
    }
    description.append(make('span', 'subject', row.subject || '(no subject)'))
    const date = make('time', 'date', row.date ? relativeDate(row.date) : '—')
    if (row.date) { date.dateTime = row.date; date.title = row.date }
    node.append(drawLane(row, layout.rows[index], width, head), description, date)
    node.addEventListener('click', () => selectRow(row.hash))
    registerMenu(node, (event) => commitMenu(row, event))
    node.addEventListener('keydown', (event) => {
      const next = event.key === 'ArrowDown' ? node.nextElementSibling : event.key === 'ArrowUp' ? node.previousElementSibling : null
      if (next) { event.preventDefault(); next.focus() }
    })
    fragment.append(node)
  })
  $.rows.append(fragment)
  paintSelection()
  $.more.hidden = !data.more
  $.notice.hidden = Boolean(commits.length) && !data.limited
  $.notice.textContent = data.limited ? 'History display limit reached. Select Current to narrow the view.' : 'No commits in this view.'
  $.history.scrollTop = scroll
  if (focusedRow) rowFor(focusedRow)?.focus({ preventScroll: true })
}

function renderProjectPicker() {
  const autoLabel = focusName ? `Follow focus · ${focusName}` : 'Follow focus'
  const key = JSON.stringify([autoLabel, projects, pin])
  if (key !== projectKey) {
    const choices = [{ id: '', label: autoLabel }, ...projects]
    if (pin && !projects.some(({ id }) => id === pin.id)) choices.push({ id: pin.id, label: `${pin.label} (unavailable)` })
    $.project.replaceChildren(...choices.map(({ id, label }) => new Option(label, id)))
    projectKey = key
  }
  $.project.value = pin?.id ?? ''
  $.project.title = pin ? `Pinned: ${$.project.selectedOptions[0]?.textContent}` : autoLabel
}

function clearWorkspace() {
  snapshot = undefined
  snapshotKey = undefined
  limit = pageSize
  closeDetails(false)
  base = undefined
  showBase()
  hideMenu(false)
  dialogClose()
  clearTimeout(toastTimer)
  $.toast.hidden = true
  $.history.scrollTop = 0
  renderGraph()
}

async function selectProject() {
  const workspaceId = $.project.value || null
  projectRequest?.abort()
  graphRequest?.abort()
  const request = new AbortController()
  projectRequest = request
  clearWorkspace()
  try {
    const selection = await ask('select', { workspaceId }, request.signal)
    if (!request.signal.aborted) pin = selection
  } catch (error) {
    if (!request.signal.aborted) toast(error?.message || 'Could not select the project.')
  } finally {
    if (projectRequest === request) {
      projectRequest = undefined
      renderProjectPicker()
      refresh(true)
    }
  }
}

async function refresh(force = false) {
  if (projectRequest || (graphRequest && !force)) return
  graphRequest?.abort()
  const request = new AbortController()
  graphRequest = request
  if (force) $.refresh.setAttribute('aria-busy', 'true')
  try {
    const { projects: choices, pin: nextPin, focusedId: nextFocus, focusName: nextFocusName, ...data } = await ask('snapshot', {
      scope, remotes: $.remotes.checked, limit, workspaceId: snapshot?.workspaceId ?? null
    }, request.signal)
    if (request.signal.aborted) return
    if (snapshot && (snapshot.workspaceId !== data.workspaceId || pin?.id !== nextPin?.id || (snapshot.state === 'ready' && data.state !== 'ready'))) clearWorkspace()
    pin = nextPin
    projects = choices
    focusedId = nextFocus
    focusName = nextFocusName
    renderProjectPicker()
    const key = JSON.stringify(data)
    if (key !== snapshotKey) { snapshot = data; snapshotKey = key; renderGraph() }
    if (selected?.kind === 'working' && data.state === 'ready') loadDetails()
  } catch (error) {
    if (request.signal.aborted) return
    snapshotKey = undefined
    $.notice.hidden = false
    $.notice.textContent = error?.message || 'Could not read Git history. Refresh to try again.'
  } finally {
    if (graphRequest === request) { graphRequest = undefined; $.refresh.removeAttribute('aria-busy') }
  }
}

function setScope(value) {
  if (scope === value) return
  scope = value
  limit = pageSize
  $.all.setAttribute('aria-pressed', String(scope === 'all'))
  $.current.setAttribute('aria-pressed', String(scope === 'current'))
  $.history.scrollTop = 0
  refresh(true)
}

function setDetailHeight(percent) {
  detailPercent = Math.max(16, Math.min(78, percent))
  $.panel.style.setProperty('--detail-height', `${detailPercent}%`)
  $.splitter.setAttribute('aria-valuenow', Math.round(detailPercent))
}

function selectRow(hash) {
  openDetails(hash === WORKING ? { kind: 'working' } : { kind: 'commit', hash })
}

function closeDetails(restoreFocus = true) {
  const hash = selected?.kind === 'working' ? WORKING : selected?.hash ?? selected?.head
  selected = undefined
  detailKey = undefined
  detailRequest?.abort()
  detailRequest = undefined
  $.details.hidden = true
  paintSelection()
  if (restoreFocus) (rowFor(hash) || $.history).focus({ preventScroll: true })
}

function updateDetailAction() {
  const action = $['detail-action']
  action.hidden = selected?.kind !== 'commit'
  if (action.hidden) return
  const row = snapshot?.commits.find(({ hash }) => hash === selected.hash)
  if (!base || base.hash === selected.hash) {
    action.textContent = base ? 'Base selected' : 'Set compare base'
    action.disabled = Boolean(base)
    action.onclick = () => chooseBase(row || { hash: selected.hash })
  } else {
    action.textContent = 'Compare'
    action.disabled = false
    action.onclick = () => compareWith(selected.hash)
  }
}

function openDetails(target) {
  detailRequest?.abort()
  detailRequest = undefined
  detailKey = undefined
  selected = target
  $.details.hidden = false
  $['detail-caption'].textContent = target.kind === 'commit' ? `Commit ${short(target.hash)}` : target.kind === 'compare'
    ? `Compare ${short(target.base)} → ${short(target.head)}` : 'Uncommitted changes'
  updateDetailAction()
  $['detail-content'].replaceChildren(make('p', 'notice', 'Loading changes…'))
  $['detail-content'].scrollTop = 0
  paintSelection()
  loadDetails(true)
}

async function loadDetails(force = false) {
  if (!selected || snapshot?.state !== 'ready' || (detailRequest && !force)) return
  detailRequest?.abort()
  const request = new AbortController(), target = selected
  detailRequest = request
  try {
    const data = await ask('details', { workspaceId: snapshot.workspaceId, target }, request.signal)
    if (request.signal.aborted) return
    const key = JSON.stringify(data)
    if (key !== detailKey || force) { detailKey = key; renderDetails(data, target) }
  } catch (error) {
    if (!request.signal.aborted) { detailKey = undefined; $['detail-content'].replaceChildren(make('p', 'notice', error?.message || 'Could not read changes.')) }
  } finally {
    if (detailRequest === request) detailRequest = undefined
  }
}

function showBase() {
  $.comparison.hidden = !base
  $['comparison-base'].textContent = base ? `Compare from ${short(base.hash)}${base.subject ? ` · ${base.subject}` : ''}` : ''
  $['comparison-base'].title = base?.subject || ''
  paintSelection()
  updateDetailAction()
}

function chooseBase(row) {
  base = row
  showBase()
}

function compareWith(hash) {
  if (base && hash !== base.hash) openDetails({ kind: 'compare', base: base.hash, head: hash })
}

function renderDetails(data, target) {
  const content = $['detail-content']
  const scroll = content.scrollTop
  const focusKey = document.activeElement?.dataset.fileKey
  const output = document.createDocumentFragment()
  const commit = data.commit
  output.append(make('h2', '', commit ? commit.subject || '(no subject)' : data.head ? `${short(data.base.hash)} → ${short(data.head.hash)} · ${data.head.subject}` : 'Uncommitted changes'))
  if (commit || data.head) {
    const meta = make('dl', 'meta')
    const field = (label, text, className) => {
      const value = make('dd', className)
      if (typeof text === 'string') value.textContent = text
      else value.append(text)
      meta.append(make('dt', '', label), value)
    }
    if (commit) {
      field('Commit', commit.hash, 'code hash')
      const parents = document.createDocumentFragment()
      for (const hash of commit.parents) {
        const item = button('parent code', short(hash), `Open parent ${hash}`)
        item.addEventListener('click', () => selectRow(hash))
        parents.append(item, ' ')
      }
      field('Parents', commit.parents.length ? parents : '—')
      field('Author', `${commit.author} <${commit.email}>`)
      field('Date', (commit.date || '—').replace('T', ' '))
    } else {
      field('From', `${short(data.base.hash)} · ${data.base.subject}`)
      field('To', `${short(data.head.hash)} · ${data.head.subject}`)
    }
    output.append(meta)
    if (commit?.body) output.append(make('p', 'commit-body', commit.body))
  }
  const totals = data.groups.reduce((acc, group) => ({ add: acc.add + group.add, del: acc.del + group.del }), { add: 0, del: 0 })
  const stats = make('div', 'stats')
  stats.append(make('span', '', plural(data.total, 'file')), make('span', 'add code', `+${totals.add}`), make('span', 'del code', `−${totals.del}`))
  if (data.partialStats) stats.append(make('span', '', '(partial line totals)'))
  if (commit?.parents.length > 1) {
    const picker = make('select')
    picker.setAttribute('aria-label', 'Diff against parent')
    commit.parents.forEach((hash, index) => {
      const option = make('option', '', `Parent ${index + 1} · ${short(hash)}`)
      option.value = hash
      picker.append(option)
    })
    picker.value = data.parent
    picker.addEventListener('change', () => openDetails({ ...target, parent: picker.value }))
    stats.append(picker)
  }
  output.append(stats)
  if (data.total === 0) output.append(make('p', 'notice', 'No changed files.'))
  const groupLabels = { staged: 'Staged', unstaged: 'Unstaged', untracked: 'Untracked' }
  for (const group of data.groups) {
    if (!group.count) continue
    if (groupLabels[group.name]) output.append(make('h3', 'group-heading', `${groupLabels[group.name]} · ${group.count}`))
    for (const file of group.files) output.append(fileRow(file, group.name, target))
    if (group.files.length < group.count) output.append(make('p', 'notice', `Showing ${group.files.length} of ${group.count} files.`))
  }
  content.replaceChildren(output)
  content.scrollTop = scroll
  if (focusKey) [...content.querySelectorAll('[data-file-key]')].find((node) => node.dataset.fileKey === focusKey)?.focus({ preventScroll: true })
}

function fileRow(file, group, target) {
  const node = make('div', 'file')
  const working = target.kind === 'working'
  const diff = () => showDiff(file, group, target)
  const open = () => openFile(file.path)
  const main = button('file-main', undefined, `${working ? 'Open diff' : 'Open current file'}: ${file.path}`)
  main.dataset.fileKey = `${group}:${file.path}`
  const status = make('span', `file-status ${file.status}`, file.status)
  status.title = { A: 'Added', D: 'Deleted', M: 'Modified', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Unmerged' }[file.status] || file.status
  const name = make('span', 'file-name')
  const full = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path
  const slash = file.path.lastIndexOf('/') + 1
  name.title = full
  name.append(make('span', 'file-dir', file.oldPath ? `${file.oldPath} → ${file.path.slice(0, slash)}` : file.path.slice(0, slash)), make('b', '', file.path.slice(slash)))
  const additions = file.add === null ? make('span', 'file-stat file-dir', '—') : make('span', 'file-stat add', `+${file.add}`)
  const deletions = file.del === null ? '' : `−${file.del}`
  main.append(status, name, additions, make('span', 'file-stat del', deletions))
  main.addEventListener('click', working ? diff : () => openFile(file.path, diff))
  const secondaryLabel = working ? 'Open current file' : 'View historical diff'
  const secondary = button('icon file-editor', working ? '↗' : '±', `${secondaryLabel}: ${file.path}`)
  secondary.dataset.fileKey = `action:${group}:${file.path}`
  secondary.addEventListener('click', working ? open : diff)
  node.append(main, secondary)
  registerMenu(node, () => [[working ? 'Open diff' : 'View historical diff', diff],
    ['Open current file', open], ['Copy file path', () => copy(file.path)]])
  return node
}

function startFileRequest() {
  fileRequest?.abort()
  fileRequest = new AbortController()
  return fileRequest
}

async function openFile(path, onMissing) {
  const request = startFileRequest()
  try {
    const result = await ask('open', { workspaceId: snapshot?.workspaceId, path, allowMissing: Boolean(onMissing) }, request.signal)
    if (request.signal.aborted) return
    if (result.missing) onMissing()
    else if ($.patch.open) $.patch.close()
  } catch (error) {
    if (request.signal.aborted) return
    const message = error?.message || 'Orca could not open the current file.'
    if ($.patch.open) { $['patch-note'].hidden = false; $['patch-note'].textContent = message }
    else toast(message)
  } finally {
    if (fileRequest === request) fileRequest = undefined
  }
}

function dialogClose() {
  fileRequest?.abort()
  fileRequest = undefined
  if ($.patch.open) $.patch.close()
}

function patchScope(target, group) {
  if (target.kind === 'working') return { staged: 'Staged · HEAD → index', unstaged: 'Unstaged · index → working tree', untracked: 'Untracked · new file' }[group]
  if (target.kind === 'compare') return `${short(target.base)} → ${short(target.head)}`
  const parent = target.parent ?? snapshot?.commits.find(({ hash }) => hash === target.hash)?.parents[0]
  return parent ? `${short(parent)} → ${short(target.hash)}` : `Commit ${short(target.hash)}`
}

async function showDiff(file, group, target) {
  const request = startFileRequest()
  try {
    const result = await ask('diff', { workspaceId: snapshot?.workspaceId, target, group, path: file.path, oldPath: file.oldPath }, request.signal)
    if (result.native || request.signal.aborted) return
    $['patch-title'].textContent = file.path
    $['patch-scope'].textContent = patchScope(target, group)
    $['patch-editor'].onclick = () => openFile(file.path)
    $['patch-note'].hidden = !result.truncated && target.kind !== 'working'
    $['patch-note'].textContent = result.truncated ? 'Large diff: only the first part is shown.' : 'Orca’s native Diff could not open this change.'
    renderPatch(result.text)
    if (!$.patch.open) $.patch.showModal()
    $['patch-lines'].scrollTop = 0
    $['patch-close'].focus()
  } catch (error) {
    if (!request.signal.aborted) toast(error?.message || 'Could not read the diff.')
  } finally {
    if (fileRequest === request) fileRequest = undefined
  }
}

function renderPatch(text) {
  const container = $['patch-lines']
  if (!text) { container.replaceChildren(make('p', 'notice', 'No textual changes for this file.')); return }
  let old, next
  const fragment = document.createDocumentFragment()
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (line.startsWith('diff --git ')) old = next = undefined
    let kind = 'meta-line', left = '', right = ''
    if (hunk) { kind = 'hunk'; old = +hunk[1]; next = +hunk[2] }
    else if (old !== undefined && line.startsWith('+')) { kind = 'insertion'; right = next++ }
    else if (old !== undefined && line.startsWith('-')) { kind = 'deletion'; left = old++ }
    else if (old !== undefined && line.startsWith(' ')) { kind = 'context'; left = old++; right = next++ }
    const row = make('div', `patch-line ${kind}`)
    if (kind !== 'meta-line' && kind !== 'hunk') {
      for (const number of [left, right]) {
        const label = make('span', 'ln', number)
        label.setAttribute('aria-hidden', 'true')
        row.append(label)
      }
    }
    row.append(make('span', 'text', line))
    fragment.append(row)
  }
  container.replaceChildren(fragment)
}

async function copy(text) {
  const input = make('textarea')
  input.value = text
  input.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
  document.body.append(input)
  input.select()
  let copied = false
  try { copied = document.execCommand('copy') } catch { /* Try the frame clipboard API. */ }
  input.remove()
  if (!copied) {
    try { await navigator.clipboard.writeText(text); copied = true } catch { /* Frame policy can deny clipboard access. */ }
  }
  toast(copied ? 'Copied to clipboard.' : 'Orca did not allow clipboard access.')
}

function commitMenu(row, event) {
  if (row.hash === WORKING) return [['Show uncommitted changes', () => selectRow(WORKING)]]
  const ref = event.target.closest('[data-ref]')?.dataset.ref
  return [
    ['Show commit details', () => selectRow(row.hash)],
    ...(base?.hash !== row.hash ? [['Set as comparison base', () => chooseBase(row)]] : []),
    ...(base && base.hash !== row.hash ? [[`Compare with ${short(base.hash)}`, () => compareWith(row.hash)]] : []),
    ['Copy commit hash', () => copy(row.hash)], ['Copy description', () => copy(row.subject)],
    ...(ref && !ref.startsWith('+') ? [['Copy ref name', () => copy(ref)]] : [])
  ]
}

function showMenu(anchor, x, y, actions) {
  menuAnchor = anchor.closest('button') || anchor.querySelector('button') || anchor
  $.menu.replaceChildren(...actions.map(([label, invoke]) => {
    const item = button('', label)
    item.setAttribute('role', 'menuitem')
    item.addEventListener('click', () => { hideMenu(true); invoke() })
    return item
  }))
  $.menu.hidden = false
  $.menu.style.left = `${Math.max(3, Math.min(x, innerWidth - $.menu.offsetWidth - 3))}px`
  $.menu.style.top = `${Math.max(3, Math.min(y, innerHeight - $.menu.offsetHeight - 3))}px`
  $.menu.firstElementChild.focus()
}

function hideMenu(restoreFocus) {
  if ($.menu.hidden) return
  $.menu.hidden = true
  if (restoreFocus) menuAnchor?.focus({ preventScroll: true })
  menuAnchor = undefined
}

function registerMenu(anchor, actions) {
  anchor.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    showMenu(anchor, event.clientX, event.clientY, actions(event))
  })
  anchor.addEventListener('keydown', (event) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    event.preventDefault()
    const bounds = event.target.getBoundingClientRect()
    showMenu(event.target, bounds.left + 6, bounds.bottom, actions(event))
  })
}

function start() {
  $.project.addEventListener('change', selectProject)
  $.all.addEventListener('click', () => setScope('all'))
  $.current.addEventListener('click', () => setScope('current'))
  $.remotes.addEventListener('change', () => { limit = pageSize; refresh(true) })
  $.refresh.addEventListener('click', () => refresh(true))
  $.fetch.addEventListener('click', fetchRemote)
  $.more.addEventListener('click', () => { limit += pageSize; refresh(true) })
  $['clear-comparison'].addEventListener('click', () => { base = undefined; showBase() })
  $['detail-close'].addEventListener('click', () => closeDetails())
  $['patch-close'].addEventListener('click', dialogClose)
  $.splitter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    $.splitter.setPointerCapture(event.pointerId)
    event.preventDefault()
  })
  $.splitter.addEventListener('pointermove', (event) => {
    if ($.splitter.hasPointerCapture(event.pointerId)) setDetailHeight((innerHeight - event.clientY) / innerHeight * 100)
  })
  $.splitter.addEventListener('dblclick', () => setDetailHeight(25))
  $.splitter.addEventListener('keydown', (event) => {
    const delta = event.key === 'ArrowUp' ? 5 : event.key === 'ArrowDown' ? -5 : 0
    if (delta) { event.preventDefault(); setDetailHeight(detailPercent + delta) }
  })
  $.menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); hideMenu(true); return }
    const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (delta) {
      event.preventDefault()
      const items = [...$.menu.children]
      items[(items.indexOf(document.activeElement) + delta + items.length) % items.length].focus()
    }
  })
  document.addEventListener('pointerdown', (event) => { if (!$.menu.contains(event.target)) hideMenu(false) })
  document.addEventListener('scroll', (event) => { if (!$.menu.contains(event.target)) hideMenu(false) }, true)
  orca.on('workspace.changed', ({ context }) => {
    const id = context?.workspaceId ?? null
    if (focusedId === id) return
    focusedId = id
    focusName = projects.find((project) => project.id === id)?.label ?? context?.displayName
    if (projectRequest) return
    renderProjectPicker()
    if (pin) return
    clearWorkspace()
    refresh(true)
  })
  if (!graphRequest) refresh(true)
  const timer = setInterval(() => { if (document.visibilityState !== 'hidden') refresh() }, 5000)
  window.addEventListener('pagehide', () => {
    clearInterval(timer)
    graphRequest?.abort()
    projectRequest?.abort()
    detailRequest?.abort()
    fileRequest?.abort()
  }, { once: true })
}

start()
