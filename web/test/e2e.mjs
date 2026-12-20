// End-to-end test: the built site against a mock GitHub holding a LaTeX project.
//   node test/e2e.mjs <site-folder> <project-git-folder> [screenshot-folder]
// Signs in, opens the project, compiles it, edits and recompiles, commits the
// change with its PDF, reloads, then breaks the document and follows the error.
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { startMock } from './mock-github.mjs';

const require = createRequire(execSync('npm root -g').toString().trim() + '/');
const { chromium } = require('playwright');
const [site, project, shots = ''] = process.argv.slice(2);
const mock = await startMock({ site, repoDir: project });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on('pageerror', e => console.log('pageerror:', e.message));
const t0 = Date.now();
const step = m => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`);
const ok = (cond, m) => { if (!cond) { console.log('FAIL:', m); process.exitCode = 1; } else console.log('  ok:', m); };
const status = () => page.locator('#status').textContent();
const waitStatus = async (re, timeout = 240000) => {
  await page.waitForFunction(r => new RegExp(r).test(document.querySelector('#status').textContent), re.source, { timeout, polling: 250 });
  return status();
};
const shot = async name => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };

try {
  await page.goto(mock.url);
  await page.evaluate(() => localStorage.setItem('lw.api', JSON.stringify(location.origin + '/api')));
  await page.reload();

  step('sign in');
  await page.fill('#login-token', 'wrong');
  await page.click('#login-go');
  await page.waitForFunction(() => document.querySelector('#login-error').textContent.includes('401'));
  ok(true, 'a bad token is refused with a message');
  await page.fill('#login-token', 'test-token');
  await page.click('#login-go');

  step('open the repository');
  await page.waitForSelector('#repo-list .repo');
  await page.click('#repo-list .repo');
  const first = await waitStatus(/Built in|Failed/);
  step(first);
  ok(/Built in/.test(first), 'the project compiles');
  await page.waitForFunction(() => document.querySelector('.pdf-page canvas'));
  const pages = await page.locator('#pages').textContent();
  ok(/\d+ pages/.test(pages), `the PDF shows (${pages}); ${mock.log.tlFetches} TeX Live files fetched`);
  const main = await page.evaluate(() => window.__lw.main);
  ok(!!main, `main file detected: ${main}`);
  ok(await page.locator('#tree .row.active').count() === 1, 'the main file is open in the editor');
  await shot('1-compiled');

  step('edit, and let it recompile by itself');
  await page.evaluate(() => {
    const v = window.__lwView;
    const t = v.state.doc.toString();
    const at = t.indexOf('\\begin{document}') + '\\begin{document}'.length;
    v.dispatch({ changes: { from: at, insert: '\nE2EMARKER text added in the browser.\n' } });
  });
  await page.waitForFunction(() => document.querySelector('#commit').textContent === 'Commit (1)');
  ok(true, 'the edit is a draft (Commit (1))');
  await waitStatus(/Compiling/, 10000);
  const second = await waitStatus(/Built in|Failed/);
  step(second);
  const pdfBytes = Buffer.from(await page.evaluate(() => Array.from(window.__lw.lastPdf)));
  fs.writeFileSync('/tmp/e2e.pdf', pdfBytes);
  const text = execSync('pdftotext /tmp/e2e.pdf -').toString();
  ok(text.includes('E2EMARKER'), 'the recompiled PDF has the new text');
  await shot('2-edited');

  step('commit with the PDF');
  await page.click('#commit');
  await page.waitForSelector('#commit-dialog[open]');
  ok(await page.locator('#commit-files .change').count() === 1, 'the commit dialog lists the one change');
  await page.check('#commit-pdf');
  await page.fill('#commit-message', 'Edit from the browser');
  await shot('3-commit');
  await page.click('#commit-go');
  const committed = await waitStatus(/Committed|refused|error|new commits/i, 30000);
  step(committed);
  const c = mock.log.commits[0];
  ok(c && c.message === 'Edit from the browser', 'GitHub got the commit');
  ok(c && c.changed.includes(main) && c.read(main).toString().includes('E2EMARKER'), 'the commit has the edited file');
  const pdfPath = main.replace(/\.tex$/, '.pdf');
  ok(c && c.changed.includes(pdfPath) && c.read(pdfPath).subarray(0, 4).toString() === '%PDF', `the commit has the PDF as ${pdfPath}`);
  ok(await page.locator('#commit').isDisabled(), 'no drafts left after the commit');

  step('reload: the session comes back');
  const fetchedBefore = mock.log.tlFetches;
  await page.reload();
  await waitStatus(/Built in|Failed/);
  ok(mock.log.tlFetches === fetchedBefore, `no TeX Live file is downloaded again (${mock.log.tlFetches - fetchedBefore} were)`);
  ok((await page.evaluate(() => window.__lwView.state.doc.toString())).includes('E2EMARKER'), 'the file reopens with the committed text');

  step('someone else commits; a stale commit is refused');
  await page.evaluate(() => {
    const v = window.__lwView;
    v.dispatch({ changes: { from: 0, insert: '% local edit\n' } });
  });
  await page.waitForFunction(() => document.querySelector('#commit').textContent === 'Commit (1)');
  await fetch(mock.url + '__push', { method: 'POST', body: JSON.stringify({ path: 'NOTES.md', text: 'from elsewhere' }) });
  await page.click('#commit');
  await page.fill('#commit-message', 'Stale');
  await page.uncheck('#commit-pdf');
  await page.click('#commit-go');
  ok(/new commits/.test(await waitStatus(/Committed|new commits/, 30000)), 'a commit onto a moved branch is refused, not forced');
  await page.click('#refresh');
  await page.waitForFunction(() => window.__lw.files.has('NOTES.md'));
  await page.click('#commit');
  await page.fill('#commit-message', 'After refresh');
  await page.click('#commit-go');
  ok(/Committed/.test(await waitStatus(/Committed|new commits/, 30000)), 'after Refresh the commit goes through');
  ok(mock.log.commits.length === 2 && mock.log.commits[1].changed.length === 1, 'and holds only the local edit');

  step('break the document, then follow the error');
  const lineCount = await page.evaluate(() => {
    const v = window.__lwView;
    const t = v.state.doc.toString();
    const at = t.indexOf('E2EMARKER');
    v.dispatch({ changes: { from: at, insert: '\\undefinedmacroxyz ' } });
    return v.state.doc.lineAt(at).number;
  });
  const broken = await waitStatus(/Failed|Built in/);
  step(broken);
  ok(/Failed/.test(broken), 'the compile fails');
  ok(await page.locator('#pdf canvas').count() > 0, 'the last good PDF stays on screen');
  const firstError = page.locator('.problem.error').first();
  const where = await firstError.locator('.where').textContent();
  ok(where === `${main}:${lineCount}`, `the problem points at ${where} (expected ${main}:${lineCount})`);
  await page.click('#editor-body');
  await page.keyboard.press('Control+Home');
  await firstError.click();
  const cursorLine = await page.evaluate(() => { const v = window.__lwView; return v.state.doc.lineAt(v.state.selection.main.head).number; });
  ok(cursorLine === lineCount, 'clicking it puts the cursor on that line');
  await shot('4-error');
} catch (e) {
  console.log('FAIL:', e.message);
  await shot('failure');
  process.exitCode = 1;
} finally {
  await browser.close();
  mock.server.close();
  step(process.exitCode ? 'FAILED' : 'all passed');
}
