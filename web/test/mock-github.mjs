// A stand-in for the parts of GitHub's REST API the editor uses, serving one
// repository from a folder, plus the built site. For tests only.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export function startMock({ site, repoDir, full = 'me/project', port = 8770 }) {
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  const log = { commits: [], tlFetches: 0 };
  const sha1 = b => crypto.createHash('sha1').update(b).digest('hex');
  const putBlob = bytes => { const s = sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])); blobs.set(s, bytes); return s; };
  const putTree = entries => { const s = sha1(Buffer.from(JSON.stringify([...entries]))); trees.set(s, new Map(entries)); return s; };
  const files = execFileSync('git', ['ls-files'], { cwd: repoDir, encoding: 'utf8' }).trim().split('\n');
  const root = new Map(files.map(f => [f, putBlob(fs.readFileSync(path.join(repoDir, f)))]));
  let head = 'c0'.padEnd(40, '0');
  commits.set(head, { tree: putTree(root), parents: [] });

  const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json', '.map': 'application/octet-stream' };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const c of req) body += c;
    const data = body ? JSON.parse(body) : null;
    const p = url.pathname;
    if (p.startsWith('/api/')) {
      if (req.headers.authorization !== 'Bearer test-token') return json(res, 401, { message: 'Bad credentials' });
      const r = p.slice(4);
      const repo = `/repos/${full}`;
      if (r === '/user') return json(res, 200, { login: 'tester' });
      if (r === '/user/repos') return json(res, 200, [{ full_name: full, default_branch: 'main', private: true, pushed_at: '' }]);
      if (r === repo) return json(res, 200, { default_branch: 'main', permissions: { push: true } });
      if (r === repo + '/branches') return json(res, 200, [{ name: 'main' }]);
      if (r === repo + '/git/ref/heads/main') return json(res, 200, { object: { sha: head } });
      let m;
      if ((m = r.match(/\/git\/commits\/(\w+)$/)) && req.method === 'GET') return json(res, 200, { tree: { sha: commits.get(m[1]).tree } });
      if ((m = r.match(/\/git\/trees\/(\w+)$/)) && req.method === 'GET') {
        const t = trees.get(m[1]);
        return json(res, 200, { truncated: false, tree: [...t].map(([path, sha]) => ({ path, sha, type: 'blob', mode: '100644', size: blobs.get(sha).length })) });
      }
      if ((m = r.match(/\/git\/blobs\/(\w+)$/))) return json(res, 200, { content: blobs.get(m[1]).toString('base64'), encoding: 'base64' });
      if (r === repo + '/git/blobs' && req.method === 'POST') return json(res, 201, { sha: putBlob(Buffer.from(data.content, 'base64')) });
      if (r === repo + '/git/trees' && req.method === 'POST') {
        const t = new Map(trees.get(data.base_tree));
        for (const e of data.tree) e.sha === null ? t.delete(e.path) : t.set(e.path, e.sha);
        return json(res, 201, { sha: putTree(t) });
      }
      if (r === repo + '/git/commits' && req.method === 'POST') {
        const s = sha1(Buffer.from(body + Math.random()));
        commits.set(s, { tree: data.tree, parents: data.parents, message: data.message });
        return json(res, 201, { sha: s });
      }
      if (r === repo + '/git/refs/heads/main' && req.method === 'PATCH') {
        const c = commits.get(data.sha);
        if (!c || c.parents[0] !== head) return json(res, 422, { message: 'Update is not a fast forward' });
        const before = trees.get(commits.get(head).tree), after = trees.get(c.tree);
        const changed = [...after].filter(([k, v]) => before.get(k) !== v).map(([k]) => k);
        const deleted = [...before.keys()].filter(k => !after.has(k));
        head = data.sha;
        log.commits.push({ message: c.message, changed, deleted, read: f => blobs.get(after.get(f)) });
        return json(res, 200, { object: { sha: head } });
      }
      return json(res, 404, { message: 'Not Found: ' + r });
    }
    if (p === '/__push') { // simulate someone else committing
      const t = new Map(trees.get(commits.get(head).tree));
      t.set(data.path, putBlob(Buffer.from(data.text)));
      const s = sha1(Buffer.from('ext' + Math.random()));
      commits.set(s, { tree: putTree(t), parents: [head] });
      head = s;
      return json(res, 200, {});
    }
    const f = path.join(site, p.endsWith('/') ? p + 'index.html' : p);
    if (p.startsWith('/tl/f/')) log.tlFetches++;
    fs.stat(f, (e, st) => {
      if (e || !st.isFile()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'content-length': st.size });
      fs.createReadStream(f).pipe(res);
    });
  });
  return new Promise(r => server.listen(port, () => r({ server, log, url: `http://localhost:${port}/` })));
}
