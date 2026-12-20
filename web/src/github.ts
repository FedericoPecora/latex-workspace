// The GitHub REST calls the editor makes: read a branch's files, and commit
// changes to it, all with the person's own token. Nothing passes through any
// server but GitHub's.

export interface TreeEntry { path: string; sha: string; size: number; mode: string }
export interface Snapshot { commit: string; tree: string; entries: TreeEntry[]; truncated: boolean }
export interface Change { path: string; contents: Uint8Array | null } // null deletes

export class GitHubError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export class GitHub {
  constructor(public token: string, public api = 'https://api.github.com') {}

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(this.api + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    if (!r.ok) {
      let msg = r.statusText;
      try { msg = (await r.json()).message || msg; } catch { /* not JSON */ }
      throw new GitHubError(r.status, `${method} ${path}: ${r.status} ${msg}`);
    }
    return r.status === 204 ? (undefined as T) : r.json();
  }

  user() { return this.call<{ login: string }>('GET', '/user'); }

  async repos(): Promise<{ full_name: string; default_branch: string; private: boolean; pushed_at: string }[]> {
    const out = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.call<any[]>('GET', `/user/repos?per_page=100&sort=pushed&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  repo(full: string) { return this.call<{ default_branch: string; permissions?: { push: boolean } }>('GET', `/repos/${full}`); }

  async branches(full: string): Promise<string[]> {
    const b = await this.call<{ name: string }[]>('GET', `/repos/${full}/branches?per_page=100`);
    return b.map(x => x.name);
  }

  async snapshot(full: string, branch: string): Promise<Snapshot> {
    const ref = await this.call<{ object: { sha: string } }>('GET', `/repos/${full}/git/ref/heads/${encodeURIComponent(branch)}`);
    const commit = await this.call<{ tree: { sha: string } }>('GET', `/repos/${full}/git/commits/${ref.object.sha}`);
    const tree = await this.call<{ tree: any[]; truncated: boolean }>('GET', `/repos/${full}/git/trees/${commit.tree.sha}?recursive=1`);
    return {
      commit: ref.object.sha,
      tree: commit.tree.sha,
      truncated: tree.truncated,
      entries: tree.tree.filter(e => e.type === 'blob').map(e => ({ path: e.path, sha: e.sha, size: e.size ?? 0, mode: e.mode })),
    };
  }

  async blob(full: string, sha: string): Promise<Uint8Array> {
    const b = await this.call<{ content: string; encoding: string }>('GET', `/repos/${full}/git/blobs/${sha}`);
    return b.encoding === 'base64' ? fromBase64(b.content) : new TextEncoder().encode(b.content);
  }

  /** Commits the changes on top of `parent`, then moves the branch to it. A branch
   *  that moved meanwhile is left alone: GitHub refuses the non-fast-forward. */
  async commit(full: string, branch: string, parent: Snapshot, changes: Change[], message: string): Promise<string> {
    const modes = new Map(parent.entries.map(e => [e.path, e.mode]));
    const tree = [];
    for (const c of changes) {
      if (c.contents === null) {
        if (modes.has(c.path)) tree.push({ path: c.path, mode: modes.get(c.path), type: 'blob', sha: null });
        continue;
      }
      const blob = await this.call<{ sha: string }>('POST', `/repos/${full}/git/blobs`, { content: toBase64(c.contents), encoding: 'base64' });
      tree.push({ path: c.path, mode: modes.get(c.path) ?? '100644', type: 'blob', sha: blob.sha });
    }
    const t = await this.call<{ sha: string }>('POST', `/repos/${full}/git/trees`, { base_tree: parent.tree, tree });
    const c = await this.call<{ sha: string }>('POST', `/repos/${full}/git/commits`, { message, tree: t.sha, parents: [parent.commit] });
    await this.call('PATCH', `/repos/${full}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: c.sha, force: false });
    return c.sha;
  }
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s.replace(/\s/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Git's blob id for these bytes, so an edit undone by hand counts as no change. */
export async function blobSha(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head); all.set(bytes, head.length);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}
