// node tools/qr_verify.js [出力ディレクトリ]
// webui/lib/qr.js で作った QR を PNG（グレースケール8bit・セル10px・余白4モジュール）に書き出し、
// Python の OpenCV（cv2.QRCodeDetector）で実際に復号して、元の文字列と一致するか表示する。
// tests/qr_tests.js からは呼ばない（python が無い環境でもテストは通る）。人が手元で確認するための道具。
// PNG は Node の zlib だけで作る最小エンコーダ（外部ライブラリなし）。
const fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib'), cp = require('child_process');
const ssQr = require(path.join(__dirname, '..', 'webui', 'lib', 'qr.js'));

const CELL = 10, MARGIN = 4;

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** 最小の PNG（8bit グレースケール、フィルタなし） */
function encodePng(width, height, gray) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (width + 1)] = 0; gray.copy(raw, y * (width + 1) + 1, y * width, (y + 1) * width); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function qrToPng(text) {
  const q = ssQr.encode(text);
  const dim = (q.size + MARGIN * 2) * CELL;
  const gray = Buffer.alloc(dim * dim, 255);
  for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) {
    if (!q.modules[y][x]) continue;
    for (let dy = 0; dy < CELL; dy++) for (let dx = 0; dx < CELL; dx++) gray[((y + MARGIN) * CELL + dy) * dim + (x + MARGIN) * CELL + dx] = 0;
  }
  return { png: encodePng(dim, dim, gray), version: q.version, size: q.size, mask: q.mask };
}

const CASES = [
  ['rakuten_top', 'https://order.my.rakuten.co.jp/'],
  ['rakuten_history', 'https://order.my.rakuten.co.jp/purchase-history/order-list?order_year=2026&order_month=11'],
  ['japanese_long', 'このたびはお買い上げいただきありがとうございます。楽天市場の購入履歴から商品レビューを書けます。https://order.my.rakuten.co.jp/'],
  // 追加: バージョン情報（v7 以上）と最大（v10）の確認
  ['extra_v7plus', 'ステップ侍 QR 確認用 ' + 'abcdefghij0123456789'.repeat(2) + ' https://order.my.rakuten.co.jp/purchase-history/order-list?order_year=2026&order_month=11'],
  ['extra_v10', 'https://example.com/?q=' + 'x'.repeat(150) + '日本語'],
];

// --sweep: バージョン 1〜10 それぞれの上限ちょうどの長さの文字列も確認する
if (process.argv.includes('--sweep')) {
  [14, 26, 42, 62, 84, 106, 122, 152, 180, 213].forEach((cap, i) => CASES.push(['sweep_v' + (i + 1), ('v' + (i + 1) + '-' + 'QRtest0123456789abcdefghijklmnopqrstuvwxyz'.repeat(8)).slice(0, cap)]));
}
const outDir = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'qr_verify_'));
fs.mkdirSync(outDir, { recursive: true });
const manifest = CASES.map(([name, text]) => {
  const r = qrToPng(text);
  const file = path.join(outDir, name + '.png');
  fs.writeFileSync(file, r.png);
  return { name, file, text, version: r.version, size: r.size, bytes: Buffer.byteLength(text, 'utf8') };
});
const manifestPath = path.join(outDir, 'manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
console.log('PNG 出力先: ' + outDir);

const py = [
  'import sys, json, cv2',
  'items = json.load(open(sys.argv[1], encoding="utf-8"))',
  'det = cv2.QRCodeDetector()',
  'bad = 0',
  'for it in items:',
  '    img = cv2.imread(it["file"], cv2.IMREAD_GRAYSCALE)',
  '    txt, pts, _ = det.detectAndDecode(img)',
  '    ok = (txt == it["text"])',
  '    bad += 0 if ok else 1',
  '    print(("OK  " if ok else "NG  ") + it["name"] + " (v" + str(it["version"]) + ", " + str(it["bytes"]) + " bytes) decoded=" + repr(txt[:60]))',
  'sys.exit(1 if bad else 0)',
].join('\n');
const r = cp.spawnSync('python', ['-P', '-c', py, manifestPath], { encoding: 'utf8' });
if (r.error) { console.log('python を実行できませんでした: ' + r.error.message); process.exit(2); }
process.stdout.write(r.stdout || ''); if (r.stderr) process.stderr.write(r.stderr);
manifest.forEach(m => console.log(`  ${m.name}: version=${m.version} size=${m.size}`));
process.exit(r.status === 0 ? 0 : 1);
