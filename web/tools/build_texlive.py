#!/usr/bin/env python3
"""Lay out the TeX engine and an on-demand TeX Live tree for the web editor.

    build_texlive.py --assets DIR --out SITE [--extra TREE ...]

--assets  BusyTeX's release assets (busytex.js, busytex.wasm, texlive-*.js/.data,
          biber.*), as fetched by texlyre-busytex's download-assets script.
--extra   A TeX Live tree to add, such as packages unpacked from CTAN's tlnet
          archive: it holds texmf-dist/ and, optionally, tlpkg/tlpobj/*.tlpobj,
          whose "execute addMap" lines name font maps to merge.
--out     The site folder. Writes:
            engine/            the engine, patched (see patch_engine), and the
                               basic bundle that every compile preloads
            tl/f/<path>        every other TeX Live file, one file each
            tl/index.json      file name -> path(s) under tl/f/
            tl/pdftex.map      the font map, merged with the extra trees' maps
            tl/version.txt     a hash of the tree, so browsers drop old copies

Nothing here knows about any one document: TeX asks for a file by name while
it compiles, and the patched engine fetches it from tl/f/ by way of the index.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile

import lz4.block  # pip install lz4

ENGINE_FILES = ['busytex.js', 'busytex.wasm', 'busytex_pipeline.js', 'busytex_worker.js',
                'busytex_biber.js', 'biber.js', 'biber.wasm', 'biber.data',
                'texlive-basic.js', 'texlive-basic.data']
ON_DEMAND_BUNDLES = ['texlive-extra', 'texlive-recommended']
DIST = '/texlive/texmf-dist/'
# Files the engine reads from the preloaded bundle; a copy on demand would shadow nothing.
SKIP = re.compile(r'(^|/)ls-R$|\.fmt$|^texmf-var/|^texmf-config/|^web2c/|^doc/|^source/')


def bundle_entries(js_path):
    text = open(js_path, encoding='utf-8').read()
    m = re.search(r'loadPackage\((\{"files".*?\})\);', text, re.S)
    if not m:
        sys.exit(f'{js_path}: no file_packager metadata found')
    return json.loads(m.group(1))['files']


def unpack_bundle(js_path, data_path):
    """The bundle's files, uncompressed, as an open temporary file.

    Emscripten's file_packager stores a bundle LZ4-compressed in 2048-byte chunks;
    the loader lists each chunk's offset and size, and whether it compressed."""
    text = open(js_path, encoding='utf-8').read()
    m = re.search(r'var compressedData = ', text)
    out = tempfile.TemporaryFile()
    with open(data_path, 'rb') as f:
        packed = f.read()
    if not m:
        out.write(packed)
        return out
    meta, _ = json.JSONDecoder().raw_decode(text, m.end())
    total = bundle_entries(js_path)[-1]['end']
    chunk = 2048
    for i, (off, size, ok) in enumerate(zip(meta['offsets'], meta['sizes'], meta['successes'])):
        want = min(chunk, total - i * chunk)
        piece = packed[off:off + size]
        out.write(lz4.block.decompress(piece, uncompressed_size=want) if ok else piece[:want])
    return out


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(data)


# The engine asks for a missing file as <endpoint>/<kpathsea format>/<name>; that
# needs a server. Point the request at the static tree instead: the resolver below
# looks the name up in tl/index.json, trying the format's usual suffixes and
# preferring the format's usual folder when several files share a name.
RESOLVER = r"""
(function () {
  // kpathsea format number -> [suffixes, preferred folder]
  var F = {0:[['gf'],'fonts/gf'],1:[['pk'],'fonts/pk'],3:[['.tfm'],'fonts/tfm'],4:[['.afm'],'fonts/afm'],
    6:[['.bib'],'bibtex/bib'],7:[['.bst'],'bibtex/bst'],10:[['.fmt'],''],11:[['.map'],'fonts/map'],
    20:[['.ofm','.tfm'],'fonts/ofm'],23:[['.ovf','.vf'],'fonts/ovf'],25:[['.eps','.epsi'],''],
    26:[['.tex'],'tex/'],30:[['.pro','.enc'],'dvips'],32:[['.pfb','.pfa'],'fonts/type1'],
    33:[['.vf'],'fonts/vf'],35:[['.ist'],'makeindex'],36:[['.ttf','.ttc','.TTF','.TTC','.dfont'],'fonts/truetype'],
    37:[['.t42','.T42'],'fonts/type42'],41:[[],'fonts/misc'],44:[['.enc'],'fonts/enc'],45:[[],'fonts/cmap'],
    46:[['.sfd'],'fonts/sfd'],47:[['.otf','.OTF'],'fonts/opentype'],48:[[],'pdftex'],
    51:[['.lua','.luatex','.luc','.luctex','.texlua','.texluc','.tlu'],'tex/'],52:[['.fea'],'fonts/fea'],
    53:[['.cid','.cidmap'],'fonts/cid'],56:[['.dll','.so'],''],58:[['.bltxml'],'bibtex']};
  var index = null, base = null;
  function load(endpoint) {
    base = endpoint + (endpoint.endsWith('/') ? '' : '/');
    var xhr = new XMLHttpRequest();
    xhr.open('GET', base + 'index.json', false);
    try { xhr.send(); index = xhr.status === 200 ? JSON.parse(xhr.responseText) : {}; } catch (e) { index = {}; }
  }
  globalThis.__tlResolve = function (endpoint, name, format) {
    if (index === null) load(endpoint);
    var f = F[format] || [[], ''];
    var names = [name].concat(f[0].map(function (s) { return name + s; }));
    for (var i = 0; i < names.length; i++) {
      var hit = index[names[i]];
      if (!hit) continue;
      if (typeof hit === 'string') return base + 'f/' + hit;
      for (var j = 0; j < hit.length; j++)
        if (f[1] && hit[j].indexOf(f[1]) === 0) return base + 'f/' + hit[j];
      return base + 'f/' + hit[0];
    }
    return null;
  };
})();
"""

ORIGINAL_URL = "var url = endpoint + (endpoint.endsWith('/') ? '' : '/') + format + '/' + encodeURIComponent(name);"
PATCHED_URL = ("var url = globalThis.__tlResolve ? globalThis.__tlResolve(endpoint, name, format) : "
               "endpoint + (endpoint.endsWith('/') ? '' : '/') + format + '/' + encodeURIComponent(name);\n"
               "              if (!url) { KPSE_REMOTE.misses[format + '/' + name] = 1; return null; }")


def patch_engine(engine_dir):
    js = os.path.join(engine_dir, 'busytex.js')
    text = open(js, encoding='utf-8').read()
    if ORIGINAL_URL not in text:
        sys.exit('busytex.js: the remote fetch line has changed; update patch_engine')
    write(js, (RESOLVER + text.replace(ORIGINAL_URL, PATCHED_URL)).encode('utf-8'))

    # WASM biber garbles non-ASCII characters it writes to the .bbl, such as the
    # o-double-acute that {\H o} in a .bib becomes. Ask it for LaTeX macros instead.
    pipe = os.path.join(engine_dir, 'busytex_pipeline.js')
    text = open(pipe, encoding='utf-8').read()
    n_before = text.count("biber: [],") + text.count("biber: ['--debug'],")
    text = text.replace("biber: [],", "biber: ['--output-safechars'],")
    text = text.replace("biber: ['--debug'],", "biber: ['--debug', '--output-safechars'],")
    if n_before != 3:
        sys.exit('busytex_pipeline.js: biber arguments have changed; update patch_engine')
    write(pipe, text.encode('utf-8'))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--assets', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--extra', action='append', default=[])
    a = ap.parse_args()

    engine = os.path.join(a.out, 'engine')
    tl = os.path.join(a.out, 'tl')
    for d in (engine, tl):
        shutil.rmtree(d, ignore_errors=True)
        os.makedirs(d)
    for name in ENGINE_FILES:
        shutil.copyfile(os.path.join(a.assets, name), os.path.join(engine, name))
    patch_engine(engine)

    basic = {e['filename'] for e in bundle_entries(os.path.join(a.assets, 'texlive-basic.js'))}
    written = {}  # relative path -> size
    digest = hashlib.sha256()

    for bundle in ON_DEMAND_BUNDLES:
        entries = bundle_entries(os.path.join(a.assets, bundle + '.js'))
        with unpack_bundle(os.path.join(a.assets, bundle + '.js'), os.path.join(a.assets, bundle + '.data')) as data:
            for e in entries:
                path = e['filename']
                if path in basic or not path.startswith(DIST):
                    continue
                rel = path[len(DIST):]
                if rel in written or SKIP.search(rel):
                    continue
                data.seek(e['start'])
                blob = data.read(e['end'] - e['start'])
                write(os.path.join(tl, 'f', rel), blob)
                written[rel] = len(blob)
                digest.update(rel.encode() + hashlib.sha256(blob).digest())
        print(f'{bundle}: {len(written)} files so far', file=sys.stderr)

    maps = []
    for tree in a.extra:
        dist = os.path.join(tree, 'texmf-dist')
        added = 0
        for root, _, files in os.walk(dist):
            for name in files:
                full = os.path.join(root, name)
                rel = os.path.relpath(full, dist).replace(os.sep, '/')
                if rel in written or SKIP.search(rel) or (DIST + rel) in basic:
                    continue
                blob = open(full, 'rb').read()
                write(os.path.join(tl, 'f', rel), blob)
                written[rel] = len(blob)
                digest.update(rel.encode() + hashlib.sha256(blob).digest())
                added += 1
        tlpobj = os.path.join(tree, 'tlpkg', 'tlpobj')
        if os.path.isdir(tlpobj):
            for name in sorted(os.listdir(tlpobj)):
                for line in open(os.path.join(tlpobj, name), encoding='utf-8', errors='replace'):
                    m = re.match(r'execute add(?:Mixed|Kanji)?Map\s+(\S+)', line)
                    if m:
                        maps.append(m.group(1))
        print(f'{tree}: {added} files added', file=sys.stderr)

    index = {}
    for rel in sorted(written):
        index.setdefault(rel.rsplit('/', 1)[-1], []).append(rel)
    index = {k: (v[0] if len(v) == 1 else v) for k, v in index.items()}
    write(os.path.join(tl, 'index.json'), json.dumps(index, separators=(',', ':')).encode())

    # Font maps: pdfTeX reads pdftex.map from the preloaded bundle, which knows only
    # the bundles' fonts. The app puts this merged copy in the project folder, which
    # pdfTeX searches first.
    basic_map = [e for e in bundle_entries(os.path.join(a.assets, 'texlive-basic.js'))
                 if e['filename'].endswith('/updmap/pdftex.map')][0]
    with unpack_bundle(os.path.join(a.assets, 'texlive-basic.js'), os.path.join(a.assets, 'texlive-basic.data')) as data:
        data.seek(basic_map['start'])
        merged = data.read(basic_map['end'] - basic_map['start'])
    seen = set()
    print(f'font maps named by the extra trees: {len(maps)}: {" ".join(maps[:40])}', file=sys.stderr)
    for m in maps:
        hit = index.get(m)
        rel = hit if isinstance(hit, str) else (next((p for p in hit if p.startswith('fonts/map/')), hit[0]) if hit else None)
        if not rel:
            print(f'font map {m}: not in the tree', file=sys.stderr)
        if rel and rel not in seen:
            seen.add(rel)
            merged += b'\n% ' + m.encode() + b'\n' + open(os.path.join(tl, 'f', rel), 'rb').read()
    write(os.path.join(tl, 'pdftex.map'), merged)
    digest.update(merged)

    version = digest.hexdigest()[:16]
    write(os.path.join(tl, 'version.txt'), version.encode())
    total = sum(written.values())
    print(f'tl: {len(written)} files, {total / 1e6:.0f} MB, {len(seen)} extra font maps, version {version}',
          file=sys.stderr)


if __name__ == '__main__':
    main()
