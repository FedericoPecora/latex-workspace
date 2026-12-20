// SyncTeX: links between PDF positions and source lines, from the .synctex(.gz)
// file pdfTeX writes beside the PDF. Positions here are in PDF points from the
// page's top-left corner, as pdf.js draws it at scale 1.

interface Rec { page: number; file: number; line: number; x: number; y: number; w: number; h: number; d: number; box: boolean }

export class SyncTeX {
  private files = new Map<number, string>(); // tag -> project path ('' outside the project)
  private recs: Rec[] = [];

  static async parse(bytes: Uint8Array, projectPaths: Set<string>): Promise<SyncTeX> {
    const gz = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const text = gz
      ? await new Response(new Blob([bytes.slice()]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
      : new TextDecoder().decode(bytes);
    const s = new SyncTeX();
    let unit = 1, xoff = 0, yoff = 0, mag = 1000, page = 0;
    // Scaled points to PDF points (big points), with the magnification.
    const toBp = (v: number) => (v * unit * mag / 1000) / 65781.76;
    for (const line of text.split('\n')) {
      const c = line[0];
      if (c === 'I' && line.startsWith('Input:')) {
        const m = line.match(/^Input:(\d+):(.*)$/);
        if (m) s.files.set(+m[1], projectPath(m[2], projectPaths));
      } else if (c === '{') {
        page = parseInt(line.slice(1), 10);
      } else if ('[(hvxkg$'.includes(c) && page) {
        const m = line.slice(1).match(/^(\d+),(\d+):(-?\d+),(-?\d+)(?::(-?\d+),(-?\d+),(-?\d+))?/);
        if (!m) continue;
        const file = +m[1];
        if (!s.files.get(file)) continue; // only lines of the project's own files
        s.recs.push({
          page, file, line: +m[2],
          x: toBp(+m[3]) + xoff, y: toBp(+m[4]) + yoff,
          w: m[5] ? toBp(+m[5]) : 0, h: m[6] ? toBp(+m[6]) : 0, d: m[7] ? toBp(+m[7]) : 0,
          box: c === '[' || c === '(' || c === 'h' || c === 'v',
        });
      } else if (c === 'U' && line.startsWith('Unit:')) unit = +line.slice(5);
      else if (c === 'M' && line.startsWith('Magnification:')) mag = +line.slice(14) || 1000;
      else if (c === 'X' && line.startsWith('X Offset:')) xoff = toBp(+line.slice(9));
      else if (c === 'Y' && line.startsWith('Y Offset:')) yoff = toBp(+line.slice(9));
    }
    return s;
  }

  /** The source line typeset nearest to a point on a page. */
  toSource(page: number, x: number, y: number): { path: string; line: number } | null {
    const on = this.recs.filter(r => r.page === page);
    if (!on.length) return null;
    // The smallest horizontal box around the point is the line of text clicked;
    // the nearest position inside it says which source line made that part.
    let best: Rec | null = null, area = Infinity;
    for (const r of on) {
      if (!r.box || r.w <= 0) continue;
      if (x >= r.x && x <= r.x + r.w && y >= r.y - r.h - 1 && y <= r.y + r.d + 1) {
        const a = r.w * (r.h + r.d + 1);
        if (a < area) { area = a; best = r; }
      }
    }
    const pool = best ? on.filter(r => !r.box && Math.abs(r.y - best!.y) < 0.5 && r.x >= best!.x - 1 && r.x <= best!.x + best!.w + 1) : on;
    let pick = best, dist = Infinity;
    for (const r of pool.length ? pool : on) {
      const dd = Math.abs(r.x - x) + 4 * Math.abs(r.y - y); // a line above or below is further than a word aside
      if (dd < dist) { dist = dd; pick = r; }
    }
    return pick ? { path: this.files.get(pick.file)!, line: pick.line } : null;
  }

  /** Where a source line was typeset: its page and the box around it. */
  toPdf(path: string, line: number): { page: number; x: number; y: number; w: number; h: number } | null {
    const tags = [...this.files].filter(([, p]) => p === path).map(([t]) => t);
    if (!tags.length) return null;
    let bestLine = Infinity, hits: Rec[] = [];
    for (const r of this.recs) {
      if (!tags.includes(r.file)) continue;
      // The line itself, or else the nearest line after it that was typeset.
      const gap = r.line >= line ? r.line - line : Infinity;
      if (gap < bestLine) { bestLine = gap; hits = [r]; }
      else if (gap === bestLine) hits.push(r);
    }
    if (!hits.length) return null;
    const page = hits[0].page;
    const same = hits.filter(r => r.page === page);
    const boxes = same.filter(r => r.box && r.w > 0);
    const r = boxes.sort((a, b) => a.w * (a.h + a.d) - b.w * (b.h + b.d))[0] || same[0];
    return { page, x: r.x, y: r.y - (r.h || 10), w: r.w || 40, h: (r.h || 10) + (r.d || 2) };
  }
}

/** /home/web_user/project_dir/paper/./main.tex -> paper/main.tex, if that is a project file. */
function projectPath(p: string, project: Set<string>): string {
  const m = p.match(/project_dir\/(.*)$/);
  if (!m) return '';
  const parts: string[] = [];
  for (const seg of m[1].split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  let rel = parts.join('/');
  if (!project.has(rel) && project.has(rel + '.tex')) rel += '.tex';
  return project.has(rel) ? rel : '';
}
