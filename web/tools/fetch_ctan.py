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
    text = lzma.decompress(get(mirror + '/tlpkg/texlive.tlpdb.xz')).decode('utf-8', 'replace')
    db = {}
    for block in text.split('\n\n'):
        name = re.search(r'^name (\S+)', block, re.M)
        if not name:
            continue
        db[name.group(1)] = {
            'depends': re.findall(r'^depend (\S+)', block, re.M),
            'runfiles': bool(re.search(r'^runfiles ', block, re.M)),
        }
    return db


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
    db = read_tlpdb(a.mirror)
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
    for pkg in order:
        if total >= budget:
            skipped.append(pkg)
            continue
        try:
            data = get(f'{a.mirror}/archive/{pkg}.tar.xz')
        except Exception as e:  # a package listed without an archive
            print(f'{pkg}: {e}', file=sys.stderr)
            continue
        size = 0
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:xz') as tar:
            members = [m for m in tar.getmembers()
                       if m.isfile() and m.name.startswith(('texmf-dist/', 'tlpkg/tlpobj/'))
                       and '..' not in m.name.split('/')]
            if total + sum(m.size for m in members) > budget and added:
                skipped.append(pkg)
                continue
            for m in members:
                tar.extract(m, a.out, filter='data')
                size += m.size
        total += size
        added.append(pkg)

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
