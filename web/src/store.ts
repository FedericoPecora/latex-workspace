// Browser storage: file contents by git blob id (so a file is downloaded once),
// and drafts, the edits not yet committed, which survive closing the tab.

export interface Draft { path: string; contents: Uint8Array | null; base: string | null; at: number }

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  return dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('latex-workspace', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('blobs');
      r.result.createObjectStore('drafts');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const r = f(t.objectStore(store));
    t.oncomplete = () => res(r.result);
    t.onerror = () => rej(t.error);
  });
}

export const blobs = {
  get: (sha: string) => tx<Uint8Array | undefined>('blobs', 'readonly', s => s.get(sha)),
  put: (sha: string, bytes: Uint8Array) => tx('blobs', 'readwrite', s => s.put(bytes, sha)),
};

const key = (repo: string, branch: string, path: string) => `${repo}@${branch}:${path}`;

export const drafts = {
  put: (repo: string, branch: string, d: Draft) => tx('drafts', 'readwrite', s => s.put(d, key(repo, branch, d.path))),
  del: (repo: string, branch: string, path: string) => tx('drafts', 'readwrite', s => s.delete(key(repo, branch, path))),
  async all(repo: string, branch: string): Promise<Draft[]> {
    const prefix = key(repo, branch, '');
    const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
    return tx<Draft[]>('drafts', 'readonly', s => s.getAll(range) as IDBRequest<Draft[]>);
  },
};

export const prefs = {
  get<T>(k: string, fallback: T): T {
    try { const v = localStorage.getItem('lw.' + k); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(k: string, v: unknown) {
    if (v === undefined || v === null) localStorage.removeItem('lw.' + k);
    else localStorage.setItem('lw.' + k, JSON.stringify(v));
  },
};
