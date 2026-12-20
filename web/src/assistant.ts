// The assistant pane along the bottom of the window: a chat with Claude, whose
// tool calls show as lines you can open, and whose commits wait for your approval.

import { Agent, AgentHost, AgentView, MODELS } from './agent';
import { prefs } from './store';

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;

function esc(s: string) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/** A small, safe subset of Markdown: code blocks, inline code, bold, italics, lists, headings. */
export function markdown(src: string): string {
  const out: string[] = [];
  const parts = src.split(/^```[^\n]*\n?/m);
  parts.forEach((part, i) => {
    if (i % 2) { out.push(`<pre><code>${esc(part.replace(/\n$/, ''))}</code></pre>`); return; }
    let list = false;
    for (const raw of part.split('\n')) {
      let line = esc(raw)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>');
      const item = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(line);
      if (item) {
        if (!list) { out.push('<ul>'); list = true; }
        out.push(`<li>${item[2]}</li>`);
        continue;
      }
      if (list) { out.push('</ul>'); list = false; }
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      if (h) line = `<b>${h[2]}</b>`;
      out.push(line ? `<p>${line}</p>` : '');
    }
    if (list) out.push('</ul>');
  });
  return out.join('');
}

export class AssistantPane implements AgentView {
  private log = $('#chat-log');
  private input = $<HTMLTextAreaElement>('#chat-input');
  private agent: Agent;

  constructor(host: AgentHost) {
    const model = $<HTMLSelectElement>('#chat-model');
    model.replaceChildren(...MODELS.map(m => Object.assign(document.createElement('option'), { value: m.id, textContent: m.label })));
    model.value = prefs.get('agentModel', MODELS[0].id);
    model.onchange = () => prefs.set('agentModel', model.value);

    this.agent = new Agent(host, this,
      () => prefs.get<string | null>('anthropicKey', null),
      () => model.value,
      () => prefs.get<string | undefined>('anthropicBase', undefined));

    $('#chat-send').onclick = () => this.submit();
    $('#chat-stop').onclick = () => this.agent.stop();
    $('#chat-new').onclick = () => { this.agent.reset(); this.log.replaceChildren(); this.hello(); };
    this.input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); }
    });
    $('#chat-toggle').onclick = () => this.toggle();
    $('#assistant-button').onclick = () => this.toggle();
    window.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') { e.preventDefault(); this.toggle(); }
    });
    this.resizer();
    this.toggle(prefs.get('chatOpen', false));
    this.hello();
  }

  toggle(open?: boolean) {
    const pane = $('#assistant');
    const now = open ?? pane.classList.contains('collapsed');
    pane.classList.toggle('collapsed', !now);
    $('#chat-toggle').textContent = now ? '▾' : '▴';
    $('#chat-toggle').title = now ? 'Collapse (Ctrl+J)' : 'Expand (Ctrl+J)';
    prefs.set('chatOpen', now);
    if (now) this.input.focus();
  }

  private hello() {
    if (prefs.get<string | null>('anthropicKey', null)) return;
    const box = this.add('note', '');
    box.innerHTML = 'The assistant is Claude, called from this page with your own Anthropic API key (from the Claude Console; usage is billed to that account). Its edits are drafts, like yours, and its commits wait for your approval. ';
    const b = Object.assign(document.createElement('button'), { className: 'link', textContent: 'Add a key' });
    b.onclick = () => this.askKey();
    box.append(b);
  }

  private askKey() {
    const key = prompt('Anthropic API key (stored in this browser only)')?.trim();
    if (key) { prefs.set('anthropicKey', key); this.add('note', 'Key saved in this browser. You can change it in Settings.'); }
  }

  private submit() {
    const text = this.input.value.trim();
    if (!text || this.agent.running) return;
    if (!prefs.get<string | null>('anthropicKey', null)) { this.askKey(); if (!prefs.get('anthropicKey', null)) return; }
    this.input.value = '';
    void this.agent.send(text);
  }

  private add(cls: string, html: string) {
    const d = document.createElement('div');
    d.className = `msg ${cls}`;
    d.innerHTML = html;
    this.log.appendChild(d);
    this.scroll();
    return d;
  }

  private scroll() {
    const l = this.log;
    if (l.scrollHeight - l.scrollTop - l.clientHeight < 120) l.scrollTop = l.scrollHeight;
  }

  // ---------- AgentView ----------
  user(text: string) {
    this.add('user', esc(text).replace(/\n/g, '<br>'));
    this.log.scrollTop = this.log.scrollHeight;
  }

  assistant() {
    let text = '';
    let box: HTMLElement | null = null;
    return (delta: string) => {
      text += delta;
      box ??= this.add('assistant', '');
      box.innerHTML = markdown(text);
      this.scroll();
    };
  }

  tool(name: string, summary: string) {
    const d = document.createElement('details');
    d.className = 'msg tool running';
    d.innerHTML = `<summary><span class="tname">${esc(name)}</span> ${esc(summary)}</summary>`;
    this.log.appendChild(d);
    this.scroll();
    return (result: string, isError: boolean) => {
      d.classList.remove('running');
      if (isError) d.classList.add('error');
      const pre = document.createElement('pre');
      pre.textContent = result.length > 20000 ? result.slice(0, 20000) + '\n…' : result;
      d.appendChild(pre);
    };
  }

  busy(on: boolean) {
    $('#assistant').classList.toggle('busy', on);
    $<HTMLButtonElement>('#chat-stop').hidden = !on;
    $<HTMLButtonElement>('#chat-send').hidden = on;
  }

  error(text: string) { this.add('error', esc(text)); }

  /** An approval card in the chat. Resolves true when the user approves. */
  approve(title: string, items: string[]): Promise<boolean> {
    if ($('#assistant').classList.contains('collapsed')) this.toggle(true);
    const d = this.add('approve', `<b>${esc(title)}</b><ul>${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>`);
    const row = document.createElement('div');
    row.className = 'actions';
    const yes = Object.assign(document.createElement('button'), { className: 'primary', textContent: 'Approve' });
    const no = Object.assign(document.createElement('button'), { textContent: 'Decline' });
    row.append(yes, no);
    d.append(row);
    this.log.scrollTop = this.log.scrollHeight;
    return new Promise(resolve => {
      const done = (ok: boolean) => {
        row.replaceChildren(Object.assign(document.createElement('span'), { className: ok ? 'ok' : 'muted', textContent: ok ? 'Approved' : 'Declined' }));
        resolve(ok);
      };
      yes.onclick = () => done(true);
      no.onclick = () => done(false);
    });
  }

  private resizer() {
    const handle = $('#split-bottom');
    const root = document.documentElement;
    const saved = prefs.get<number | null>('--chat-h', null);
    if (saved) root.style.setProperty('--chat-h', saved + 'px');
    handle.onpointerdown = e => {
      if ($('#assistant').classList.contains('collapsed')) return;
      handle.setPointerCapture(e.pointerId);
      const start = e.clientY;
      const startH = $('#assistant').getBoundingClientRect().height;
      document.body.classList.add('dragging-v');
      handle.onpointermove = m => {
        const h = Math.min(window.innerHeight * 0.8, Math.max(120, startH - (m.clientY - start)));
        root.style.setProperty('--chat-h', h + 'px');
      };
      handle.onpointerup = () => {
        handle.onpointermove = null;
        document.body.classList.remove('dragging-v');
        prefs.set('--chat-h', parseFloat(getComputedStyle(root).getPropertyValue('--chat-h')));
      };
    };
  }
}
