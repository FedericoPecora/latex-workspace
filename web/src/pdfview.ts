// A PDF viewer that keeps its place when the PDF is replaced, so a recompile
// doesn't jump you back to page 1. Pages draw as they scroll into view.

import * as pdfjs from 'pdfjs-dist';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', location.href).href;

export class PdfView {
  private doc: pdfjs.PDFDocumentProxy | null = null;
  private pages: HTMLDivElement[] = [];
  private drawn = new Map<number, number>(); // page -> scale drawn at
  private observer: IntersectionObserver;
  private zoom: number | 'width' = 'width';
  private generation = 0;
  onPages: (n: number) => void = () => {};
  /** A double click on a page, in PDF points from the page's top-left corner. */
  onClick: (page: number, x: number, y: number) => void = () => {};
  /** Called after a jump inside the PDF, with whether there is a place to go back to. */
  onHistory: (canGoBack: boolean) => void = () => {};
  private history: { page: number; frac: number; left: number }[] = [];

  constructor(private box: HTMLElement) {
    this.observer = new IntersectionObserver(es => {
      for (const e of es) if (e.isIntersecting) this.draw(+(e.target as HTMLElement).dataset.page!);
    }, { root: box, rootMargin: '600px 0px' });
    new ResizeObserver(() => { if (this.zoom === 'width') this.layout(true); }).observe(box);
    // A single click follows a link; a double click (or Ctrl/Cmd+click) asks for the source.
    const toSource = (e: MouseEvent) => {
      const page = (e.target as HTMLElement).closest('.pdf-page') as HTMLElement | null;
      if (!page) return;
      e.preventDefault();
      const r = page.getBoundingClientRect();
      const s = this.scale();
      this.onClick(+page.dataset.page!, (e.clientX - r.left) / s, (e.clientY - r.top) / s);
    };
    box.addEventListener('dblclick', e => { if (!(e.target as HTMLElement).closest('.pdf-link')) toSource(e); });
    box.addEventListener('click', e => {
      if (e.ctrlKey || e.metaKey) { toSource(e); return; }
      const link = (e.target as HTMLElement).closest('.pdf-link') as HTMLElement | null;
      if (link?.dataset.dest) { e.preventDefault(); void this.follow(JSON.parse(link.dataset.dest)); }
    });
  }

  /** Goes back to where the view was before the last link was followed. */
  back() {
    const a = this.history.pop();
    if (a) this.restore(a);
    this.onHistory(this.history.length > 0);
  }

  /** Follows an internal link: a named destination or an explicit one. */
  private async follow(dest: unknown) {
    const doc = this.doc;
    if (!doc) return;
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest as any[];
      if (!Array.isArray(d) || !d.length) return;
      const n = typeof d[0] === 'number' ? d[0] + 1 : (await doc.getPageIndex(d[0])) + 1;
      const holder = this.pages[n - 1];
      if (!holder || doc !== this.doc) return;
      // The spot on the page, from the destination's kind (PDF 32000, 12.3.2.2).
      const page = await doc.getPage(n);
      const v = page.getViewport({ scale: 1 });
      const kind = d[1]?.name;
      let x = 0, top: number | null = null;
      if (kind === 'XYZ') { x = d[2] ?? 0; top = d[3]; }
      else if (kind === 'FitH' || kind === 'FitBH') top = d[2];
      else if (kind === 'FitR') { x = d[2]; top = d[5]; }
      const y = top == null ? 0 : Math.max(0, v.convertToViewportPoint(x ?? 0, top)[1]);
      const a = this.anchor();
      if (a) { this.history.push(a); if (this.history.length > 50) this.history.shift(); }
      this.box.scrollTop = holder.offsetTop + y * this.scale() - 12;
      this.onHistory(true);
    } catch (e) {
      console.warn('pdf link', e);
    }
  }

  /** Lays the page's link annotations over it, sized in percent so zoom needs no redraw. */
  private async links(n: number, page: pdfjs.PDFPageProxy, holder: HTMLElement) {
    if (holder.dataset.links) return;
    holder.dataset.links = '1';
    const v = page.getViewport({ scale: 1 });
    for (const a of await page.getAnnotations({ intent: 'display' }) as any[]) {
      if (a.subtype !== 'Link') continue;
      const [x1, y1] = v.convertToViewportPoint(a.rect[0], a.rect[1]);
      const [x2, y2] = v.convertToViewportPoint(a.rect[2], a.rect[3]);
      const el = document.createElement('a');
      el.className = 'pdf-link';
      Object.assign(el.style, {
        left: `${Math.min(x1, x2) / v.width * 100}%`, top: `${Math.min(y1, y2) / v.height * 100}%`,
        width: `${Math.abs(x2 - x1) / v.width * 100}%`, height: `${Math.abs(y2 - y1) / v.height * 100}%`,
      });
      const url: string | undefined = a.url ?? a.unsafeUrl;
      if (a.dest) {
        el.dataset.dest = JSON.stringify(a.dest);
        el.href = '#';
        el.title = 'Go to the link\'s target (Alt+← to come back)';
      } else if (url && /^(https?:|mailto:)/i.test(url)) {
        el.href = url;
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
        el.title = url;
      } else continue; // file links, launch actions and the like are not followed
      holder.appendChild(el);
    }
    void n;
  }

  /** Scrolls a spot (PDF points) into view and marks it briefly. */
  reveal(page: number, x: number, y: number, w: number, h: number) {
    const holder = this.pages[page - 1];
    if (!holder) return;
    const s = this.scale();
    this.box.scrollTop = holder.offsetTop + y * s - this.box.clientHeight / 3;
    const mark = document.createElement('div');
    mark.className = 'sync-mark';
    Object.assign(mark.style, { left: `${x * s - 3}px`, top: `${y * s - 3}px`, width: `${w * s + 6}px`, height: `${h * s + 6}px` });
    holder.appendChild(mark);
    setTimeout(() => mark.remove(), 1600);
  }

  get pageCount() { return this.doc?.numPages ?? 0; }

  async show(bytes: Uint8Array) {
    const gen = ++this.generation;
    const anchor = this.anchor();
    const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
    if (gen !== this.generation) { doc.loadingTask.destroy(); return; }
    const old = this.doc;
    this.doc = doc;
    this.drawn.clear();
    this.observer.disconnect();
    this.history = [];
    this.onHistory(false);
    const sizes = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const v = (await doc.getPage(i)).getViewport({ scale: 1 });
      sizes.push([v.width, v.height]);
    }
    if (gen !== this.generation) return;
    this.box.replaceChildren();
    this.pages = sizes.map(([w, h], i) => {
      const d = document.createElement('div');
      d.className = 'pdf-page';
      d.dataset.page = String(i + 1);
      d.dataset.w = String(w); d.dataset.h = String(h);
      this.box.appendChild(d);
      this.observer.observe(d);
      return d;
    });
    this.layout(false);
    if (anchor) this.restore(anchor);
    old?.loadingTask.destroy();
    this.onPages(doc.numPages);
  }

  setZoom(z: number | 'width') {
    const a = this.anchor();
    this.zoom = z;
    this.layout(true);
    if (a) this.restore(a);
  }
  zoomBy(f: number) { this.setZoom(Math.min(4, Math.max(0.25, this.scale() * f))); }

  private scale(): number {
    if (this.zoom !== 'width') return this.zoom;
    const w = this.pages.length ? +this.pages[0].dataset.w! : 612;
    return Math.max(0.2, (this.box.clientWidth - 24) / w);
  }

  private layout(redraw: boolean) {
    const s = this.scale();
    for (const p of this.pages) {
      p.style.width = `${Math.floor(+p.dataset.w! * s)}px`;
      p.style.height = `${Math.floor(+p.dataset.h! * s)}px`;
    }
    if (redraw) {
      this.drawn.clear();
      for (const p of this.pages) { this.observer.unobserve(p); this.observer.observe(p); }
    }
  }

  /** Where the view is: which page is at the top, and how far down it. */
  private anchor(): { page: number; frac: number; left: number } | null {
    if (!this.pages.length) return null;
    const top = this.box.scrollTop;
    for (const p of this.pages) {
      if (p.offsetTop + p.offsetHeight > top) {
        return { page: +p.dataset.page!, frac: (top - p.offsetTop) / p.offsetHeight, left: this.box.scrollLeft };
      }
    }
    return null;
  }

  private restore(a: { page: number; frac: number; left: number }) {
    const p = this.pages[Math.min(a.page, this.pages.length) - 1];
    if (!p) return;
    this.box.scrollTop = p.offsetTop + a.frac * p.offsetHeight;
    this.box.scrollLeft = a.left;
  }

  private async draw(n: number) {
    const doc = this.doc;
    const holder = this.pages[n - 1];
    const s = this.scale();
    if (!doc || !holder || this.drawn.get(n) === s) return;
    this.drawn.set(n, s);
    const page = await doc.getPage(n);
    void this.links(n, page, holder).catch(e => console.warn('pdf links', e));
    const ratio = window.devicePixelRatio || 1;
    const v = page.getViewport({ scale: s * ratio });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(v.width); canvas.height = Math.floor(v.height);
    await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: v } as any).promise.catch(() => undefined);
    if (doc !== this.doc || this.drawn.get(n) !== s) return;
    holder.querySelector('canvas')?.remove();
    holder.prepend(canvas);
  }
}
