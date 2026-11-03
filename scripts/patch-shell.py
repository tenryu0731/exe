#!/usr/bin/env python3
"""Boxedwine の Web シェルをスマホ向けに改変する。

- shell.html: viewport と スマホ用UI（mobile.css / mobile.js）を差し込む
- boxedwine-shell.js: 読み込んだZIPをメモリ上で複製しない（canOwn=true）
- boxedwine-shell.js: ZIP の取得は Response.arrayBuffer() ではなく、Content-Length 分を最初に確保して順に書き込む
  （数百 MB〜1GB 超のゲームで、取得中に同じ大きさのメモリを二重に使って落ちるのを避ける）
- source/io/fszip.cpp: ZIP内の時刻を端末のタイムゾーンではなくUTCで解釈する
  （mktime だと日本時間の端末で wine.inf の時刻がずれ、毎回 Wine の設定更新が走る）

usage: patch-shell.py <boxedwine>/project/emscripten
"""
import os
import sys

src = sys.argv[1]


def patch(name, old, new, marker):
    path = os.path.normpath(os.path.join(src, name))
    text = open(path, encoding="utf-8", newline="").read()
    if marker in text:
        return
    if old not in text:
        sys.exit(f"{name}: patch target not found: {old!r}")
    open(path, "w", encoding="utf-8", newline="").write(text.replace(old, new, 1))


patch(
    "shell.html",
    "</head>",
    "<!-- exe-launcher-mobile -->"
    '\n    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">'
    '\n    <meta name="apple-mobile-web-app-capable" content="yes">'
    '\n    <link rel="stylesheet" type="text/css" href="../../mobile.css">'
    '\n    <script src="../../mobile.js"></script>\n  </head>',
    "exe-launcher-mobile",
)

patch(
    "boxedwine-shell.js",
    "FS.createDataFile(dir, name, buf, true, true);",
    "FS.createDataFile(dir, name, buf, true, true, true); // exe-launcher: canOwn",
    "exe-launcher: canOwn",
)

patch(
    "../../source/io/fszip.cpp",
    "zipInfo[i].lastModified = ((U64)mktime(&tm))*1000l;",
    "zipInfo[i].lastModified = ((U64)timegm(&tm))*1000l; // exe-launcher: UTC",
    "exe-launcher: UTC",
)

# ZIP（ゲーム・Wine ファイルシステム）の取得：Response.arrayBuffer() は大きなファイルで取得中に二重のメモリを使うことがあるので、
# Content-Length が分かるときは、その大きさの領域を 1 つ確保して届いた順に書き込む。分からない・食い違うときは従来どおり
patch(
    "boxedwine-shell.js",
    "response.arrayBuffer().then(function(buffer) {",
    "exeReadBody(response).then(function(buffer) {",
    "exeReadBody(response)",
)
patch(
    "boxedwine-shell.js",
    "function loadFile(pathPrefix, filename, callback) {",
    """// exe-launcher: streaming read
        function exeReadBody(response) {
            var len = Number(response.headers.get('Content-Length')) || 0;
            if (!len || !response.body || !response.body.getReader) return response.arrayBuffer();
            var arr;
            try { arr = new Uint8Array(len); } catch (e) { return response.arrayBuffer(); }
            var pos = 0;
            var reader = response.body.getReader();
            function pump() {
                return reader.read().then(function(r) {
                    if (r.done) return pos === arr.length ? arr.buffer : arr.buffer.slice(0, pos);
                    if (pos + r.value.length > arr.length) { // Content-Length より多い（圧縮配信など）：広げる
                        var bigger = new Uint8Array(Math.max(arr.length * 2, pos + r.value.length));
                        bigger.set(arr.subarray(0, pos));
                        arr = bigger;
                    }
                    arr.set(r.value, pos);
                    pos += r.value.length;
                    return pump();
                });
            }
            return pump();
        }
        function loadFile(pathPrefix, filename, callback) {""",
    "exe-launcher: streaming read",
)
