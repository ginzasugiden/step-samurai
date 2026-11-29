/*
 * qr.js — QR コード生成（自前実装・外部ライブラリなし）
 *
 * 仕様: ISO/IEC 18004 / バイトモード（UTF-8）/ 誤り訂正レベル M / バージョン 1〜10 を自動選択（入りきらなければ例外）。
 *  - Reed-Solomon（GF(256)、原始多項式 0x11D）・複数ブロックのインターリーブ
 *  - ファインダ・分離帯・タイミング・位置合わせパターン・ダークモジュール
 *  - マスク 0〜7 をペナルティ評価で選択
 *  - フォーマット情報（BCH(15,5)、マスク 0x5412）、バージョン情報（v7 以上、BCH(18,6)）
 *
 * API:
 *   ssQr.encode(text)            -> { version, size, modules, mask, functions }   modules[y][x] === true が黒（functions は機能パターン領域の印。検証用）
 *   ssQr.toSvg(text, { cell, margin }) -> SVG 文字列（cell: 1モジュールの px 数 既定4、margin: 余白のモジュール数 既定4）
 * ブラウザでは <script src="lib/qr.js"> で window.ssQr、Node では require で使える。
 */
var ssQr = (function () {
  'use strict';

  // ---- バージョンごとの構成（誤り訂正レベル M）: ec=ブロックあたりの誤り訂正語数、blocks=[[ブロック数, ブロックあたりのデータ語数], ...]（短いブロックが先）----
  var VERSIONS = {
    1: { ec: 10, blocks: [[1, 16]] },
    2: { ec: 16, blocks: [[1, 28]] },
    3: { ec: 26, blocks: [[1, 44]] },
    4: { ec: 18, blocks: [[2, 32]] },
    5: { ec: 24, blocks: [[2, 43]] },
    6: { ec: 16, blocks: [[4, 27]] },
    7: { ec: 18, blocks: [[4, 31]] },
    8: { ec: 22, blocks: [[2, 38], [2, 39]] },
    9: { ec: 22, blocks: [[3, 36], [2, 37]] },
    10: { ec: 26, blocks: [[4, 43], [1, 44]] }
  };
  var ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
  var MAX_VERSION = 10;
  var ECL_BITS = { L: 1, M: 0, Q: 3, H: 2 };   // フォーマット情報に入る誤り訂正レベルの2ビット

  // ---- GF(256) ----
  var EXP = new Array(512), LOG = new Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x; LOG[x] = i;
      x <<= 1; if (x & 0x100) x ^= 0x11D;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();
  function gmul(a, b) { return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]]; }

  /** 次数 deg の生成多項式（最高次が先頭・先頭は 1）。(x-α^0)(x-α^1)...(x-α^(deg-1)) */
  function rsGenPoly(deg) {
    var poly = [1];
    for (var i = 0; i < deg; i++) {
      var next = new Array(poly.length + 1);
      for (var k = 0; k < next.length; k++) next[k] = 0;
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gmul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  /** data（バイト配列）に対する誤り訂正語 ecLen 個を返す（data(x)·x^ecLen を生成多項式で割った余り） */
  function rsEncode(data, ecLen) {
    var gen = rsGenPoly(ecLen);
    var rem = [];
    for (var i = 0; i < ecLen; i++) rem.push(0);
    for (var d = 0; d < data.length; d++) {
      var factor = data[d] ^ rem[0];
      rem.shift(); rem.push(0);
      for (var k = 0; k < ecLen; k++) rem[k] ^= gmul(gen[k + 1], factor);
    }
    return rem;
  }

  // ---- UTF-8 ----
  function utf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.codePointAt(i);
      if (c > 0xFFFF) i++;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }

  function dataCapacity(ver) {   // データ語の総数
    var n = 0;
    VERSIONS[ver].blocks.forEach(function (b) { n += b[0] * b[1]; });
    return n;
  }

  function pushBits(bits, value, len) { for (var i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1); }

  /** バイト列 → データ語（モード指示子・文字数・本文・終端・パディング） */
  function buildDataCodewords(bytes, ver) {
    var cap = dataCapacity(ver) * 8;
    var bits = [];
    pushBits(bits, 4, 4);                                  // バイトモード 0100
    pushBits(bits, bytes.length, ver < 10 ? 8 : 16);       // 文字数指示子
    for (var i = 0; i < bytes.length; i++) pushBits(bits, bytes[i], 8);
    pushBits(bits, 0, Math.min(4, cap - bits.length));     // 終端
    while (bits.length % 8 !== 0) bits.push(0);
    var pad = [0xEC, 0x11], p = 0;
    while (bits.length < cap) { pushBits(bits, pad[p & 1], 8); p++; }
    var out = [];
    for (var j = 0; j < bits.length; j += 8) {
      var v = 0;
      for (var k = 0; k < 8; k++) v = (v << 1) | bits[j + k];
      out.push(v);
    }
    return out;
  }

  /** データ語 → ブロック分割・誤り訂正語付加・インターリーブした最終コード語列 */
  function interleave(data, ver) {
    var info = VERSIONS[ver];
    var blocks = [], k = 0;
    info.blocks.forEach(function (b) {
      for (var c = 0; c < b[0]; c++) { blocks.push(data.slice(k, k + b[1])); k += b[1]; }
    });
    var ecs = blocks.map(function (blk) { return rsEncode(blk, info.ec); });
    var out = [];
    var maxLen = 0;
    blocks.forEach(function (blk) { if (blk.length > maxLen) maxLen = blk.length; });
    for (var i = 0; i < maxLen; i++) blocks.forEach(function (blk) { if (i < blk.length) out.push(blk[i]); });
    for (var e = 0; e < info.ec; e++) ecs.forEach(function (ec) { out.push(ec[e]); });
    return out;
  }

  // ---- フォーマット情報・バージョン情報 ----
  /** 15 ビットのフォーマット情報（BCH(15,5) ＋ XOR 0x5412）。ecl は 'L'|'M'|'Q'|'H' */
  function formatBits(ecl, mask) {
    var data = (ECL_BITS[ecl] << 3) | mask;
    var rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
  }

  /** 18 ビットのバージョン情報（BCH(18,6)）。v7 以上 */
  function versionBits(ver) {
    var rem = ver;
    for (var i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    return (ver << 12) | rem;
  }

  // ---- 行列 ----
  function Matrix(ver) {
    this.ver = ver;
    this.size = ver * 4 + 17;
    this.m = []; this.f = [];
    for (var y = 0; y < this.size; y++) {
      var r = [], fr = [];
      for (var x = 0; x < this.size; x++) { r.push(false); fr.push(false); }
      this.m.push(r); this.f.push(fr);
    }
  }
  // x=列, y=行
  Matrix.prototype.setFn = function (x, y, dark) { this.m[y][x] = !!dark; this.f[y][x] = true; };

  Matrix.prototype.drawFinder = function (cx, cy) {
    for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
      var dist = Math.max(Math.abs(dx), Math.abs(dy));
      var x = cx + dx, y = cy + dy;
      if (x >= 0 && x < this.size && y >= 0 && y < this.size) this.setFn(x, y, dist !== 2 && dist !== 4);
    }
  };
  Matrix.prototype.drawAlign = function (cx, cy) {
    for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) this.setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  };
  Matrix.prototype.drawFormat = function (mask) {
    var bits = formatBits('M', mask), s = this.size, i;
    var bit = function (n) { return ((bits >>> n) & 1) !== 0; };
    for (i = 0; i <= 5; i++) this.setFn(8, i, bit(i));
    this.setFn(8, 7, bit(6)); this.setFn(8, 8, bit(7)); this.setFn(7, 8, bit(8));
    for (i = 9; i < 15; i++) this.setFn(14 - i, 8, bit(i));
    for (i = 0; i < 8; i++) this.setFn(s - 1 - i, 8, bit(i));
    for (i = 8; i < 15; i++) this.setFn(8, s - 15 + i, bit(i));
    this.setFn(8, s - 8, true);   // ダークモジュール（常に黒）
  };
  Matrix.prototype.drawVersion = function () {
    if (this.ver < 7) return;
    var bits = versionBits(this.ver), s = this.size;
    for (var i = 0; i < 18; i++) {
      var b = ((bits >>> i) & 1) !== 0, a = s - 11 + (i % 3), c = Math.floor(i / 3);
      this.setFn(a, c, b); this.setFn(c, a, b);
    }
  };
  Matrix.prototype.drawFunctionPatterns = function () {
    var s = this.size, i;
    for (i = 0; i < s; i++) { this.setFn(6, i, i % 2 === 0); this.setFn(i, 6, i % 2 === 0); }   // タイミング
    this.drawFinder(3, 3); this.drawFinder(s - 4, 3); this.drawFinder(3, s - 4);
    var pos = ALIGN[this.ver], n = pos.length;
    for (var a = 0; a < n; a++) for (var b = 0; b < n; b++) {
      if ((a === 0 && b === 0) || (a === 0 && b === n - 1) || (a === n - 1 && b === 0)) continue;   // ファインダと重なる位置
      this.drawAlign(pos[a], pos[b]);
    }
    this.drawFormat(0);   // 領域の確保（本番の値は最後に書き直す）
    this.drawVersion();
  };
  /** コード語を蛇行配置（右下から2列ずつ上下に） */
  Matrix.prototype.drawCodewords = function (data) {
    var s = this.size, i = 0, total = data.length * 8;
    for (var right = s - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < s; vert++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j;
          var upward = ((right + 1) & 2) === 0;
          var y = upward ? s - 1 - vert : vert;
          if (!this.f[y][x] && i < total) {
            this.m[y][x] = ((data[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
            i++;
          }
        }
      }
    }
  };
  var MASKS = [
    function (x, y) { return (x + y) % 2 === 0; },
    function (x, y) { return y % 2 === 0; },
    function (x, y) { return x % 3 === 0; },
    function (x, y) { return (x + y) % 3 === 0; },
    function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; },
    function (x, y) { return (x * y) % 2 + (x * y) % 3 === 0; },
    function (x, y) { return ((x * y) % 2 + (x * y) % 3) % 2 === 0; },
    function (x, y) { return ((x + y) % 2 + (x * y) % 3) % 2 === 0; }
  ];
  Matrix.prototype.applyMask = function (mask) {
    var fn = MASKS[mask];
    for (var y = 0; y < this.size; y++) for (var x = 0; x < this.size; x++) {
      if (!this.f[y][x] && fn(x, y)) this.m[y][x] = !this.m[y][x];
    }
  };

  /**
   * ペナルティ（小さいほどよい）。規格の4規則: 同色の連続(N1=3)・2x2の同色(N2=3)・1:1:3:1:1 のファインダ類似(N3=40)・黒の割合の偏り(N4=10)。
   * 枠の外は白として数える（Nayuki の実装と同じ評価）。
   */
  Matrix.prototype.penalty = function () {
    var s = this.size, m = this.m, result = 0, x, y, run, color;
    var history;
    function addHistory(len) { if (history[0] === 0) len += s; history.pop(); history.unshift(len); }
    function countPatterns() {
      var n = history[1];
      var core = n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n;
      return (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) + (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0);
    }
    function terminate(curColor, curLen) {
      if (curColor) { addHistory(curLen); curLen = 0; }
      curLen += s;
      addHistory(curLen);
      return countPatterns();
    }
    function scan(get) {
      color = false; run = 0; history = [0, 0, 0, 0, 0, 0, 0];
      for (var k = 0; k < s; k++) {
        if (get(k) === color) {
          run++;
          if (run === 5) result += 3; else if (run > 5) result++;
        } else {
          addHistory(run);
          if (!color) result += countPatterns() * 40;
          color = get(k); run = 1;
        }
      }
      result += terminate(color, run) * 40;
    }
    for (y = 0; y < s; y++) scan(function (k) { return m[y][k]; });
    for (x = 0; x < s; x++) scan(function (k) { return m[k][x]; });
    var dark = 0;
    for (y = 0; y < s; y++) for (x = 0; x < s; x++) {
      if (m[y][x]) dark++;
      if (x + 1 < s && y + 1 < s && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) result += 3;
    }
    var total = s * s;
    result += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
    return result;
  };

  /** text（UTF-8 バイトモード、誤り訂正 M）を QR にする。入りきらなければ例外 */
  function encode(text, opts) {
    var bytes = utf8Bytes(String(text === null || text === undefined ? '' : text));
    var ver = 0;
    for (var v = 1; v <= MAX_VERSION; v++) {
      var need = 4 + (v < 10 ? 8 : 16) + bytes.length * 8;
      if (need <= dataCapacity(v) * 8) { ver = v; break; }
    }
    if (!ver) throw new Error('qr_too_long');
    var codewords = interleave(buildDataCodewords(bytes, ver), ver);
    var mx = new Matrix(ver);
    mx.drawFunctionPatterns();
    mx.drawCodewords(codewords);
    var best = 0, bestScore = Infinity;
    var forced = opts && typeof opts.mask === 'number' ? opts.mask : -1;   // 検証用: マスクを固定
    for (var mask = 0; mask < 8 && forced < 0; mask++) {
      mx.applyMask(mask);
      mx.drawFormat(mask);
      var sc = mx.penalty();
      if (sc < bestScore) { bestScore = sc; best = mask; }
      mx.applyMask(mask);   // 元に戻す
    }
    if (forced >= 0) best = forced;
    mx.applyMask(best);
    mx.drawFormat(best);
    return { version: ver, size: mx.size, modules: mx.m, mask: best, functions: mx.f };
  }

  function toSvg(text, opts) {
    opts = opts || {};
    var cell = opts.cell > 0 ? opts.cell : 4;
    var margin = opts.margin >= 0 && opts.margin !== undefined ? opts.margin : 4;
    var q = encode(text);
    var dim = q.size + margin * 2;
    var d = [];
    for (var y = 0; y < q.size; y++) {
      var x = 0;
      while (x < q.size) {
        if (!q.modules[y][x]) { x++; continue; }
        var start = x;
        while (x < q.size && q.modules[y][x]) x++;
        d.push('M' + (start + margin) + ',' + (y + margin) + 'h' + (x - start) + 'v1h-' + (x - start) + 'z');
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + ' ' + dim + '" width="' + (dim * cell) + '" height="' + (dim * cell) + '" shape-rendering="crispEdges">' +
      '<rect width="' + dim + '" height="' + dim + '" fill="#ffffff"/><path d="' + d.join('') + '" fill="#000000"/></svg>';
  }

  return {
    encode: encode,
    toSvg: toSvg,
    _test: { rsEncode: rsEncode, formatBits: formatBits, versionBits: versionBits, utf8Bytes: utf8Bytes, dataCapacity: dataCapacity }
  };
})();

if (typeof module !== 'undefined') module.exports = ssQr;
