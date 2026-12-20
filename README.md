# latex-workspace

A Claude Code mod for writing LaTeX with Claude. It adds a **LaTeX** side panel that:

- finds the project's main `.tex` file (the one with `\documentclass` and `\begin{document}`);
- lists the project's source files (`.tex`, `.sty`, `.cls`, `.bib`, `.bst`, and figure sources such as `.dot`, `.fig`, `.pdf_t`, `.tikz`) so you can open and edit them;
  a file opens whole in a scrollable editor; one over 90,000 characters (more than the panel holds) opens a whole part or chapter at a time, and a part that is itself too long is cut at its sections;
- recompiles with `latexmk -pdf -shell-escape` after every edit Claude makes to a source file, after every save in the panel, and at the end of each turn if sources changed any other way;
- keeps `<main>.pdf` built under its default name, shows it in the panel page by page (**Show PDF**), and puts it in the session's outputs at the end of a turn that rebuilt it;
- shows the first LaTeX errors with their line numbers when a build fails;
- adds the built PDF to the clone's local `.git/info/exclude`, so it never shows up as an untracked file (the repository itself is not changed).

## Using it

- `/latex` opens the panel; `/latex-build` recompiles and shows the PDF.
- In the panel: **Recompile** (`r`), **Show PDF** / **Hide PDF** (`p`), **Previous** / **Next** page (`,` / `.`), **Save** (`s`, or Enter in the editor). Hotkeys work while the panel has focus.
- Saving is refused if the file changed since you opened it, so an edit by Claude is never overwritten.

Needs a TeX installation with `latexmk` on the PATH (plus `biber`, `dot2tex` and Graphviz if the document uses them), and Poppler's `pdftoppm` and `pdfinfo` for the in-panel viewer.

## Install

At the prompt of a terminal session:

`/plugin install latex-workspace --marketplace FedericoPecora/latex-workspace`

From a shell:

`claude plugin install latex-workspace --marketplace FedericoPecora/latex-workspace`

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `FedericoPecora/latex-workspace`, then Add plugin.

This repository is private: installing it needs read access on GitHub and a git credential for github.com on the machine.

In a Claude Code cloud environment, add this repository to the environment's repositories and install it from the session's checkout in the setup script:

```bash
if [ -d latex-workspace ]; then
  claude plugin marketplace add ./latex-workspace
  claude plugin install latex-workspace@latex-workspace
fi
```
