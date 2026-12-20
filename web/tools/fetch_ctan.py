#!/usr/bin/env python3
"""Download TeX Live packages from CTAN for the on-demand tree.

    fetch_ctan.py --packages texlive/packages.txt --out ctan [--budget-mb 380]

packages.txt lists TeX Live package or collection names, one per line, in order
of preference; # starts a comment. Collections are expanded to their packages.
Packages the BusyTeX bundles already hold (their collections are listed below)
are skipped. Packages are added in order until the unpacked size reaches the
budget; the rest are reported, not fetched. The output folder holds
texmf-dist/ and tlpkg/tlpobj/, which build_texlive.py --extra reads.
"""
import argparse
import io
import lzma
import os
import re
import sys
import tarfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor

MIRROR = 'https://mirror.ctan.org/systems/texlive/tlnet'
# What texlive-basic, -recommended and -extra were built from (their .profile files).
BUNDLED = ['scheme-basic', 'collection-basic', 'collection-latex', 'collection-latexrecommended',
           'collection-latexextra', 'collection-fontsrecommended', 'collection-fontutils',
           'collection-xetex', 'collection-luatex']


def get(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'latex-workspace-build'})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def read_tlpdb(mirror):
    """The package database, and the mirror that served it: mirror.ctan.org sends
    each request to some mirror, so stay on the first one it picks."""
    for attempt in range(6):  # a mirror can be down or misconfigured; ask again for another
        try:
            req = urllib.request.Request(mirror + '/tlpkg/texlive.tlpdb.xz', headers={'User-Agent': 'latex-workspace-build'})
            with urllib.request.urlopen(req, timeout=120) as r:
                raw, final = r.read(), r.geturl()
            break
        except Exception as e:
            print(f'Mirror failed ({e}); trying another', file=sys.stderr)
            if attempt == 5:
                raise
    mirror = final[:-len('/tlpkg/texlive.tlpdb.xz')]
    print(f'Mirror: {mirror}', file=sys.stderr)
    text = lzma.decompress(raw).decode('utf-8', 'replace')
    db = {}
    for block in text.split('\n\n'):
        name = re.search(r'^name (\S+)', block, re.M)
        if not name:
            continue
        db[name.group(1)] = {
            'depends': re.findall(r'^depend (\S+)', block, re.M),
            'runfiles': bool(re.search(r'^runfiles ', block, re.M)),
        }
    return db, mirror


def expand(names, db, out, seen):
    for n in names:
        if n in seen or n not in db:
            continue
        seen.add(n)
        if n.startswith(('collection-', 'scheme-')):
            expand([d for d in db[n]['depends'] if '.' not in d], db, out, seen)
        else:
            out.append(n)
            expand([d for d in db[n]['depends'] if '.' not in d and not d.startswith('collection-')], db, out, seen)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--packages', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--budget-mb', type=float, default=380)
    ap.add_argument('--mirror', default=os.environ.get('CTAN_MIRROR', MIRROR))
    a = ap.parse_args()

    wanted = []
    for line in open(a.packages, encoding='utf-8'):
        line = line.split('#', 1)[0].strip()
        if line:
            wanted.append(line)
    db, mirror = read_tlpdb(a.mirror)
    unknown = [n for n in wanted if n not in db]

    bundled, seen = [], set()
    expand(BUNDLED, db, bundled, seen)
    bundled = set(bundled)
    order = []
    expand(wanted, db, order, set())
    order = [p for p in order if p not in bundled and db[p]['runfiles']]

    os.makedirs(a.out, exist_ok=True)
    total, added, skipped = 0, [], []
    budget = a.budget_mb * 1e6
    def fetch(pkg):
        for base in (mirror, a.mirror, a.mirror):  # the chosen mirror, then whichever others CTAN picks
            try:
                return get(f'{base}/archive/{pkg}.tar.xz')
            except Exception as e:
                err = e
        print(f'{pkg}: {err}', file=sys.stderr)  # e.g. a package listed without an archive
        return None

    # Download 16 at a time, but add in the listed order, so the budget keeps the first ones.
    with ThreadPoolExecutor(16) as pool:
        for start in range(0, len(order), 16):
            batch = order[start:start + 16]
            if total >= budget:
                skipped.extend(batch)
                continue
            for pkg, data in zip(batch, pool.map(fetch, batch)):
                if data is None:
                    continue
                if total >= budget:
                    skipped.append(pkg)
                    continue
                size = 0
                with tarfile.open(fileobj=io.BytesIO(data), mode='r:xz') as tar:
                    members = []
                    for m in tar.getmembers():
                        if not m.isfile() or '..' in m.name.split('/'):
                            continue
                        # Most packages are relocatable: their archive holds tex/, fonts/, ...
                        # at the top, which TeX Live installs under texmf-dist/.
                        if m.name.startswith('tlpkg/'):
                            if not m.name.startswith('tlpkg/tlpobj/'):
                                continue
                        elif not m.name.startswith('texmf-dist/'):
                            if m.name.startswith(('bin/', 'readme', 'texmf-')):
                                continue
                            m.name = 'texmf-dist/' + m.name
                        members.append(m)
                    if total + sum(m.size for m in members) > budget and added:
                        skipped.append(pkg)
                        continue
                    for m in members:
                        tar.extract(m, a.out, filter='data')
                        size += m.size
                total += size
                added.append(pkg)
            print(f'{len(added)} packages, {total / 1e6:.0f} MB', file=sys.stderr, flush=True)

    report = [f'CTAN packages added: {len(added)} ({total / 1e6:.0f} MB unpacked)']
    if skipped:
        report.append(f'Over the {a.budget_mb:.0f} MB budget, not added ({len(skipped)}): ' + ' '.join(skipped))
    if unknown:
        report.append('Not in TeX Live: ' + ' '.join(unknown))
    print('\n'.join(report))
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary:
        with open(summary, 'a', encoding='utf-8') as f:
            f.write('\n\n'.join(report) + '\n')


if __name__ == '__main__':
    main()
