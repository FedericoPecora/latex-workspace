// The TeX engine: BusyTeX's WebAssembly TeX Live in a worker. Only the basic
// bundle is preloaded; every other file TeX asks for comes from tl/ on demand.

export interface CompileInput {
  files: { path: string; contents: Uint8Array }[];
  main: string;
  driver: 'pdftex_bibtex8' | 'xetex_bibtex8_dvipdfmx' | 'luahbtex_bibtex8';
  biber: boolean | null;
  shellEscape: boolean;
}
export interface CompileResult { ok: boolean; pdf: Uint8Array | null; synctex: Uint8Array | null; log: string; transcript: string; ms: number }

const base = new URL('engine/', location.href).href;
const tl = new URL('tl/', location.href).href;

export class Engine {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private busy: Promise<unknown> = Promise.resolve();
  onPrint: (line: string) => void = () => {};

  start(): Promise<void> {
    if (this.ready) return this.ready;
    const w = new Worker(base + 'busytex_worker.js');
    this.worker = w;
    this.ready = new Promise((res, rej) => {
      const h = (e: MessageEvent) => {
        if (e.data.print) { this.onPrint(e.data.print); return; }
        w.removeEventListener('message', h);
        if (e.data.initialized) res(); else rej(new Error(e.data.exception || 'The TeX engine did not start'));
      };
      w.addEventListener('message', h);
    });
    w.postMessage({
      busytex_js: base + 'busytex.js', busytex_wasm: base + 'busytex.wasm',
      biber_js: base + 'biber.js', biber_wasm: base + 'biber.wasm', biber_data: base + 'biber.data',
      preload_data_packages_js: [base + 'texlive-basic.js'], data_packages_js: [], texmf_local: [], preload: true,
    });
    this.ready.catch(() => this.reset());
    return this.ready;
  }

  private readFile(path: string): Promise<string | null> {
    const w = this.worker!;
    return new Promise(res => {
      const h = (e: MessageEvent) => {
        if (e.data.print) return;
        w.removeEventListener('message', h);
        const f = (e.data.project_files || []).find((x: { path: string }) => x.path === path);
        res(f ? new TextDecoder().decode(f.contents) : null);
      };
      w.addEventListener('message', h);
      w.postMessage({ read_project_files: {} });
    });
  }

  private reset() {
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
  }

  compile(input: CompileInput): Promise<CompileResult> {
    const run = this.busy.then(() => this.run(input));
    this.busy = run.catch(() => undefined);
    return run;
  }

  private async run(input: CompileInput): Promise<CompileResult> {
    await this.start();
    const w = this.worker!;
    const t0 = performance.now();
    const transcript: string[] = [];
    const data: any = await new Promise(res => {
      const h = (e: MessageEvent) => {
        if (e.data.print) { transcript.push(e.data.print); this.onPrint(e.data.print); return; }
        w.removeEventListener('message', h);
        res(e.data);
      };
      w.addEventListener('message', h);
      w.postMessage({
        files: input.files, main_tex_path: input.main, bibtex: null, biber: input.biber, makeindex: true, rerun: true,
        verbose: 'silent', driver: input.driver, data_packages_js: [], remote_endpoint: tl, shell_escape: input.shellEscape,
      });
    });
    const ms = performance.now() - t0;
    if (data.exception) {
      this.reset(); // a crashed module is not reused
      return { ok: false, pdf: null, synctex: null, log: data.exception, transcript: transcript.join('\n'), ms };
    }
    const logs: any[] = data.logs || [];
    const tex = logs.filter(l => /^(pdf|xe|lua|luahb)latex /.test(l.cmd || ''));
    const last = tex[tex.length - 1];
    const failed = logs.find(l => l.exit_code !== 0);
    const pdf: Uint8Array | null = data.pdf && data.pdf.length ? data.pdf : null;
    let log = (failed && /latex /.test(failed.cmd || '') && failed.log) || (last && last.log) || '';
    if (!log || (failed && !/latex /.test(failed.cmd || ''))) {
      // The engine keeps the TeX log only from its last pass. When an earlier step
      // stops the run, the log is still in the worker's project folder.
      const texLog = await this.readFile(input.main.replace(/\.tex$/i, '.log'));
      if (texLog) log = texLog;
    }
    const extra = logs.filter(l => l.exit_code !== 0 && !/latex /.test(l.cmd || ''))
      .map(l => `\n\n==== ${l.cmd} (exit ${l.exit_code})\n${l.log || l.stdout || ''}\n${l.stderr || ''}`).join('');
    return { ok: (data.exit_code ?? 1) === 0 && !!pdf, pdf, synctex: data.synctex && data.synctex.length ? data.synctex : null, log: log + extra, transcript: transcript.join('\n'), ms };
  }
}
