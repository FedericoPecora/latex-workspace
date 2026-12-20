import { EditorView, basicSetup } from 'codemirror';
import { EditorState, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { StreamLanguage } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { indentWithTab } from '@codemirror/commands';
import { GitHub, GitHubError, blobSha, type Snapshot, type Change } from './github';
import { blobs, drafts, prefs, type Draft } from './store';
import { Engine, type CompileResult } from './engine';
import { parseLog, type Problem } from './logparse';
import { PdfView } from './pdfview';
import { SyncTeX } from './synctex';
import { AssistantPane } from './assistant';
import type { AgentHost } from './agent';

// ---------- small DOM helpers ----------
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...kids: (Node | string | null | false)[]) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) (e as any)[k.toLowerCase()] = v;
    else if (k === 'class') e.className = v;
    else if (v !== false && v != null) e.setAttribute(k, String(v));
  }
  for (const k of kids) if (k) e.append(k);
  return e;
}
const enc = new TextEncoder();
const dec = new TextDecoder();

const TEXT_EXT = /\.(tex|sty|cls|bib|bst|bbx|cbx|lbx|dbx|dtx|ins|ltx|clo|cfg|def|fd|txt|md|tikz|pgf|dat|csv|tsv|lua|py|sh|yml|yaml|json|xml|svg|dot|gv|mp|asy|bbl|idx|ind|ist|gitignore|latexmkrc|ldf|tbl|log|aux|toc|org|rst|html|css|js)$|(^|\/)(README|LICENSE|Makefile|\.latexmkrc)[^/]*$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
const MAX_COMPILE_FILE = 40 * 1024 * 1024;

// ---------- state ----------
interface FileInfo { path: string; sha: string | null; size: number } // sha null: added here, not on GitHub yet
const S = {
  gh: null as GitHub | null,
  repo: '',
  branch: '',
  snap: null as Snapshot | null,
  files: new Map<string, FileInfo>(),
  drafts: new Map<string, Draft>(),
  open: '' as string,
  states: new Map<string, EditorState>(),
  main: '',
  openDirs: new Set<string>(prefs.get<string[]>('openDirs', [])),
  lastPdf: null as Uint8Array | null,
  sync: null as SyncTeX | null,
  lastResult: null as CompileResult | null,
  lastError: '',
  problems: [] as Problem[],
  compiling: false,
  pending: false,
};
const engine = new Engine();
let view: EditorView;
let pdf: PdfView;

// ---------- settings ----------
interface RepoSettings { main?: string; engine: 'auto' | 'pdftex' | 'xetex' | 'luatex'; auto: boolean; shellEscape: boolean; commitPdf: boolean }
const repoSettings = (): RepoSettings => ({ engine: 'auto', auto: true, shellEscape: false, commitPdf: false, ...prefs.get(`repo.${S.repo}`, {}) });
const saveRepoSettings = (s: Partial<RepoSettings>) => prefs.set(`repo.${S.repo}`, { ...repoSettings(), ...s });

// ---------- status ----------
function status(text: string, kind: '' | 'busy' | 'ok' | 'err' = '') {
  const s = $('#status');
  s.textContent = text;
  s.className = kind;
}

function fail(e: unknown) {
  console.error(e);
  const msg = e instanceof GitHubError && e.status === 401 ? 'GitHub refused the token. Check it in Settings.' : String((e as Error)?.message || e);
  status(msg, 'err');
}

// ---------- file contents ----------
async function original(path: string): Promise<Uint8Array> {
  const f = S.files.get(path);
  if (!f || !f.sha) return new Uint8Array();
  const cached = await blobs.get(f.sha);
  if (cached) return cached;
  const bytes = await S.gh!.blob(S.repo, f.sha);
  await blobs.put(f.sha, bytes);
  return bytes;
}

async function contents(path: string): Promise<Uint8Array> {
  const d = S.drafts.get(path);
  if (d && d.contents) return d.contents;
  return original(path);
}

function isText(path: string, bytes?: Uint8Array) {
  if (TEXT_EXT.test(path)) return true;
  if (!bytes) return false;
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return false;
  return true;
}

/** Downloads every file the compile needs that isn't cached yet, a few at a time. */
async function prefetch() {
  const todo = [...S.files.values()].filter(f => f.sha && f.size <= MAX_COMPILE_FILE);
  let done = 0;
  const missing: FileInfo[] = [];
  for (const f of todo) if (!(await blobs.get(f.sha!))) missing.push(f);
  if (!missing.length) return;
  const queue = [...missing];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      await original(f.path);
      status(`Downloading files from GitHub… ${++done}/${missing.length}`, 'busy');
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
}

// ---------- repository ----------
async function openRepo(full: string, branch?: string) {
  const gh = S.gh!;
  status(`Opening ${full}…`, 'busy');
  const info = await gh.repo(full);
  branch = branch || info.default_branch;
  S.repo = full; S.branch = branch;
  S.states.clear(); S.open = ''; S.lastPdf = null;
  prefs.set('last', { repo: full, branch });
  history.replaceState(null, '', `#${full}@${encodeURIComponent(branch)}`);
  $('#repo-name').textContent = full;
  const sel = $<HTMLSelectElement>('#branch');
  sel.replaceChildren(el('option', { value: branch }, branch));
  gh.branches(full).then(bs => {
    sel.replaceChildren(...bs.map(b => el('option', { value: b, selected: b === branch }, b)));
  }).catch(() => undefined);
  $('#readonly').hidden = info.permissions?.push !== false;
  await refresh();
  await prefetch();
  await chooseMain();
  const last = prefs.get<string>(`open.${S.repo}`, '');
  const first = S.files.has(last) ? last : S.main;
  renderTree();
  if (first) await openFile(first);
  compile();
}

/** Reads the branch again. Drafts stay; one whose file changed on GitHub since it
 *  was started is flagged, so committing it is a choice, not an accident. */
async function refresh() {
  const snap = await S.gh!.snapshot(S.repo, S.branch);
  S.snap = snap;
  S.files = new Map(snap.entries.map(e => [e.path, { path: e.path, sha: e.sha, size: e.size }]));
  S.drafts = new Map((await drafts.all(S.repo, S.branch)).map(d => [d.path, d]));
  for (const d of S.drafts.values()) if (!S.files.has(d.path) && d.contents) S.files.set(d.path, { path: d.path, sha: null, size: d.contents.length });
  for (const d of S.drafts.values()) if (d.contents === null) S.files.delete(d.path);
  if (snap.truncated) status('This repository is too large to list in full; some files are missing.', 'err');
  else status(`${S.repo} @ ${S.branch} · ${snap.commit.slice(0, 7)}`);
  renderTree();
  updateCommitButton();
}

function conflicted(path: string) {
  const d = S.drafts.get(path);
  const f = S.snap?.entries.find(e => e.path === path);
  return !!d && (d.base ?? null) !== (f?.sha ?? null);
}

async function chooseMain() {
  const s = repoSettings();
  if (s.main && S.files.has(s.main)) { S.main = s.main; return; }
  const candidates = [...S.files.keys()].filter(p => /\.tex$/i.test(p));
  const mains: string[] = [];
  await Promise.all(candidates.map(async p => {
    const t = dec.decode(await contents(p));
    if (/^[^%\n]*\\documentclass/m.test(t) && /\\begin\s*\{document\}/.test(t)) mains.push(p);
  }));
  // A main file at the top of the repository wins over one in a subfolder.
  mains.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  S.main = mains[0] || candidates[0] || '';
}

// ---------- tree ----------
/** Long names often share a start (notes-2024.tex, notes-2025.tex): keep both ends. */
function shorten(name: string, max = 30) {
  return name.length <= max ? name : name.slice(0, 11) + '…' + name.slice(-(max - 12));
}

function renderTree() {
  const root = $('#tree');
  const dirs = new Map<string, string[]>();
  const all = [...S.files.keys()].sort();
  for (const p of all) {
    const parts = p.split('/');
    for (let i = 0; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const self = parts.slice(0, i + 1).join('/');
      if (!dirs.has(parent)) dirs.set(parent, []);
      const list = dirs.get(parent)!;
      const key = i === parts.length - 1 ? self : self + '/';
      if (!list.includes(key)) list.push(key);
    }
  }
  const draw = (dir: string, depth: number): HTMLElement[] => {
    const kids = (dirs.get(dir) || []).sort((a, b) => (+!a.endsWith('/') - +!b.endsWith('/')) || a.localeCompare(b));
    const out: HTMLElement[] = [];
    for (const k of kids) {
      const pad = { style: `padding-left:${8 + depth * 14}px` };
      if (k.endsWith('/')) {
        const d = k.slice(0, -1);
        const open = S.openDirs.has(d);
        out.push(el('div', { class: 'row dir', ...pad, onclick: () => { open ? S.openDirs.delete(d) : S.openDirs.add(d); prefs.set('openDirs', [...S.openDirs]); renderTree(); } },
          el('span', { class: 'twisty' }, open ? '▾' : '▸'), d.split('/').pop()!));
        if (open) out.push(...draw(d, depth + 1));
      } else {
        const name = k.split('/').pop()!;
        const f = S.files.get(k)!;
        const marks = [k === S.main ? el('span', { class: 'mark main', title: 'Main file' }, '★') : null,
          S.drafts.has(k) ? el('span', { class: 'mark changed', title: f.sha ? 'Changed, not committed' : 'New, not committed' }, f.sha ? '●' : '+') : null,
          conflicted(k) && f.sha ? el('span', { class: 'mark conflict', title: 'Also changed on GitHub since you started editing' }, '⚠') : null];
        out.push(el('div', { class: 'row file' + (k === S.open ? ' active' : ''), ...pad, title: k, onclick: () => openFile(k).catch(fail) },
          el('span', { class: 'name' }, shorten(name)), ...marks));
      }
    }
    return out;
  };
  root.replaceChildren(...draw('', 0));
}

// ---------- editor ----------
function editorExtensions(path: string): Extension[] {
  return [
    basicSetup,
    EditorView.lineWrapping,
    keymap.of([
      { key: 'Mod-s', preventDefault: true, run: () => { compile(true); return true; } },
      { key: 'Mod-Enter', preventDefault: true, run: () => { compile(true); return true; } },
      { key: 'Mod-.', preventDefault: true, run: () => { $('#to-pdf').click(); return true; } },
      indentWithTab,
    ]),
    /\.(tex|sty|cls|bib|dtx|ltx|bbx|cbx|def|fd|clo|cfg|tikz)$/i.test(path) ? StreamLanguage.define(stex) : [],
    EditorView.updateListener.of(u => { if (u.docChanged) edited(path, u.state); }),
  ];
}

async function openFile(path: string, line?: number) {
  if (!S.files.has(path)) { status(`${path} is not in this repository.`, 'err'); return; }
  if (S.open && view) S.states.set(S.open, view.state);
  const bytes = await contents(path);
  const box = $('#editor-body');
  $('#path').textContent = path;
  S.open = path;
  prefs.set(`open.${S.repo}`, path);
  renderTree();
  if (!isText(path, bytes)) {
    view?.dom.remove();
    const info = el('div', { class: 'binary' });
    if (IMAGE_EXT.test(path)) {
      const url = URL.createObjectURL(new Blob([bytes.slice()], { type: path.endsWith('.svg') ? 'image/svg+xml' : 'image/' + path.split('.').pop() }));
      info.append(el('img', { src: url, alt: path }));
    }
    info.append(el('p', {}, `${path} · ${(bytes.length / 1024).toFixed(1)} KB · not a text file`));
    box.replaceChildren(info);
    return;
  }
  let st = S.states.get(path);
  if (!st) st = EditorState.create({ doc: dec.decode(bytes), extensions: editorExtensions(path) });
  if (!view) { view = new EditorView({ state: st, parent: box }); (window as any).__lwView = view; }
  else { view.setState(st); }
  if (!box.contains(view.dom)) box.replaceChildren(view.dom);
  if (line) {
    const l = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines));
    view.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: 'center' }) });
  }
  view.focus();
}

const saveTimers = new Map<string, number>();
let compileTimer = 0;
function edited(path: string, state: EditorState) {
  S.states.set(path, state);
  clearTimeout(saveTimers.get(path));
  saveTimers.set(path, window.setTimeout(() => saveDraft(path, enc.encode(state.doc.toString())).catch(fail), 300));
  if (repoSettings().auto) {
    clearTimeout(compileTimer);
    compileTimer = window.setTimeout(() => compile(), 1500);
  }
}

async function saveDraft(path: string, bytes: Uint8Array | null) {
  const f = S.files.get(path);
  const base = S.snap?.entries.find(e => e.path === path)?.sha ?? null;
  if (bytes && f?.sha && (await blobSha(bytes)) === f.sha) {
    S.drafts.delete(path);
    await drafts.del(S.repo, S.branch, path);
  } else {
    const prev = S.drafts.get(path);
    const d: Draft = { path, contents: bytes, base: prev ? prev.base : base, at: Date.now() };
    S.drafts.set(path, d);
    await drafts.put(S.repo, S.branch, d);
  }
  updateCommitButton();
  renderTree();
}

function updateCommitButton() {
  const n = S.drafts.size;
  const b = $<HTMLButtonElement>('#commit');
  b.textContent = n ? `Commit (${n})` : 'Commit';
  b.disabled = !n;
}

// ---------- compile ----------
function detectDriver(mainText: string): 'pdftex_bibtex8' | 'xetex_bibtex8_dvipdfmx' | 'luahbtex_bibtex8' {
  const e = repoSettings().engine;
  if (e === 'xetex') return 'xetex_bibtex8_dvipdfmx';
  if (e === 'luatex') return 'luahbtex_bibtex8';
  if (e === 'pdftex') return 'pdftex_bibtex8';
  if (/^[^%\n]*\\usepackage(\[[^\]]*\])?\{[^}]*\b(fontspec|unicode-math)\b/m.test(mainText)) return 'xetex_bibtex8_dvipdfmx';
  return 'pdftex_bibtex8';
}

let mapFile: Promise<Uint8Array> | null = null;

/** Saves drafts still being typed, so a compile or commit sees the latest text. */
async function flushDrafts() {
  for (const [p, st] of S.states) if (S.drafts.has(p) || saveTimers.has(p)) {
    clearTimeout(saveTimers.get(p));
    saveTimers.delete(p);
    const t = st.doc.toString();
    const d = S.drafts.get(p);
    if (!S.files.has(p)) continue;
    if (!d || !d.contents || dec.decode(d.contents) !== t) await saveDraft(p, enc.encode(t));
  }
}

async function compile(now = false) {
  clearTimeout(compileTimer);
  if (!S.main) { status('No main .tex file found. Pick one in Settings.', 'err'); return; }
  if (S.compiling) { S.pending = true; return; }
  S.compiling = true;
  S.pending = false;
  void now;
  const t0 = performance.now();
  const tick = setInterval(() => status(`Compiling ${S.main}… ${Math.round((performance.now() - t0) / 1000)} s`, 'busy'), 1000);
  status(`Compiling ${S.main}…`, 'busy');
  $('#compile').classList.add('busy');
  try {
    await flushDrafts();
    await prefetch();
    const files = [];
    let biblatex = false;
    for (const f of S.files.values()) {
      if (f.size > MAX_COMPILE_FILE) continue;
      const bytes = await contents(f.path);
      if (/\.(tex|sty|cls)$/i.test(f.path)) {
        const t = dec.decode(bytes);
        if (/^[^%\n]*\\usepackage(\[[^\]]*\])?\{biblatex\}/m.test(t) && !/backend\s*=\s*bibtex/.test(t)) biblatex = true;
      }
      files.push({ path: f.path, contents: bytes });
    }
    if (!S.files.has('pdftex.map')) {
      mapFile ??= fetch('tl/pdftex.map').then(r => r.arrayBuffer()).then(b => new Uint8Array(b));
      files.push({ path: 'pdftex.map', contents: await mapFile });
    }
    const mainText = dec.decode(await contents(S.main));
    const res = await engine.compile({ files, main: S.main, driver: detectDriver(mainText), biber: biblatex ? true : null, shellEscape: repoSettings().shellEscape });
    showResult(res);
  } catch (e) {
    S.lastResult = null;
    S.lastError = String((e as Error)?.message || e);
    fail(e);
  } finally {
    clearInterval(tick);
    $('#compile').classList.remove('busy');
    S.compiling = false;
    if (S.pending) compile();
  }
}

function showResult(r: CompileResult) {
  S.lastResult = r;
  S.problems = parseLog(r.log, S.main);
  const errors = S.problems.filter(p => p.level === 'error');
  if (r.pdf) {
    S.lastPdf = r.pdf;
    pdf.show(r.pdf).catch(fail);
    S.sync = null;
    if (r.synctex) SyncTeX.parse(r.synctex, new Set(S.files.keys())).then(x => { S.sync = x; }).catch(e => console.warn('synctex', e));
  }
  const secs = (r.ms / 1000).toFixed(0);
  if (r.ok) status(`Built in ${secs} s · ${errors.length ? errors.length + ' errors · ' : ''}${S.problems.filter(p => p.level === 'warning').length} warnings`, 'ok');
  else status(`Failed after ${secs} s · ${errors.length || 'see log for'} errors${r.pdf ? '' : ' · showing the last good PDF'}`, 'err');
  $('#log-text').textContent = r.log + (r.ok ? '' : '\n\n==== engine transcript\n' + r.transcript);
  renderProblems(!r.ok);
}

function renderProblems(open: boolean) {
  const list = $('#problems-list');
  const counts = { error: 0, warning: 0, badbox: 0 };
  for (const p of S.problems) counts[p.level]++;
  $('#problems-summary').textContent = `${counts.error} errors · ${counts.warning} warnings · ${counts.badbox} bad boxes`;
  const order = { error: 0, warning: 1, badbox: 2 };
  const items = [...S.problems].sort((a, b) => order[a.level] - order[b.level]).slice(0, 500);
  list.replaceChildren(...items.map(p => el('div', {
    class: `problem ${p.level}`,
    onclick: () => openFile(S.files.has(p.file) ? p.file : S.main, p.line ?? undefined).catch(fail),
  }, el('span', { class: 'where' }, `${p.file}${p.line ? ':' + p.line : ''}`), el('span', { class: 'msg' }, p.message))));
  if (open) $<HTMLDetailsElement>('#problems').open = true;
}

// ---------- commit ----------
async function commitDialog() {
  const dlg = $<HTMLDialogElement>('#commit-dialog');
  const list = $('#commit-files');
  const s = repoSettings();
  const pdfPath = S.main.replace(/\.tex$/i, '.pdf');
  list.replaceChildren(...[...S.drafts.values()].sort((a, b) => a.path.localeCompare(b.path)).map(d =>
    el('label', { class: 'change' }, el('input', { type: 'checkbox', checked: true, value: d.path }),
      el('span', {}, `${d.contents === null ? 'delete' : S.snap?.entries.some(e => e.path === d.path) ? 'edit' : 'add'} ${d.path}`),
      conflicted(d.path) ? el('em', {}, ' also changed on GitHub; committing replaces that version') : null,
      el('button', { type: 'button', class: 'link', onclick: async (e: Event) => { e.preventDefault(); await discard(d.path); commitDialog(); } }, 'discard'))));
  $('#commit-pdf-label').textContent = `Also commit the built PDF as ${pdfPath}`;
  $<HTMLInputElement>('#commit-pdf').checked = s.commitPdf && !!S.lastPdf;
  $<HTMLInputElement>('#commit-pdf').disabled = !S.lastPdf;
  if (!dlg.open) dlg.showModal();
  if (!S.drafts.size) dlg.close();
}

async function discard(path: string) {
  S.drafts.delete(path);
  await drafts.del(S.repo, S.branch, path);
  S.states.delete(path);
  const onGitHub = S.snap?.entries.find(e => e.path === path);
  if (onGitHub) S.files.set(path, { path, sha: onGitHub.sha, size: onGitHub.size });
  else S.files.delete(path);
  if (S.open === path) { S.open = ''; if (S.files.has(path)) await openFile(path); }
  updateCommitButton(); renderTree();
}

async function doCommit() {
  const message = $<HTMLTextAreaElement>('#commit-message').value.trim();
  if (!message) { $<HTMLTextAreaElement>('#commit-message').focus(); return; }
  const chosen = [...document.querySelectorAll<HTMLInputElement>('#commit-files input:checked')].map(i => i.value);
  const withPdf = $<HTMLInputElement>('#commit-pdf').checked && !!S.lastPdf;
  saveRepoSettings({ commitPdf: withPdf });
  if (!chosen.length && !withPdf) return;
  $<HTMLDialogElement>('#commit-dialog').close();
  try {
    await commitChanges(chosen, withPdf, message);
    $<HTMLTextAreaElement>('#commit-message').value = '';
  } catch (e) {
    if (e instanceof GitHubError && e.status === 422) status('The branch has new commits on GitHub. Press Refresh, then commit again.', 'err');
    else fail(e);
  }
}

/** Commits these drafts (and the PDF) to the branch; returns the new commit's sha. */
async function commitChanges(paths: string[], withPdf: boolean, message: string): Promise<string> {
  const changes: Change[] = paths.map(p => ({ path: p, contents: S.drafts.get(p)!.contents }));
  if (withPdf && S.lastPdf) changes.push({ path: S.main.replace(/\.tex$/i, '.pdf'), contents: S.lastPdf });
  status(`Committing ${changes.length} file${changes.length > 1 ? 's' : ''}…`, 'busy');
  const sha = await S.gh!.commit(S.repo, S.branch, S.snap!, changes, message);
  for (const c of changes) {
    if (c.contents) await blobs.put(await blobSha(c.contents), c.contents);
    if (paths.includes(c.path)) { S.drafts.delete(c.path); await drafts.del(S.repo, S.branch, c.path); }
  }
  await refresh();
  status(`Committed ${sha.slice(0, 7)} to ${S.branch}`, 'ok');
  return sha;
}

// ---------- file operations ----------
async function newFile() {
  const dir = S.open.includes('/') ? S.open.slice(0, S.open.lastIndexOf('/') + 1) : '';
  const path = prompt('New file path', dir + 'untitled.tex')?.trim().replace(/^\/+/, '');
  if (!path) return;
  if (S.files.has(path)) { await openFile(path); return; }
  S.files.set(path, { path, sha: null, size: 0 });
  await saveDraft(path, new Uint8Array());
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) S.openDirs.add(parts.slice(0, i).join('/'));
  await openFile(path);
}

async function uploadFiles(list: FileList) {
  const dir = S.open.includes('/') ? S.open.slice(0, S.open.lastIndexOf('/') + 1) : '';
  const where = prompt('Upload into folder', dir);
  if (where === null) return;
  const prefix = where.trim().replace(/^\/+|\/+$/g, '');
  for (const f of Array.from(list)) {
    const path = (prefix ? prefix + '/' : '') + f.name;
    const bytes = new Uint8Array(await f.arrayBuffer());
    S.files.set(path, { path, sha: S.files.get(path)?.sha ?? null, size: bytes.length });
    S.states.delete(path);
    await saveDraft(path, bytes);
  }
  if (prefix) S.openDirs.add(prefix);
  renderTree();
  if (repoSettings().auto) compile();
}

async function deleteFile() {
  if (!S.open || !confirm(`Delete ${S.open}? It is removed on GitHub when you commit.`)) return;
  const path = S.open;
  S.files.delete(path);
  S.states.delete(path);
  if (S.snap?.entries.some(e => e.path === path)) await saveDraft(path, null);
  else { S.drafts.delete(path); await drafts.del(S.repo, S.branch, path); updateCommitButton(); }
  S.open = '';
  $('#editor-body').replaceChildren();
  $('#path').textContent = '';
  renderTree();
}


// ---------- the assistant's view of the project ----------
/** Waits until no compile is running or queued. */
async function compileIdle() {
  while (S.compiling || S.pending) await new Promise(r => setTimeout(r, 100));
}

function buildSummary(): string {
  const r = S.lastResult;
  if (!r) return S.lastError ? `failed: ${S.lastError}` : 'not compiled yet';
  const n = (l: Problem['level']) => S.problems.filter(p => p.level === l).length;
  return `${r.ok ? 'succeeded' : 'FAILED'} (${S.main}), ${n('error')} errors, ${n('warning')} warnings, ${n('badbox')} bad boxes${r.pdf ? '' : ', no PDF'}`;
}

/** Replaces a file's text the way typing would: one change from the first to the
 *  last differing character, so the cursor stays put and Ctrl+Z undoes it. */
function applyText(state: EditorState, text: string) {
  const old = state.doc.toString();
  let a = 0;
  while (a < old.length && a < text.length && old[a] === text[a]) a++;
  let b = 0;
  while (b < old.length - a && b < text.length - a && old[old.length - 1 - b] === text[text.length - 1 - b]) b++;
  return { from: a, to: old.length - b, insert: text.slice(a, text.length - b) };
}

let pane: AssistantPane;
const host: AgentHost = {
  context() {
    const line = S.open && view?.dom.isConnected ? view.state.doc.lineAt(view.state.selection.main.head).number : null;
    return { repo: S.repo, branch: S.branch, main: S.main, open: S.open, line, changed: [...S.drafts.keys()].sort(), build: buildSummary() };
  },
  listFiles() {
    const out = [...S.files.values()].map(f => {
      const d = S.drafts.get(f.path);
      return { path: f.path, size: d?.contents?.length ?? f.size, state: !f.sha ? 'new' : d ? 'changed' : '' };
    });
    for (const d of S.drafts.values()) if (d.contents === null) out.push({ path: d.path, size: 0, state: 'deleted' });
    return out.sort((a, b) => a.path.localeCompare(b.path));
  },
  async readText(path) {
    if (!S.files.has(path)) return null;
    if (S.open === path && view?.dom.isConnected) return view.state.doc.toString();
    const st = S.states.get(path);
    if (st) return st.doc.toString();
    const bytes = await contents(path);
    return isText(path, bytes) ? dec.decode(bytes) : null;
  },
  async writeText(path, text) {
    if (!S.files.has(path)) {
      S.files.set(path, { path, sha: null, size: 0 });
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) S.openDirs.add(parts.slice(0, i).join('/'));
    }
    S.files.get(path)!.size = enc.encode(text).length;
    if (S.open === path && view?.dom.isConnected) {
      view.dispatch({ changes: applyText(view.state, text), userEvent: 'input.assistant' });
      return; // the update listener saves the draft
    }
    const st = S.states.get(path);
    if (st) { edited(path, st.update({ changes: applyText(st, text) }).state); return; }
    await saveDraft(path, enc.encode(text));
  },
  async deleteFile(path) {
    if (!S.files.has(path)) throw new Error(`${path}: no such file`);
    S.files.delete(path);
    S.states.delete(path);
    if (S.snap?.entries.some(e => e.path === path)) await saveDraft(path, null);
    else { S.drafts.delete(path); await drafts.del(S.repo, S.branch, path); updateCommitButton(); }
    if (S.open === path) { S.open = ''; $('#editor-body').replaceChildren(); $('#path').textContent = ''; }
    renderTree();
  },
  async compile() {
    clearTimeout(compileTimer);
    await compileIdle();
    await compile(true);
    await compileIdle();
    const r = S.lastResult;
    const order = { error: 0, warning: 1, badbox: 2 };
    const problems = [...S.problems].sort((a, b) => order[a.level] - order[b.level])
      .map(p => `${p.level} ${p.file}${p.line ? ':' + p.line : ''}: ${p.message}`);
    const log = r?.log ?? '';
    return { ok: !!r?.ok, summary: `Build ${buildSummary()}.`, problems, logTail: log.slice(-6000) };
  },
  async openFile(path, line) {
    if (!S.files.has(path)) throw new Error(`${path}: no such file`);
    await openFile(path, line);
  },
  async commit(message, includePdf) {
    await flushDrafts();
    const paths = [...S.drafts.keys()].sort();
    if (!paths.length && !(includePdf && S.lastPdf)) return 'Nothing to commit: there are no changes.';
    const items = paths.map(p => `${S.drafts.get(p)!.contents === null ? 'delete' : S.files.get(p)?.sha ? 'change' : 'add'} ${p}${conflicted(p) ? ' (changed on GitHub since)' : ''}`);
    if (includePdf && S.lastPdf) items.push(`add the PDF as ${S.main.replace(/\.tex$/i, '.pdf')}`);
    const ok = await pane.approve(`Commit to ${S.repo} @ ${S.branch}: “${message.split('\n')[0]}”`, items);
    if (!ok) return 'The user declined the commit. Nothing was committed.';
    try {
      const sha = await commitChanges(paths, includePdf, message);
      return `Committed ${sha.slice(0, 7)} to ${S.branch}: ${paths.length} file(s)${includePdf ? ' and the PDF' : ''}.`;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 422) throw new Error('The branch has new commits on GitHub. The user must press Refresh before committing.');
      throw e;
    }
  },
};

// ---------- dialogs: sign-in, repository, settings ----------
async function signIn(token: string) {
  const api = prefs.get<string>('api', 'https://api.github.com');
  const gh = new GitHub(token, api);
  const me = await gh.user();
  S.gh = gh;
  prefs.set('token', token);
  $('#who').textContent = me.login;
  return gh;
}

async function repoDialog() {
  const dlg = $<HTMLDialogElement>('#repo-dialog');
  const list = $('#repo-list');
  const filter = $<HTMLInputElement>('#repo-filter');
  list.replaceChildren(el('p', {}, 'Loading…'));
  if (!dlg.open) dlg.showModal();
  const repos = await S.gh!.repos().catch(e => { fail(e); return []; });
  const draw = () => {
    const q = filter.value.toLowerCase();
    list.replaceChildren(...repos.filter(r => r.full_name.toLowerCase().includes(q)).slice(0, 200).map(r =>
      el('button', { class: 'repo', onclick: () => { dlg.close(); openRepo(r.full_name).catch(fail); } },
        el('span', {}, r.full_name), el('small', {}, r.private ? 'private' : 'public'))));
    if (!list.children.length) list.append(el('p', {}, 'No repository matches. Type owner/name and press Enter to open it directly.'));
  };
  filter.oninput = draw;
  filter.onkeydown = e => {
    if (e.key === 'Enter' && /^[\w.-]+\/[\w.-]+$/.test(filter.value.trim())) { dlg.close(); openRepo(filter.value.trim()).catch(fail); }
  };
  draw();
  filter.focus();
}

function settingsDialog() {
  const dlg = $<HTMLDialogElement>('#settings-dialog');
  const s = repoSettings();
  const main = $<HTMLSelectElement>('#set-main');
  const texs = [...S.files.keys()].filter(p => /\.tex$/i.test(p)).sort();
  main.replaceChildren(...texs.map(p => el('option', { value: p, selected: p === S.main }, p)));
  $<HTMLSelectElement>('#set-engine').value = s.engine;
  $<HTMLInputElement>('#set-auto').checked = s.auto;
  $<HTMLInputElement>('#set-shell').checked = s.shellEscape;
  $<HTMLInputElement>('#set-token').value = '';
  const key = prefs.get<string | null>('anthropicKey', null);
  $<HTMLInputElement>('#set-anthropic').value = '';
  $<HTMLInputElement>('#set-anthropic').placeholder = key ? `saved (…${key.slice(-4)}); type to replace` : 'sk-ant-… (kept in this browser only)';
  $('#forget-anthropic').hidden = !key;
  dlg.showModal();
}

function applySettings() {
  const main = $<HTMLSelectElement>('#set-main').value;
  saveRepoSettings({
    main: main || undefined,
    engine: $<HTMLSelectElement>('#set-engine').value as RepoSettings['engine'],
    auto: $<HTMLInputElement>('#set-auto').checked,
    shellEscape: $<HTMLInputElement>('#set-shell').checked,
  });
  const key = $<HTMLInputElement>('#set-anthropic').value.trim();
  if (key) prefs.set('anthropicKey', key);
  const token = $<HTMLInputElement>('#set-token').value.trim();
  if (token) signIn(token).catch(fail);
  if (main && main !== S.main) { S.main = main; renderTree(); }
  compile();
}

// ---------- splitters ----------
function splitter(handle: HTMLElement, prop: string, min: number, sign: 1 | -1) {
  const root = document.documentElement;
  const saved = prefs.get<number | null>(prop, null);
  if (saved) root.style.setProperty(prop, saved + 'px');
  handle.onpointerdown = e => {
    handle.setPointerCapture(e.pointerId);
    const start = e.clientX;
    const startW = parseFloat(getComputedStyle(root).getPropertyValue(prop)) || 300;
    document.body.classList.add('dragging');
    handle.onpointermove = m => {
      const w = Math.max(min, startW + sign * (m.clientX - start));
      root.style.setProperty(prop, w + 'px');
    };
    handle.onpointerup = () => {
      handle.onpointermove = null;
      document.body.classList.remove('dragging');
      prefs.set(prop, parseFloat(getComputedStyle(root).getPropertyValue(prop)));
    };
  };
}

// ---------- start ----------
async function boot() {
  pdf = new PdfView($('#pdf'));
  pane = new AssistantPane(host);
  $('#forget-anthropic').onclick = () => { prefs.set('anthropicKey', null); $('#forget-anthropic').hidden = true; $<HTMLInputElement>('#set-anthropic').placeholder = 'sk-ant-… (kept in this browser only)'; };
  pdf.onPages = n => { $('#pages').textContent = `${n} pages`; };
  pdf.onClick = (page, x, y) => {
    const hit = S.sync?.toSource(page, x, y);
    if (hit) openFile(hit.path, hit.line).catch(fail);
    else status(S.sync ? 'No source line for that spot (it may come from a package).' : 'Compile first to link the PDF to the source.');
  };
  pdf.onHistory = can => { $('#pdf-back').hidden = !can; };
  $('#pdf-back').onclick = () => pdf.back();
  window.addEventListener('keydown', e => {
    if (e.altKey && e.key === 'ArrowLeft' && !$('#pdf-back').hidden) { e.preventDefault(); pdf.back(); }
  });
  $('#to-pdf').onclick = () => {
    if (!view || !S.open) return;
    const line = view.state.doc.lineAt(view.state.selection.main.head).number;
    const at = S.sync?.toPdf(S.open, line);
    if (at) pdf.reveal(at.page, at.x, at.y, at.w, at.h);
    else status(S.sync ? `Nothing typeset from ${S.open} near line ${line}.` : 'Compile first to link the source to the PDF.');
  };
  splitter($('#split-left'), '--files-w', 140, 1);
  splitter($('#split-right'), '--pdf-w', 260, -1);

  $('#compile').onclick = () => compile(true);
  $('#commit').onclick = () => commitDialog().catch(fail);
  $('#commit-go').onclick = e => { e.preventDefault(); doCommit(); };
  $('#refresh').onclick = () => refresh().then(prefetch).then(() => compile()).catch(fail);
  $('#repo-name').onclick = () => repoDialog().catch(fail);
  $('#settings').onclick = () => settingsDialog();
  $('#settings-save').onclick = () => applySettings();
  $('#new-file').onclick = () => newFile().catch(fail);
  $('#delete-file').onclick = () => deleteFile().catch(fail);
  $<HTMLInputElement>('#upload').onchange = e => { const t = e.target as HTMLInputElement; if (t.files?.length) uploadFiles(t.files).catch(fail); t.value = ''; };
  $('#zoom-in').onclick = () => pdf.zoomBy(1.2);
  $('#zoom-out').onclick = () => pdf.zoomBy(1 / 1.2);
  $('#zoom-fit').onclick = () => pdf.setZoom('width');
  $('#download').onclick = () => {
    if (!S.lastPdf) return;
    const a = el('a', { href: URL.createObjectURL(new Blob([S.lastPdf.slice()], { type: 'application/pdf' })), download: S.main.split('/').pop()!.replace(/\.tex$/i, '.pdf') });
    a.click();
  };
  $<HTMLSelectElement>('#branch').onchange = e => openRepo(S.repo, (e.target as HTMLSelectElement).value).catch(fail);
  $('#signout').onclick = () => { prefs.set('token', null); location.reload(); };
  window.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'Enter')) { e.preventDefault(); compile(true); }
  });

  engine.start().catch(e => status('The TeX engine failed to start: ' + e.message, 'err'));
  if ('serviceWorker' in navigator && !prefs.get('noSW', false)) navigator.serviceWorker.register('sw.js').catch(() => undefined);

  const token = prefs.get<string | null>('token', null);
  if (!token) {
    const dlg = $<HTMLDialogElement>('#login-dialog');
    dlg.showModal();
    await new Promise<void>(res => {
      $('#login-go').onclick = async e => {
        e.preventDefault();
        try { await signIn($<HTMLInputElement>('#login-token').value.trim()); dlg.close(); res(); }
        catch (err) { $('#login-error').textContent = String((err as Error).message); }
      };
    });
  } else {
    await signIn(token).catch(e => { fail(e); throw e; });
  }
  const m = location.hash.match(/^#([\w.-]+\/[\w.-]+)(?:@(.+))?$/);
  const last = prefs.get<{ repo: string; branch: string } | null>('last', null);
  if (m) await openRepo(m[1], m[2] ? decodeURIComponent(m[2]) : undefined);
  else if (last) await openRepo(last.repo, last.branch);
  else await repoDialog();
}

boot().catch(fail);
(window as any).__lw = S; // for tests and the curious
