// node tests/qr_tests.js — webui/lib/qr.js（自前 QR 実装）の単体テスト。python には依存しない。
// 実際の復号確認（OpenCV）は tools/qr_verify.js で行う。ここでは既知ベクトルと、規格どおりの構造・自己整合（復号して元の文字列に戻る）を確認する。
const path = require('path'), assert = require('assert');
const ssQr = require(path.join(__dirname, '..', 'webui', 'lib', 'qr.js'));
const T = ssQr._test;

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const bin = (n, w) => n.toString(2).padStart(w, '0');

console.log('既知ベクトル');
t('(a) Reed-Solomon: 1-M の HELLO WORLD のデータ語 → 誤り訂正語（10語）', () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(T.rsEncode(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});
t('(b) フォーマット情報: レベル M・マスク 0 は 101010000010010、M の全マスクが規格の表どおり', () => {
  assert.equal(bin(T.formatBits('M', 0), 15), '101010000010010');
  const table = ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
  table.forEach((bits, m) => assert.equal(bin(T.formatBits('M', m), 15), bits, 'mask ' + m));
});
t('バージョン情報（BCH(18,6)）: v7〜v10 が規格の表どおり', () => {
  assert.equal(T.versionBits(7), 0x07C94); assert.equal(T.versionBits(8), 0x085BC); assert.equal(T.versionBits(9), 0x09A99); assert.equal(T.versionBits(10), 0x0A4D3);
});
t('UTF-8 変換（日本語・絵文字）', () => {
  ['abc', 'あいう', 'https://order.my.rakuten.co.jp/', '花💐'].forEach(s => assert.deepEqual(T.utf8Bytes(s), Array.from(Buffer.from(s, 'utf8'))));
});

console.log('構造');
const bytesOf = n => 'x'.repeat(n);
const CAP = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];   // 誤り訂正 M・バイトモードの最大バイト数（v1〜v10）
t('バージョン自動選択: 各バージョンの上限ちょうどで size=17+4*version、1バイト超えると次のバージョン', () => {
  CAP.forEach((cap, i) => {
    const v = i + 1, q = ssQr.encode(bytesOf(cap));
    assert.equal(q.version, v); assert.equal(q.size, 17 + 4 * v); assert.equal(q.modules.length, q.size); assert.ok(q.modules.every(r => r.length === q.size));
    if (v < 10) assert.equal(ssQr.encode(bytesOf(cap + 1)).version, v + 1);
  });
  assert.equal(ssQr.encode('').version, 1);
});
t('v10 の上限(213バイト)を超えると例外', () => { assert.throws(() => ssQr.encode(bytesOf(214)), /qr_too_long/); });
t('(c) ファインダパターン3か所・分離帯・タイミング・ダークモジュール', () => {
  [1, 3, 6, 7, 10].forEach(v => {
    const q = ssQr.encode(bytesOf(CAP[v - 1])), m = q.modules, s = q.size;
    const finder = (ox, oy) => {
      for (let dy = 0; dy < 7; dy++) for (let dx = 0; dx < 7; dx++) {
        const edge = dx === 0 || dx === 6 || dy === 0 || dy === 6, core = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
        assert.equal(m[oy + dy][ox + dx], edge || core, `v${v} finder(${ox},${oy}) ${dx},${dy}`);
      }
    };
    finder(0, 0); finder(s - 7, 0); finder(0, s - 7);
    for (let i = 0; i < 8; i++) {   // 分離帯は白
      assert.equal(m[7][i], false); assert.equal(m[i][7], false);
      assert.equal(m[7][s - 1 - i], false); assert.equal(m[i][s - 8], false);
      assert.equal(m[s - 8][i], false); assert.equal(m[s - 1 - i][7], false);
    }
    for (let i = 8; i < s - 8; i++) { assert.equal(m[6][i], i % 2 === 0); assert.equal(m[i][6], i % 2 === 0); }   // タイミング
    assert.equal(m[s - 8][8], true);   // ダークモジュール
  });
});
t('位置合わせパターン（v2 以上）: 中心が黒・内側の輪が白・外周が黒', () => {
  const pos = { 2: [[18, 18]], 3: [[22, 22]] };
  [2, 3].forEach(v => {
    const q = ssQr.encode(bytesOf(CAP[v - 1])), m = q.modules;
    const [cx, cy] = pos[v][0];
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) assert.equal(m[cy + dy][cx + dx], Math.max(Math.abs(dx), Math.abs(dy)) !== 1, `v${v} ${dx},${dy}`);
  });
  const q7 = ssQr.encode(bytesOf(122)), m7 = q7.modules;   // v7: 中央・右下側にも 38 の位置合わせ（(6,6),(6,38),(38,6) は除く）
  [[22, 22], [38, 38], [22, 38], [38, 22]].forEach(([cx, cy]) => { assert.equal(m7[cy][cx], true); assert.equal(m7[cy][cx + 1], false); assert.equal(m7[cy][cx + 2], true); });
});

// ---- 自前の簡易デコーダ（エンコーダとは独立に書く）: フォーマット情報→マスク→蛇行読み→デインターリーブ→RS検証→バイトモード解析 ----
const BLOCKS = { 1: [10, [[1, 16]]], 2: [16, [[1, 28]]], 3: [26, [[1, 44]]], 4: [18, [[2, 32]]], 5: [24, [[2, 43]]], 6: [16, [[4, 27]]], 7: [18, [[4, 31]]], 8: [22, [[2, 38], [2, 39]]], 9: [22, [[3, 36], [2, 37]]], 10: [26, [[4, 43], [1, 44]]] };
const MASK = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0, (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0];
function decode(q) {
  const s = q.size, ver = (s - 17) / 4, m = q.modules;
  const bit = (x, y) => (m[y][x] ? 1 : 0);
  // フォーマット情報（左上の2辺）と、もう1か所のコピーが一致し、M のどれかのマスクに当たる
  let f1 = 0; for (let i = 0; i <= 5; i++) f1 |= bit(8, i) << i; f1 |= bit(8, 7) << 6; f1 |= bit(8, 8) << 7; f1 |= bit(7, 8) << 8; for (let i = 9; i < 15; i++) f1 |= bit(14 - i, 8) << i;
  let f2 = 0; for (let i = 0; i < 8; i++) f2 |= bit(s - 1 - i, 8) << i; for (let i = 8; i < 15; i++) f2 |= bit(8, s - 15 + i) << i;
  assert.equal(f1, f2, 'フォーマット情報の2つのコピーが一致');
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find(k => T.formatBits('M', k) === f1);
  assert.ok(mask !== undefined, 'フォーマット情報が M のどれかのマスクに一致'); assert.equal(mask, q.mask);
  if (ver >= 7) {   // バージョン情報の2つのコピー
    let v1 = 0, v2 = 0; for (let i = 0; i < 18; i++) { v1 |= bit(s - 11 + (i % 3), Math.floor(i / 3)) << i; v2 |= bit(Math.floor(i / 3), s - 11 + (i % 3)) << i; }
    assert.equal(v1, T.versionBits(ver)); assert.equal(v2, T.versionBits(ver));
  }
  // 蛇行読み（機能領域を除く）→ マスク解除
  const bits = [];
  for (let right = s - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < s; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, upward = ((right + 1) & 2) === 0, y = upward ? s - 1 - vert : vert;
      if (!q.functions[y][x]) bits.push(bit(x, y) ^ (MASK[mask](x, y) ? 1 : 0));
    }
  }
  const [ecLen, groups] = BLOCKS[ver];
  const dataLens = []; groups.forEach(([n, len]) => { for (let i = 0; i < n; i++) dataLens.push(len); });
  const total = dataLens.reduce((a, b) => a + b, 0) + ecLen * dataLens.length;
  assert.equal(bits.length - (bits.length % 8), total * 8, '機能領域を除いた領域が総コード語数×8＋剰余ビットに一致'); // 剰余ビットは 0〜7
  const cw = []; for (let i = 0; i < total; i++) { let v = 0; for (let k = 0; k < 8; k++) v = (v << 1) | bits[i * 8 + k]; cw.push(v); }
  // デインターリーブ
  const blocks = dataLens.map(() => []), maxLen = Math.max(...dataLens); let p = 0;
  for (let i = 0; i < maxLen; i++) blocks.forEach((b, bi) => { if (i < dataLens[bi]) b.push(cw[p++]); });
  const ecs = dataLens.map(() => []); for (let e = 0; e < ecLen; e++) ecs.forEach(b => b.push(cw[p++]));
  blocks.forEach((b, bi) => assert.deepEqual(T.rsEncode(b, ecLen), ecs[bi], `ブロック${bi}の誤り訂正語が一致`));
  const data = [].concat(...blocks);
  // バイトモード解析
  const db = []; data.forEach(v => { for (let k = 7; k >= 0; k--) db.push((v >> k) & 1); });
  const rd = (pos, n) => { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | db[pos + i]; return v; };
  assert.equal(rd(0, 4), 4, 'バイトモード');
  const cb = ver < 10 ? 8 : 16, len = rd(4, cb), out = [];
  for (let i = 0; i < len; i++) out.push(rd(4 + cb + i * 8, 8));
  return Buffer.from(out).toString('utf8');
}
console.log('自己整合（自前デコーダで元の文字列に戻る）');
const SAMPLES = ['HELLO WORLD', 'https://order.my.rakuten.co.jp/', 'https://order.my.rakuten.co.jp/purchase-history/order-list?order_year=2026&order_month=11',
  'このたびはお買い上げいただき、ありがとうございます。楽天市場の購入履歴から商品レビューを書けます。https://order.my.rakuten.co.jp/',
  'ステップ侍 ' + 'abcdefghij0123456789'.repeat(4) + ' 花💐', 'x'.repeat(213), '', 'a'];
SAMPLES.forEach(s => t(`${s.length > 24 ? s.slice(0, 24) + '…' : (s || '(空)')}（${Buffer.byteLength(s)}バイト）`, () => {
  const q = ssQr.encode(s); assert.equal(decode(q), s);
}));
t('全マスク（0〜7）を固定しても、フォーマット情報とデータが整合する', () => {
  for (let mask = 0; mask < 8; mask++) { const q = ssQr.encode('https://order.my.rakuten.co.jp/', { mask }); assert.equal(q.mask, mask); assert.equal(decode(q), 'https://order.my.rakuten.co.jp/'); }
});
t('同じ入力は同じ出力（決定的）', () => { assert.deepEqual(ssQr.encode('abc').modules, ssQr.encode('abc').modules); });

console.log('SVG');
t('toSvg: viewBox は (size+余白×2)、余白4モジュール、黒は path で表現', () => {
  const q = ssQr.encode('https://order.my.rakuten.co.jp/'), svg = ssQr.toSvg('https://order.my.rakuten.co.jp/', { cell: 5, margin: 4 });
  const dim = q.size + 8;
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')); assert.ok(svg.includes(`viewBox="0 0 ${dim} ${dim}"`)); assert.ok(svg.includes(`width="${dim * 5}"`));
  assert.ok(/<rect [^>]*fill="#ffffff"/.test(svg) && /<path d="M\d+,\d+h\d+v1h-\d+z/.test(svg));
  assert.ok(!/<script|onload|href/i.test(svg));
  // path の黒モジュール数が行列と一致
  const d = /<path d="([^"]*)"/.exec(svg)[1]; let n = 0; d.replace(/h(\d+)v1/g, (_, w) => { n += Number(w); });
  assert.equal(n, q.modules.reduce((a, r) => a + r.filter(Boolean).length, 0));
});
t('toSvg の既定値（cell=4, margin=4）', () => { const svg = ssQr.toSvg('a'); assert.ok(svg.includes('viewBox="0 0 29 29"')); assert.ok(svg.includes('width="116"')); });

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
