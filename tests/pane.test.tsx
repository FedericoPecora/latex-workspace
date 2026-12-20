import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'latex-workspace',
  component: 'Pane',
  requestId: 'latex',
  props: {
    title: 'LaTeX',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const SEED: Record<string, unknown> = {
  project: { main: '/w/notes.tex', dir: '/w', files: ['/w/notes.tex', '/w/my.sty', '/w/fig/a.dot'] },
  status: { phase: 'failed', at: 1, detail: "! Undefined control sequence.\nl.12 \\foo" },
  open: {
    path: '/w/my.sty', section: 'whole', from: 0, to: 2,
    text: '\\usepackage{soul}\n', isWhole: true, sections: [],
  },
  note: '',
}
const SHAPES: Record<string, string> = { project: 'project-1', status: 'status-1', open: 'open-2' }

test('the pane lists files, the build error and the open file, on every surface', async ($, on) => {
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    const shape = SHAPES[key]
    const value = SEED[key]

    return { value: { value: shape ? { shape, value } : value, version: 1 } }
  })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect((await ui.find({ type: 'Text', text: /notes\.tex/ }))?.text).toBe('notes.tex')
    expect((await ui.find({ type: 'Text', text: /Undefined control/ }))?.text).toContain('l.12')
    expect(await ui.find({ type: 'Button', key: 'build' })).toBeTruthy()
    expect(await ui.find({ type: 'Input' })).toBeTruthy()
    await ui.unmount()
  }
})

test('a long file with many sections stays within what a Select holds', async ($, on) => {
  const sections = [{ label: 'Preamble', from: 0, to: 10, level: 0 }]
  for (let i = 0; i < 130; i++) {
    const from = 10 + i * 10
    sections.push({ label: `L${from + 1} s${i}`, from, to: from + 10, level: i % 20 === 0 ? 1 : 3 })
  }
  const open = {
    path: '/w/notes.tex', section: 'L901 s89', from: 900, to: 910,
    text: '\\section{s89}', isWhole: false, sections,
  }
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    const seed: Record<string, unknown> = { ...SEED, open }
    const shape = SHAPES[key]

    return { value: { value: shape ? { shape, value: seed[key] } : seed[key], version: 1 } }
  })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect(await ui.find({ type: 'Select', key: 'section' })).toBeTruthy()
    await ui.unmount()
  }
})

// A 1x1 PNG.
const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('Show PDF draws the page in the panel with page buttons', async ($, on) => {
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    const seed: Record<string, unknown> = {
      ...SEED,
      status: { phase: 'ok', at: 1, detail: '63 pages' },
      open: null,
      preview: { isOn: true, page: 2, pages: 63 },
    }
    const shapes: Record<string, string> = { ...SHAPES, preview: 'preview-1' }
    const shape = shapes[key]

    return { value: { value: shape ? { shape, value: seed[key] } : seed[key], version: 1 } }
  })
  on('fs.stat', () => ({ value: { kind: 'file', size: 10, mtimeMs: 5, isLink: false } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.read', () => ({ value: { base64: DOT } }))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect((await ui.find({ type: 'Text', text: /Page 2 of 63/ }))?.text).toBe('Page 2 of 63')
    expect(await ui.find({ type: 'Image', key: 'page' })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'next' })).toBeTruthy()
    await ui.unmount()
  }
})
