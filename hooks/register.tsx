import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { BuildStatus, OpenFile, Project } from '../types'



const PANE = 'latex'

// Files the panel lists and whose edits trigger a rebuild.
const SOURCE = /\.(tex|sty|cls|bib|bst|dot|fig|pdf_t|tikz)$/
// A file longer than this is edited a part at a time (an Input holds ~100k).
const WHOLE_LIMIT = 90000
const HEADING = /^\s*\\(part|chapter|section)\*?\s*[[{]/
// A Select holds at most 64 options.
const MAX_OPTIONS = 64
const LEVEL: Record<string, number> = { part: 1, chapter: 2, section: 3 }

const status = atom({ plugin: 'latex-workspace', key: 'status' } as const, { phase: 'idle', at: 0, detail: '' } as BuildStatus, { shape: 'status-1' })
const project = atom({ plugin: 'latex-workspace', key: 'project' } as const, null as Project | null, { shape: 'project-1' })
const open = atom({ plugin: 'latex-workspace', key: 'open' } as const, null as OpenFile | null, { shape: 'open-2' })
const note = atom({ plugin: 'latex-workspace', key: 'note' } as const, '')
// The app's own PDF viewer opens a file Claude sends during a reply: ask for
// one short reply that sends it.
async function requestPdf($: EngineInterface, pdf: string) {
  if (!(await $.fs.exists(pdf))) {
    await update($, note, () => 'There is no PDF yet: recompile first.')
    return
  }
  await update($, note, () => `Asked Claude to open ${pdf.split('/').pop()} in the PDF viewer.`)
  await $.prompt.submit({
    text: `[latex-workspace] Show this PDF: call SendUserFile with files ["${pdf}"], status "normal", display "render". Reply with one short line, nothing else.`,
  })
}


let isBuilding = false
let isPending = false
let wasFailed = false
let lastBuildAt = 0
let shouldSend = false
let draft: string | null = null
let generation = 0

const rel = (p: Project, path: string) =>
  path.startsWith(p.dir + '/') ? path.slice(p.dir.length + 1) : path
// The opening the main file and the PDFs beside it share (case aside), up to a - or _,
// so a chooser entry can show what tells them apart.
function sharedStart(p: Project): string {
  const beside = (f: string) => f.slice(0, f.lastIndexOf('/')) === p.dir
  const names = [p.main, ...p.files.filter(f => f.endsWith('.pdf') && beside(f))].map(f => (f.split('/').pop() ?? '').toLowerCase())
  if (names.length < 2) {
    return ''
  }
  let n = 0
  while (names.every(x => x[n] !== undefined && x[n] === names[0]?.[n])) {
    n++
  }
  const cut = Math.max(names[0]?.lastIndexOf('-', n - 1) ?? -1, names[0]?.lastIndexOf('_', n - 1) ?? -1)

  return cut >= 7 ? (names[0] ?? '').slice(0, cut + 1) : ''
}

// A chooser entry: what the file is, then the part of its name that tells it
// apart (the dropdown shows about 30 characters).
function labelOf(p: Project, f: string, start: string): string {
  const name = rel(p, f)
  const base = name.split('/').pop() ?? name
  const dir = name.slice(0, name.length - base.length)
  const shown = start !== '' && base.toLowerCase().startsWith(start) ? `${dir}...${base.slice(start.length)}` : name
  const kind = f.endsWith('.pdf') ? (f === pdfOf(p) ? 'Built PDF: ' : 'PDF: ') : f === p.main ? 'Main: ' : ''

  return kind + shown
}

const pdfOf = (p: Project) => p.main.replace(/\.tex$/, '.pdf')

async function findProject($: EngineInterface, cwd: string): Promise<Project | null> {
  const found = await $.process.run(
    ['find', cwd, '-maxdepth', '3', '-name', '*.tex', '-not', '-path', '*/.git/*', '-not', '-path', '*/node_modules/*'],
    { timeoutMs: 20000 },
  )
  const candidates: { path: string; depth: number; size: number }[] = []
  for (const path of found.stdout.split('\n').filter(Boolean)) {
    const text: string = await $.fs.read(path)
    if (text.includes('\\documentclass') && text.includes('\\begin{document}')) {
      candidates.push({ path, depth: path.split('/').length, size: text.length })
    }
  }
  candidates.sort((a, b) => a.depth - b.depth || b.size - a.size)
  const main = candidates[0]?.path
  if (main === undefined) {
    return null
  }
  const dir = main.slice(0, main.lastIndexOf('/'))

  return { main, dir, files: await listFiles($, dir, main) }
}

async function listFiles($: EngineInterface, dir: string, main: string): Promise<string[]> {
  const mainPdf = main.replace(/\.tex$/, '.pdf')
  const found = await $.process.run(
    ['find', dir, '-maxdepth', '3', '-type', 'f', '-not', '-path', '*/.git/*'],
    { timeoutMs: 20000 },
  )
  const files = found.stdout
    .split('\n')
    .filter((f: string) => (SOURCE.test(f) || f.endsWith('.pdf')) && f !== main && f !== mainPdf)
    .sort((a: string, b: string) => a.split('/').length - b.split('/').length || a.localeCompare(b))

  // Sources first, the main file leading; then the PDFs, the main one leading
  // (listed even before its first build).
  const isPdf = (f: string) => f.endsWith('.pdf')

  return [main, ...files.filter(f => !isPdf(f)), mainPdf, ...files.filter(isPdf)]
}

// Keep the built PDF out of `git status` locally, without touching the repo.
async function excludeOutput($: EngineInterface, p: Project) {
  const top = await $.process.run(['git', '-C', p.dir, 'rev-parse', '--show-toplevel'], { timeoutMs: 10000 })
  if (top.exitCode !== 0) {
    return
  }
  const root = top.stdout.trim()
  const file = `${root}/.git/info/exclude`
  const line = '/' + rel({ ...p, dir: root }, pdfOf(p))
  const text: string = (await $.fs.exists(file)) ? await $.fs.read(file) : ''
  if (!text.split('\n').includes(line)) {
    await $.fs.write(file, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`)
  }
}

async function newestSource($: EngineInterface, p: Project): Promise<number> {
  let newest = 0
  for (const f of p.files.filter(x => SOURCE.test(x))) {
    if (await $.fs.exists(f)) {
      newest = Math.max(newest, (await $.fs.stat(f)).mtimeMs)
    }
  }

  return newest
}

async function errorLines($: EngineInterface, p: Project): Promise<string> {
  const log = p.main.replace(/\.tex$/, '.log')
  if (!(await $.fs.exists(log))) {
    return 'The build failed before LaTeX wrote a log.'
  }
  const lines = (await $.fs.read(log)).split('\n')
  const out: string[] = []
  lines.forEach((line: string, i: number) => {
    if (line.startsWith('!') && out.length < 6) {
      out.push(line)
      const at = lines.slice(i + 1, i + 12).find((l: string) => /^l\.\d+/.test(l))
      if (at !== undefined) {
        out.push(at)
      }
    }
  })

  return out.length > 0 ? out.join('\n') : 'The build failed; see the .log file.'
}

async function sendPdf($: EngineInterface) {
  const p = await read($, project)
  if (p === null || !(await $.fs.exists(pdfOf(p)))) {
    await update($, note, () => 'There is no PDF yet: recompile first.')
    return
  }
  try {
    const s = await read($, status)
    const sent = await $.tool.call({
      tool: 'SendUserFile',
      files: [pdfOf(p)],
      status: 'normal',
      display: 'render',
      caption: s.phase === 'ok' ? `Built ${s.detail}` : 'Last successful build',
    })
    if (sent.deny !== undefined) {
      await update($, note, () => `Could not show the PDF: ${sent.deny}`)
    } else {
      shouldSend = false
    }
  } catch (err) {
    await update($, note, () => `Could not show the PDF: ${String(err)}`)
  }
}

async function build($: EngineInterface, why: 'edit' | 'pane' | 'start' | 'turn'): Promise<void> {
  const p = await read($, project)
  if (p === null) {
    return
  }
  if (isBuilding) {
    isPending = true
    return
  }
  isBuilding = true
  lastBuildAt = await $.clock.now()
  await update($, status, s => ({ ...s, phase: 'building' as const, at: lastBuildAt }))
  const argv = ['latexmk', '-pdf', '-shell-escape', '-interaction=nonstopmode', '-halt-on-error', '-file-line-error']
  if (wasFailed) {
    argv.push('-g')
  }
  argv.push(p.main.slice(p.dir.length + 1))
  let next: BuildStatus
  try {
    const ran = await $.process.run(argv, { cwd: p.dir, timeoutMs: 600000 })
    const pages = /Output written on .*?\((\d+) pages?/.exec(ran.stdout + ran.stderr)
    if (ran.exitCode === 0) {
      wasFailed = false
      next = { phase: 'ok', at: await $.clock.now(), detail: pages ? `${pages[1]} pages` : 'up to date' }
    } else {
      wasFailed = true
      next = { phase: 'failed', at: await $.clock.now(), detail: await errorLines($, p) }
    }
  } catch (err) {
    wasFailed = true
    next = { phase: 'failed', at: await $.clock.now(), detail: `latexmk could not run: ${String(err)}` }
  }
  await update($, status, () => next)
  isBuilding = false
  if (isPending) {
    isPending = false
    return build($, why)
  }
  if (next.phase === 'ok') {
    if (why === 'pane') {
      await sendPdf($)
    } else if (why !== 'start') {
      shouldSend = true
    }
  }
}

// The pieces a file too long for one editor is opened in: the preamble and
// each part or chapter, scrolled freely; a piece still too long is cut at its
// sections, then at lines.
function sectionsOf(lines: string[]): OpenFile['sections'] {
  const size = (from: number, to: number) => lines.slice(from, to).join('\n').length
  const title = (i: number) => (lines[i] ?? '').trim().replace(/\s+/g, ' ').slice(0, 70)
  const levelAt = (i: number) => LEVEL[HEADING.exec(lines[i] ?? '')?.[1] ?? ''] ?? 9
  const top: number[] = []
  lines.forEach((_, i) => levelAt(i) <= 2 && top.push(i))
  const starts = [0, ...top.filter(i => i > 0)]
  const out: OpenFile['sections'] = []
  starts.forEach((from, k) => {
    const to = starts[k + 1] ?? lines.length
    const name = from === 0 && levelAt(0) > 2 ? 'Preamble' : title(from)
    // Cut points inside the piece: its sections, then every line.
    const cuts: number[] = []
    for (let i = from + 1; i < to; i++) {
      if (levelAt(i) === 3) {
        cuts.push(i)
      }
    }
    let at = from
    while (at < to) {
      let end = to
      if (size(at, to) > WHOLE_LIMIT) {
        const fit = cuts.filter(c => c > at && size(at, c) <= WHOLE_LIMIT).at(-1)
        end = fit ?? at + 1
        while (fit === undefined && end < to && size(at, end + 1) <= WHOLE_LIMIT) {
          end++
        }
      }
      const label = at === from ? name : `${name} (cont., ${title(at)})`
      out.push({ label: `L${at + 1}-${end}  ${label}`, from: at, to: end, level: 0 })
      at = end
    }
  })

  return out
}

// The pieces around the current one, cut to what a Select holds.
function piecesNear(sections: OpenFile['sections'], current: number) {
  const at = Math.max(0, sections.findIndex(x => x.from === current))
  const start = Math.min(Math.max(0, at - MAX_OPTIONS / 2), Math.max(0, sections.length - MAX_OPTIONS))

  return sections.slice(start, start + MAX_OPTIONS)
}

async function openFile($: EngineInterface, path: string, from?: number) {
  const text: string = await $.fs.read(path)
  draft = null
  if (text.length <= WHOLE_LIMIT) {
    const lines = text.split('\n')
    await update($, open, () => ({
      path, section: 'whole', from: 0, to: lines.length, text, isWhole: true, sections: [],
    }))
  } else {
    const lines = text.split('\n')
    const sections = sectionsOf(lines)
    const pick = sections.find(s => s.from === from) ?? sections[0] ?? { label: 'whole', from: 0, to: lines.length }
    await update($, open, () => ({
      path,
      section: pick.label,
      from: pick.from,
      to: pick.to,
      text: lines.slice(pick.from, pick.to).join('\n'),
      isWhole: false,
      sections,
    }))
  }
  await update($, note, () => '')
}

async function save($: EngineInterface) {
  const o = await read($, open)
  if (o === null || draft === null) {
    await update($, note, () => 'Nothing changed.')
    return
  }
  const current: string = await $.fs.read(o.path)
  const lines = current.split('\n')
  if (lines.slice(o.from, o.to).join('\n') !== o.text) {
    await update($, note, () => 'The file changed since you opened it (maybe Claude edited it). Reopen it, then edit again.')
    return
  }
  const fresh = draft.split('\n')
  await $.fs.write(o.path, [...lines.slice(0, o.from), ...fresh, ...lines.slice(o.to)].join('\n'))
  await openFile($, o.path, o.from)
  await update($, note, () => `Saved ${o.path.split('/').pop()}.`)
  void build($, 'pane')
}

// The folder the chat is in, then the one above it: in a cloud session the
// chat can sit in one repository while the document is in another beside it.
async function start($: EngineInterface, cwd: string) {
  const parent = cwd.slice(0, cwd.lastIndexOf('/')) || '/'
  let p = await findProject($, cwd)
  if (p === null && parent !== cwd && parent !== '/') {
    p = await findProject($, parent)
  }
  await update($, project, () => p)
  if (p === null) {
    return
  }
  await excludeOutput($, p).catch(() => undefined)
  const pdf = pdfOf(p)
  const isStale = !(await $.fs.exists(pdf)) || (await $.fs.stat(pdf)).mtimeMs < (await newestSource($, p))
  if (isStale) {
    void build($, 'start')
  } else {
    await update($, status, () => ({ phase: 'ok', at: 0, detail: 'up to date' }))
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'latex', description: 'Open the LaTeX panel: files, editor, build status' })
    await $.command.register({ name: 'latex-build', description: 'Recompile the main LaTeX file and show the PDF' })
    await start($, e.cwd).catch(err => update($, note, () => `Could not scan for LaTeX files: ${String(err)}`))
    if ((await read($, project)) !== null) {
      void $.ui.open({ id: PANE, title: 'LaTeX' })
    }

    return next(e)
  })

  on('command.run', { command: 'latex' }, async $ => {
    const p = await read($, project)
    if (p === null) {
      await start($, await $.session.cwd())
    }
    await $.ui.open({ id: PANE, title: 'LaTeX', focus: true })

    return { text: 'LaTeX panel opened.' }
  })

  on('command.run', { command: 'latex-build' }, async $ => {
    await build($, 'pane')
    const s = await read($, status)

    return { text: s.phase === 'ok' ? `Built: ${s.detail}.` : `Build failed:\n${s.detail}` }
  })

  // Every edit Claude makes to a source file triggers a rebuild.
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if ((e.tool === 'Edit' || e.tool === 'Write') && ran.deny === undefined && ran.isError !== true) {
      const p = await read($, project)
      if (p !== null && e.file_path.startsWith(p.dir + '/') && SOURCE.test(e.file_path)) {
        const files = p.files.includes(e.file_path) ? p.files : await listFiles($, p.dir, p.main)
        if (files !== p.files) {
          await update($, project, x => (x === null ? x : { ...x, files }))
        }
        // Many edits in a row make one build, shortly after the last.
        const mine = ++generation
        $.clock.after(800, () => {
          if (mine === generation) {
            void build($, 'edit')
          }
        })
      }
    }

    return ran
  }).catch(($, e, next) => next(e))

  // At the end of a turn: catch edits made any other way (sed, scripts),
  // then show the fresh PDF once, rather than after every single edit.
  on('turn.complete', async ($, e, next) => {
    const p = await read($, project)
    if (p !== null) {
      if (!isBuilding && (await newestSource($, p)) > lastBuildAt) {
        await build($, 'turn')
      }
      while (isBuilding) {
        await $.clock.sleep(500)
      }
      if (shouldSend && (await read($, status)).phase === 'ok') {
        await sendPdf($)
      }
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Select, Input } = $.ui.resolve(e)
    const p = await read($, project)
    const message = await read($, note)
    if (p === null) {
      return (
        <Box flexDirection="column">
          <Text dimColor>No main .tex file (one with \documentclass and \begin{'{document}'}) found here.</Text>
          <Button key="rescan" label="Scan again" onPress={async () => {
            await start($, await $.session.cwd())
            if ((await read($, project)) === null) {
              await update($, note, () => 'Still no main .tex file.')
            }
          }} />
          {message !== '' && <Text dimColor>{message}</Text>}
        </Box>
      )
    }
    const s = await read($, status)
    const o = await read($, open)
    const shared = sharedStart(p)
    const time = s.at > 0 ? new Date(s.at).toLocaleTimeString() : ''
    const label =
      s.phase === 'building' ? 'Building...' :
      s.phase === 'ok' ? `Built: ${s.detail}${time ? ` at ${time}` : ''}` :
      s.phase === 'failed' ? 'Build failed' : 'Not built yet'
    const bodyRows = (e.props as { scroll?: { bodyRows?: number } }).scroll?.bodyRows ?? 30

    return (
      <Box flexDirection="column" gap="sm">
        <Box flexDirection="row" gap="sm">
          <Box flexDirection="column" flexGrow={1}>
            <Text bold>{rel(p, p.main)}</Text>
            <Text color={s.phase === 'failed' ? 'error' : s.phase === 'ok' ? 'success' : undefined} dimColor={s.phase === 'idle'}>
              {label}
            </Text>
          </Box>
          <Button key="build" label="Recompile" hotkey="r" onPress={() => void build($, 'pane')} />
        </Box>
        {s.phase === 'failed' && (
          <Box mono>
            <Text color="error">{s.detail}</Text>
          </Box>
        )}
        <Select
          key="file"
          label="File"
          value={o?.path}
          options={p.files.slice(0, MAX_OPTIONS).map(f => ({ value: f, label: labelOf(p, f, shared) }))}
          onSelect={value => void (value.endsWith('.pdf') ? requestPdf($, value) : openFile($, value))}
        />
        {o !== null && !o.isWhole && (
          <Select
            key="section"
            label="Part"
            value={String(o.from)}
            options={piecesNear(o.sections, o.from).map(x => ({ value: String(x.from), label: x.label }))}
            onSelect={value => void openFile($, o.path, Number(value))}
          />
        )}
        {o !== null && (
          <Input
            key={`edit:${o.path}:${o.from}:${o.text.length}`}
            rows={Math.max(8, bodyRows - 14)}
            value={o.text}
            submitLabel="save"
            onInput={value => {
              draft = value
            }}
            onSubmit={value => {
              draft = value
              void save($)
            }}
          />
        )}
        {o !== null && (
          <Box flexDirection="row" gap="sm">
            <Text dimColor>
              {o.isWhole ? 'Whole file' : `Lines ${o.from + 1}-${o.to}`}. Enter saves and recompiles.
            </Text>
            <Button key="save" label="Save" hotkey="s" onPress={() => void save($)} />
            <Button key="close" label="Close" onPress={() => void update($, open, () => null)} />
          </Box>
        )}
        {message !== '' && <Text dimColor>{message}</Text>}
      </Box>
    )
  })
}
