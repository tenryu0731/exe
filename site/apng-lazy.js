// 省メモリ版の APNG 読み込み（ツクール MV/MZ のプラグイン PixiApngAndGif の apngResourceToTextures の代わり）。
// 元のプラグインは全フレームを一度に展開して、テクスチャを全部作ってから保持する（大きい CG は 1 枚で 1GB 近くになる）。
// ここでは、フレームは再生で必要になったときだけ展開・合成し、直近の数枚だけテクスチャを残す。
// 再生は元のプラグインの仕組み（textures.length と textures[i] だけを使う）のまま動くように、配列のように見える物を返す。
// 合成の式は元の UPNG（プラグインに同梱）と同じにしてある。対応：8bit の RGBA・RGB、インターレースなし。
// それ以外は throw し、呼び出し側（sw.js の差し替え）が元のプラグインに戻す。
(function (root) {
  "use strict";

  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const inflate = (bytes) => (root.pako || (typeof pako !== "undefined" ? pako : null)).inflate(bytes);

  // PNG のチャンクを読んで、フレームごとに「圧縮データの位置」だけを覚える（データは複製しない）
  function parse(b) {
    if (b.length < 8 || SIG.some((v, i) => b[i] !== v)) throw new Error("apng-lazy: not a PNG");
    let p = 8, ihdr = null, numFrames = 0, cur = null;
    const frames = [];
    while (p + 8 <= b.length) {
      const len = u32(b, p);
      const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      const d = p + 8;
      if (type === "IHDR") {
        ihdr = { w: u32(b, d), h: u32(b, d + 4), bitDepth: b[d + 8], colorType: b[d + 9], interlace: b[d + 12] };
      } else if (type === "acTL") {
        numFrames = u32(b, d);
      } else if (type === "fcTL") {
        const dn = (b[d + 20] << 8) | b[d + 21];
        const dd = (b[d + 22] << 8) | b[d + 23];
        cur = { w: u32(b, d + 4), h: u32(b, d + 8), x: u32(b, d + 12), y: u32(b, d + 16),
          delay: (dn * 1000) / (dd || 100), dispose: b[d + 24], blend: b[d + 25], parts: [], idat: frames.length === 0 };
        frames.push(cur);
      } else if (type === "IDAT") {
        if (cur && cur.idat) cur.parts.push({ o: d, l: len }); // 最初のフレームが IDAT を持つ場合
      } else if (type === "fdAT") {
        if (cur) cur.parts.push({ o: d + 4, l: len - 4 }); // 先頭 4 バイトは連番
      } else if (type === "IEND") {
        break;
      }
      p = d + len + 4;
    }
    if (!ihdr) throw new Error("apng-lazy: no IHDR");
    if (ihdr.bitDepth !== 8 || ihdr.interlace !== 0 || (ihdr.colorType !== 6 && ihdr.colorType !== 2)) throw new Error("apng-lazy: unsupported format");
    if (!frames.length || (numFrames && frames.length !== numFrames)) throw new Error("apng-lazy: frame count mismatch");
    if (frames.some((f) => !f.parts.length)) throw new Error("apng-lazy: empty frame");
    return { w: ihdr.w, h: ihdr.h, colorType: ihdr.colorType, src: b, frames };
  }

  // フィルターを戻す（PNG の仕様どおり）
  function unfilter(type, line, prev, out, bpp) {
    const n = out.length;
    if (type === 0) { out.set(line.subarray(0, n)); return; }
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev[i];
      let pred;
      if (type === 1) pred = left;
      else if (type === 2) pred = up;
      else if (type === 3) pred = (left + up) >> 1;
      else if (type === 4) {
        const ul = i >= bpp ? prev[i - bpp] : 0;
        const pp = left + up - ul;
        const pa = Math.abs(pp - left), pb = Math.abs(pp - up), pc = Math.abs(pp - ul);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : ul;
      } else throw new Error("apng-lazy: bad filter " + type);
      out[i] = (line[i] + pred) & 0xff;
    }
  }

  // フレーム 1 枚分の画素（そのフレームの大きさの RGBA）を展開する
  function decodeFrame(img, f) {
    let total = 0;
    for (const p of f.parts) total += p.l;
    const comp = new Uint8Array(total);
    let o = 0;
    for (const p of f.parts) { comp.set(img.src.subarray(p.o, p.o + p.l), o); o += p.l; }
    const raw = inflate(comp);
    const bpp = img.colorType === 6 ? 4 : 3;
    const stride = f.w * bpp;
    const rgba = new Uint8Array(f.w * f.h * 4);
    let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
    for (let y = 0; y < f.h; y++) {
      const base = y * (stride + 1);
      unfilter(raw[base], raw.subarray(base + 1, base + 1 + stride), prev, cur, bpp);
      const row = y * f.w * 4;
      if (bpp === 4) rgba.set(cur, row);
      else for (let x = 0; x < f.w; x++) {
        rgba[row + x * 4] = cur[x * 3];
        rgba[row + x * 4 + 1] = cur[x * 3 + 1];
        rgba[row + x * 4 + 2] = cur[x * 3 + 2];
        rgba[row + x * 4 + 3] = 255;
      }
      const t = prev; prev = cur; cur = t;
    }
    return rgba;
  }

  // 合成：画面（canvas）を 1 フレームずつ進める。dispose（消し方）と blend（重ね方）は APNG の仕様どおり
  class Composer {
    constructor(img) {
      this.img = img;
      this.W = img.w;
      this.H = img.h;
      this.canvas = new Uint8Array(img.w * img.h * 4);
      this.snap = null; // dispose=2 のフレームを描く前の、その範囲の画素
      this.pos = -1;    // 最後に合成したフレーム
    }
    reset() { this.canvas.fill(0); this.snap = null; this.pos = -1; }
    clear(f) { // 範囲を透明にする（dispose=1）
      for (let y = 0; y < f.h; y++) {
        const r = ((f.y + y) * this.W + f.x) * 4;
        this.canvas.fill(0, r, r + f.w * 4);
      }
    }
    save(f) {
      const out = new Uint8Array(f.w * f.h * 4);
      for (let y = 0; y < f.h; y++) out.set(this.canvas.subarray(((f.y + y) * this.W + f.x) * 4, ((f.y + y) * this.W + f.x + f.w) * 4), y * f.w * 4);
      return out;
    }
    restore(f, data) {
      for (let y = 0; y < f.h; y++) this.canvas.set(data.subarray(y * f.w * 4, (y + 1) * f.w * 4), ((f.y + y) * this.W + f.x) * 4);
    }
    // 次のフレーム（pos+1）を、展開済みの画素 px で合成する
    step(px) {
      const k = this.pos + 1;
      const f = this.img.frames[k];
      if (k > 0) {
        const pf = this.img.frames[k - 1];
        if (pf.dispose === 1) this.clear(pf);
        else if (pf.dispose === 2 && this.snap) this.restore(pf, this.snap);
      }
      this.snap = f.dispose === 2 ? this.save(f) : null;
      const C = this.canvas, W = this.W;
      for (let y = 0; y < f.h; y++) {
        for (let x = 0; x < f.w; x++) {
          const s = (y * f.w + x) * 4;
          const d = ((f.y + y) * W + f.x + x) * 4;
          if (k === 0 || f.blend === 0) {
            C[d] = px[s]; C[d + 1] = px[s + 1]; C[d + 2] = px[s + 2]; C[d + 3] = px[s + 3];
          } else {
            // 重ね方（UPNG の _copyTile と同じ式。結果は Uint8Array に入る）
            const p = px[s + 3] * (1 / 255);
            const v = px[s] * p, g = px[s + 1] * p, b = px[s + 2] * p;
            const m = C[d + 3] * (1 / 255);
            const w = C[d] * m, kk = C[d + 1] * m, yy = C[d + 2] * m;
            const xx = 1 - p;
            const z = p + m * xx;
            const E = z === 0 ? 0 : 1 / z;
            C[d + 3] = 255 * z;
            C[d] = (v + w * xx) * E;
            C[d + 1] = (g + kk * xx) * E;
            C[d + 2] = (b + yy * xx) * E;
          }
        }
      }
      this.pos = k;
      return C;
    }
  }

  // 配列のように見える物。textures[i] を読んだときだけ、そのフレームを作る（直近 keep 枚だけ残す）
  function lazyTextures(img, PIXI, keep) {
    const comp = new Composer(img);
    const made = new Map();
    const order = [];
    const keepN = keep || 3;
    const makeTexture = () => {
      const c = document.createElement("canvas");
      c.width = img.w; c.height = img.h;
      const ctx = c.getContext("2d");
      const id = ctx.createImageData(img.w, img.h);
      id.data.set(comp.canvas);
      ctx.putImageData(id, 0, 0);
      return new PIXI.Texture(PIXI.BaseTexture.fromCanvas(c), new PIXI.Rectangle(0, 0, img.w, img.h));
    };
    const frameAt = (i) => {
      if (made.has(i)) return made.get(i);
      if (i <= comp.pos) comp.reset();
      while (comp.pos < i) comp.step(decodeFrame(img, img.frames[comp.pos + 1]));
      const tex = makeTexture();
      made.set(i, tex);
      order.push(i);
      while (order.length > keepN) {
        const j = order.shift();
        const old = made.get(j);
        made.delete(j);
        if (old) old.destroy(true);
      }
      return tex;
    };
    const arr = new Proxy({}, {
      get(_t, p) {
        if (p === "length") return img.frames.length;
        if (typeof p === "string" && /^\d+$/.test(p)) return frameAt(Number(p));
        return undefined;
      },
      has(_t, p) { return p === "length" || (typeof p === "string" && /^\d+$/.test(p) && Number(p) < img.frames.length); },
    });
    return { textures: arr, delayTimes: img.frames.map((f) => f.delay) };
  }

  const api = { parse, decodeFrame, Composer, lazyTextures };
  // 差し替え先（プラグインの apngResourceToTextures）から呼ぶ。失敗したら null を返し、元の処理に任せる
  api.resourceToTextures = function (resource, PIXI) {
    try {
      return lazyTextures(parse(new Uint8Array(resource.data)), PIXI);
    } catch (e) {
      if (root.console) console.warn("apng-lazy: fallback", e && e.message);
      return null;
    }
  };
  root.ExeApngLazy = api;
})(typeof window !== "undefined" ? window : globalThis);
