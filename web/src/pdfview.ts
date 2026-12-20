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

  constructor(private box: HTMLElement) {
    this.observer = new IntersectionObserver(es => {
      for (const e of es) if (e.isIntersecting) this.draw(+(e.target as HTMLElement).dataset.page!);
    }, { root: box, rootMargin: '600px 0px' });
    new ResizeObserver(() => { if (this.zoom === 'width') this.layout(true); }).observe(box);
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
    const ratio = window.devicePixelRatio || 1;
    const v = page.getViewport({ scale: s * ratio });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(v.width); canvas.height = Math.floor(v.height);
    await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: v } as any).promise.catch(() => undefined);
    if (doc !== this.doc || this.drawn.get(n) !== s) return;
    holder.replaceChildren(canvas);
  }
}
