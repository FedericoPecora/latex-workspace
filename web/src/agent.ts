// The assistant: Claude, called from this page with the user's own Anthropic API
// key, working on the open repository through the editor. Its edits are drafts
// like the user's own (shown in the editor, undone with Ctrl+Z, discarded in the
// commit dialog); a commit happens only after the user approves it in the chat.

import Anthropic from '@anthropic-ai/sdk';

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type Tool = Anthropic.Beta.Messages.BetaTool;
type ToolUse = Anthropic.Beta.Messages.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

export interface AgentHost {
  context(): { repo: string; branch: string; main: string; open: string; line: number | null; changed: string[]; build: string };
  listFiles(): { path: string; size: number; state: string }[];
  readText(path: string): Promise<string | null>;
  writeText(path: string, text: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
  compile(): Promise<{ ok: boolean; summary: string; problems: string[]; logTail: string }>;
  openFile(path: string, line?: number): Promise<void>;
  /** Asks the user; resolves with what happened, in words for the model. */
  commit(message: string, includePdf: boolean): Promise<string>;
}

export interface AgentView {
  user(text: string): void;
  /** A new assistant reply; returns a function that appends streamed text to it. */
  assistant(): (delta: string) => void;
  tool(name: string, summary: string): (result: string, isError: boolean) => void;
  busy(on: boolean): void;
  error(text: string): void;
}

export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
];

const SYSTEM = `You are an assistant inside a browser LaTeX editor. The user works on a LaTeX project kept in a GitHub repository; the editor shows its files on the left, the source in the middle, the compiled PDF on the right, and you in a pane at the bottom.

You work on the project with the tools. Your edits, like the user's, are drafts kept in the browser: they show up in the editor at once and reach GitHub only when committed. Commit only when the user asks for it; the user approves each commit.

How to work:
- Read before you edit: use search to find where something is, then read_file around it. Files can be long; read the part you need.
- Prefer edit_file (an exact, unique piece of text replaced by another) over write_file, which replaces a whole file.
- After changing anything that affects the output, compile and fix the errors you caused. Warnings that were there before are not yours to fix unless asked.
- Keep the author's style: their macros, spelling variant, citation and labelling conventions. Don't reformat text you were not asked to touch.
- When you finish, say briefly what you changed (file and what), and what you did not do.
- Each user message starts with an <editor_state> block: the open file, the cursor line, uncommitted files and the last build. It is information, not a request.`;

const TOOLS: Tool[] = [
  {
    name: 'list_files',
    description: 'List the project files with their size and state (committed, changed, new).',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_file',
    description: 'Read a text file, with line numbers. Long files: give start_line and end_line (1-based, inclusive); without them, at most the first 800 lines are returned.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } },
      required: ['path'], additionalProperties: false,
    },
  },
  {
    name: 'search',
    description: 'Search the text files for a JavaScript regular expression (case-sensitive unless it uses (?i)-style flags; use [Aa] instead). Returns up to 200 matching lines as path:line: text.',
    input_schema: {
      type: 'object',
      properties: { pattern: { type: 'string' }, path_prefix: { type: 'string', description: 'Only files whose path starts with this.' } },
      required: ['pattern'], additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description: 'Replace old_text with new_text in a file. old_text must occur exactly once (include enough surrounding text to make it unique). The change shows in the editor at once.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } },
      required: ['path', 'old_text', 'new_text'], additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description: 'Create a text file, or replace a whole file\'s contents.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'], additionalProperties: false,
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file (as a draft: it leaves GitHub only when committed).',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  },
  {
    name: 'compile',
    description: 'Compile the main file and wait for the result: success, page count, errors with file and line, and optionally the end of the log.',
    input_schema: { type: 'object', properties: { include_log: { type: 'boolean' } }, additionalProperties: false },
  },
  {
    name: 'open_file',
    description: 'Show a file in the editor, at a line if given, so the user can look at it.',
    input_schema: { type: 'object', properties: { path: { type: 'string' }, line: { type: 'integer' } }, required: ['path'], additionalProperties: false },
  },
  {
    name: 'commit',
    description: 'Commit all uncommitted changes to the branch on GitHub, with this message. The user is asked to approve first; only use it when the user asked for a commit.',
    input_schema: {
      type: 'object',
      properties: { message: { type: 'string' }, include_pdf: { type: 'boolean', description: 'Also commit the built PDF.' } },
      required: ['message'], additionalProperties: false,
    },
  },
];

const str = (v: unknown) => typeof v === 'string';

export class Agent {
  messages: MessageParam[] = [];
  private stream: { abort(): void } | null = null;
  private stopped = false;

  constructor(private host: AgentHost, private view: AgentView, private key: () => string | null,
              private model: () => string, private baseURL: () => string | undefined) {}

  reset() { this.stop(); this.messages = []; }
  stop() { this.stopped = true; this.stream?.abort(); }
  get running() { return this.stream !== null; }

  async send(text: string) {
    const apiKey = this.key();
    if (!apiKey) { this.view.error('Add your Anthropic API key in Settings to use the assistant.'); return; }
    const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, baseURL: this.baseURL() });
    const c = this.host.context();
    const state = `<editor_state>\nrepository: ${c.repo} (branch ${c.branch})\nmain file: ${c.main}\nopen file: ${c.open || 'none'}${c.line ? `, cursor on line ${c.line}` : ''}\nuncommitted: ${c.changed.length ? c.changed.join(', ') : 'nothing'}\nlast build: ${c.build}\n</editor_state>`;
    const blocks = [{ type: 'text' as const, text: state }, { type: 'text' as const, text }];
    // After a stopped turn the history can end with our own message; keep turns alternating.
    const last = this.messages[this.messages.length - 1];
    if (last && last.role === 'user' && Array.isArray(last.content)) last.content.push(...blocks);
    else this.messages.push({ role: 'user', content: blocks });
    this.view.user(text);
    this.stopped = false;
    this.view.busy(true);
    try {
      await this.loop(client);
    } catch (e) {
      if (!this.stopped) this.view.error(describe(e));
    } finally {
      this.stream = null;
      this.view.busy(false);
    }
  }

  private async loop(client: Anthropic) {
    let retries = 0;
    for (let turn = 0; turn < 60 && !this.stopped; turn++) {
      const append = this.view.assistant();
      const stream = client.beta.messages.stream({
        model: this.model(),
        max_tokens: 64000,
        system: SYSTEM,
        tools: TOOLS,
        messages: this.messages,
        output_config: { effort: 'high' },
        cache_control: { type: 'ephemeral' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
      this.stream = stream;
      stream.on('text', d => append(d));
      let message: Anthropic.Beta.Messages.BetaMessage;
      try {
        message = await stream.finalMessage();
        retries = 0;
      } catch (e) {
        // Unparseable streamed tool input, or a dropped connection: ask again.
        if (this.stopped || e instanceof Anthropic.APIError || retries++ >= 2) throw e;
        continue;
      }
      if (message.stop_reason === 'refusal') {
        this.view.error('Claude declined this request.');
        return;
      }
      this.messages.push({ role: 'assistant', content: message.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
      if (message.stop_reason === 'pause_turn') continue;
      const uses = message.content.filter((b): b is ToolUse => b.type === 'tool_use');
      if (!uses.length) return;
      if (message.stop_reason === 'max_tokens') {
        this.view.error('The reply was cut off at its length limit before a tool call finished; ask for smaller steps.');
        return;
      }
      const results: ToolResult[] = [];
      for (const u of uses) {
        const done = this.view.tool(u.name, summarise(u));
        let content: string, isError = false;
        try {
          content = await this.run(u);
        } catch (e) {
          content = describe(e);
          isError = true;
        }
        done(content, isError);
        results.push({ type: 'tool_result', tool_use_id: u.id, content, ...(isError ? { is_error: true } : {}) });
        if (this.stopped) break;
      }
      // Every tool call gets its result, even when stopped, so the history stays valid.
      for (const u of uses.slice(results.length)) results.push({ type: 'tool_result', tool_use_id: u.id, content: 'Stopped by the user.', is_error: true });
      this.messages.push({ role: 'user', content: results });
    }
  }

  private async run(u: ToolUse): Promise<string> {
    const a = (u.input ?? {}) as Record<string, unknown>;
    const need = (...keys: string[]) => { for (const k of keys) if (!str(a[k])) throw new Error(`"${k}" must be a string`); };
    const h = this.host;
    switch (u.name) {
      case 'list_files':
        return h.listFiles().map(f => `${f.path}\t${f.size} bytes${f.state ? '\t' + f.state : ''}`).join('\n') || '(no files)';
      case 'read_file': {
        need('path');
        const t = await h.readText(a.path as string);
        if (t === null) throw new Error(`${a.path}: no such text file`);
        const lines = t.split('\n');
        const from = Math.max(1, Number(a.start_line) || 1);
        const to = Math.min(lines.length, Number(a.end_line) || from + 799);
        const out = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join('\n');
        return `${a.path}: lines ${from}-${to} of ${lines.length}\n${out}`;
      }
      case 'search': {
        need('pattern');
        let re: RegExp;
        try { re = new RegExp(a.pattern as string); } catch (e) { throw new Error('Bad regular expression: ' + (e as Error).message); }
        const prefix = str(a.path_prefix) ? (a.path_prefix as string) : '';
        const hits: string[] = [];
        for (const f of h.listFiles()) {
          if (!f.path.startsWith(prefix) || f.size > 2_000_000) continue;
          const t = await h.readText(f.path);
          if (t === null) continue;
          t.split('\n').forEach((l, i) => { if (hits.length < 200 && re.test(l)) hits.push(`${f.path}:${i + 1}: ${l.slice(0, 300)}`); });
        }
        return hits.length ? hits.join('\n') + (hits.length === 200 ? '\n(first 200 matches)' : '') : 'No matches.';
      }
      case 'edit_file': {
        need('path', 'old_text', 'new_text');
        const t = await h.readText(a.path as string);
        if (t === null) throw new Error(`${a.path}: no such text file`);
        const old = a.old_text as string;
        const at = t.indexOf(old);
        if (!old || at < 0) throw new Error('old_text was not found; read the file again and copy the text exactly.');
        if (t.indexOf(old, at + 1) >= 0) throw new Error('old_text occurs more than once; include more surrounding text.');
        await h.writeText(a.path as string, t.slice(0, at) + (a.new_text as string) + t.slice(at + old.length));
        return `Edited ${a.path} (line ${t.slice(0, at).split('\n').length}).`;
      }
      case 'write_file': {
        need('path', 'content');
        const path = (a.path as string).replace(/^\/+/, '');
        if (!path || path.split('/').includes('..')) throw new Error('Give a path inside the project.');
        await h.writeText(path, a.content as string);
        return `Wrote ${path} (${(a.content as string).split('\n').length} lines).`;
      }
      case 'delete_file':
        need('path');
        await h.deleteFile(a.path as string);
        return `Deleted ${a.path} (until committed, it can be restored by discarding the change).`;
      case 'compile': {
        const r = await h.compile();
        return [r.summary, ...r.problems.slice(0, 40), a.include_log ? '--- end of log ---\n' + r.logTail : ''].filter(Boolean).join('\n');
      }
      case 'open_file':
        need('path');
        await h.openFile(a.path as string, Number(a.line) || undefined);
        return `Showing ${a.path}${a.line ? ' at line ' + a.line : ''}.`;
      case 'commit':
        need('message');
        return h.commit(a.message as string, a.include_pdf === true);
      default:
        throw new Error(`Unknown tool ${u.name}`);
    }
  }
}

function summarise(u: ToolUse): string {
  const a = (u.input ?? {}) as Record<string, unknown>;
  switch (u.name) {
    case 'read_file': return `${a.path}${a.start_line ? ` ${a.start_line}-${a.end_line ?? ''}` : ''}`;
    case 'search': return `/${a.pattern}/${a.path_prefix ? ' in ' + a.path_prefix : ''}`;
    case 'commit': return String(a.message ?? '').split('\n')[0];
    default: return str(a.path) ? (a.path as string) : '';
  }
}

function describe(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return 'Anthropic refused the API key. Check it in Settings.';
  if (e instanceof Anthropic.RateLimitError) return 'Rate limited by the Anthropic API; wait a moment and try again.';
  if (e instanceof Anthropic.APIError) return `Anthropic API error ${e.status ?? ''}: ${e.message}`;
  return (e as Error)?.message || String(e);
}
