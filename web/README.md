# LaTeX Workspace: a LaTeX editor in the browser, on top of a GitHub repository

Open a repository, edit its `.tex` files, and see the PDF beside them. TeX runs
in your browser (TeX Live 2026 compiled to WebAssembly), so nothing is installed
on your computer and nothing is cloned to it. The repository stays on GitHub: the
editor reads files with GitHub's API and commits your changes back to the branch.

## Using it

1. Open the site (see [Publishing](#publishing)).
2. Sign in with a GitHub **fine-grained personal access token**
   ([create one](https://github.com/settings/personal-access-tokens/new)):
   *Repository access*: the repositories you write in;
   *Permissions → Contents*: **Read and write**.
   The token stays in this browser's local storage and is sent only to GitHub.
3. Pick a repository. The editor finds the main file (a `.tex` with
   `\documentclass` and `\begin{document}`, preferring the top folder), opens it
   and compiles it. Change it in **Settings** if it guessed wrong.

- **Files**: the repository's tree. ★ marks the main file, ● a changed file, + a
  new one, ⚠ a file that also changed on GitHub since you started editing it.
  **New**, **Upload** (images, `.bib` files, anything) and **Delete** stay local until you commit.
- **Editing**: every keystroke is kept in the browser (IndexedDB), so closing
  the tab loses nothing. The document recompiles 1.5 s after you stop typing
  (turn this off in Settings); **Ctrl+S** or **Ctrl+Enter** compiles now.
- **PDF**: keeps its scroll position across recompiles. If a compile fails, the
  last good PDF stays and **Problems** lists the errors; click one to jump to its line.
- **Source ⇄ PDF** (SyncTeX): **double-click** the PDF (or Ctrl/Cmd+click) to open
  the source file it came from at that line. **Show in PDF →** (Ctrl+.) marks
  the cursor's line in the PDF.
- **Links in the PDF**: a single click follows a link. Internal ones (`\ref`,
  `\cite`, the table of contents) scroll there, and **← Back** (Alt+←) returns;
  web and mail links open in a new tab. Links to files or programs are not followed.
- **Assistant** (bottom pane, **Ctrl+J**): Claude, working on the open
  repository. It can list, search, read, edit, create and delete files, compile
  and read the errors, open a file in the editor, and commit. Its edits are
  drafts like yours: they appear in the editor at once, Ctrl+Z undoes them, and
  the commit dialog can discard them. It commits only after you press
  **Approve** on the card it shows in the chat. It needs an Anthropic API key
  (Claude Console → API keys, entered in Settings, kept in this browser);
  usage is billed to that Console account, not to a Claude subscription.
  Choose Opus 5.5, Sonnet 5.5 or Haiku 5.5 in the pane.
- **Commit**: choose the changes, write a message, and optionally commit the
  built PDF too (as `<main>.pdf` next to the main file). If someone else pushed
  to the branch meanwhile, the commit is refused, never forced: press **Refresh**, then commit again.
- **Branch**: the selector at the top switches branches; drafts are kept per branch.

The first visit downloads the engine and the basic TeX Live bundle (about 160 MB);
the browser keeps them, and every other TeX Live file is fetched only when a
document needs it, then kept too. A first compile of a large document takes a
while; later ones reuse everything.

## What the engine supports

- pdfLaTeX (default), XeLaTeX (chosen automatically when the document loads
  `fontspec` or `unicode-math`) and LuaLaTeX, set in Settings.
- BibTeX, and Biber for `biblatex` (detected automatically), `makeindex`, and
  reruns until references settle.
- Any package in TeX Live's LaTeX, latex-recommended, latex-extra, recommended
  fonts, XeTeX and LuaTeX collections, plus those listed in
  [`texlive/packages.txt`](texlive/packages.txt). Packages and fonts in the
  repository itself (a `.sty` next to the document, say) are used first.
- XeLaTeX and LuaLaTeX find fonts in TeX Live **by file name**
  (`\setmainfont{texgyrepagella}[Extension=.otf, UprightFont=*-regular, …]`),
  not by family name, since the browser has no system font catalogue.
- Shell escape can be turned on in Settings, but only the few commands the
  engine emulates run: there is no shell in a browser, so `dot2tex`, `minted`
  (Pygments) and the like do not. Commit their output (as `dot2texi` users can
  with pre-built `.tex` figures) instead.

## Adding TeX Live packages

A document that needs a package the site lacks stops with
``! LaTeX Error: File `foo.sty' not found``. Add the package's TeX Live name (or
a whole `collection-…`) to [`texlive/packages.txt`](texlive/packages.txt) and
push: the site rebuilds with it. GitHub Pages caps a site at 1 GB, so packages
are added in the file's order until the budget in the workflow is used; the
workflow run's summary lists any that did not fit.

## Publishing

The site is built and published by [`.github/workflows/pages.yml`](../.github/workflows/pages.yml)
on every push to `main` that touches `web/`. One-time setup:

1. The repository must be **public** (GitHub Pages on a free plan needs it; the
   AGPL licence of the TeX engine also asks for the source to be public).
2. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Run the workflow (Actions → Editor site → Run workflow), or push.

The editor is then at `https://<owner>.github.io/<repository>/`.

## How it works

- `tools/build_texlive.py` lays out the site's TeX side: the BusyTeX engine
  (`engine/`), and every TeX Live file not in the preloaded basic bundle as its
  own file under `tl/f/`, with `tl/index.json` mapping file names to paths. It
  patches the engine so that when TeX can't find a file, it fetches it from that
  tree, and so that Biber writes LaTeX macros rather than raw non-ASCII
  characters to the `.bbl` (the WebAssembly Biber garbles them otherwise).
- `tools/fetch_ctan.py` downloads the packages in `texlive/packages.txt` from CTAN.
- `src/` is the editor (TypeScript, CodeMirror 6, pdf.js), bundled by `build.mjs`.
- `sw.js` keeps the engine and fetched TeX files in the browser's cache.
- `src/synctex.ts` reads the engine's SyncTeX output for the PDF ⇄ source jumps.
- `src/agent.ts` is the assistant: a tool-use loop on the Claude Messages API,
  called from the page with the user's key, its tools acting on the editor's
  files (`src/main.ts`, `host`). Requests use Claude's server-side fallbacks, so
  a request one model declines can be answered by another.

## Developing

```bash
npm ci
mkdir -p assets && curl -fsSL https://github.com/TeXlyre/texlyre-busytex/releases/download/assets-v1.4.1/busytex-assets.tar.gz | tar -xz -C assets
pip install lz4
python tools/build_texlive.py --assets assets/busytex --out site
node build.mjs site
```

Serve `site/` with any static server. `node test/e2e.mjs site <a LaTeX project's git folder>`
runs the end-to-end test in headless Chromium against a mock GitHub API: sign in,
open, compile, edit and recompile, commit with the PDF, reload, a refused stale
commit, SyncTeX both ways, PDF links, the assistant (against a scripted stand-in
for the Claude API) editing, compiling and committing after approval, and a
compile error followed to its line.

## Licence

The TeX engine is [texlyre-busytex](https://github.com/TeXlyre/texlyre-busytex)
(AGPL-3.0), with the changes described above; TeX Live's files keep their own licences.
