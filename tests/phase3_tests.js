// node tests/phase3_tests.js — PHASE 3: 配送会社・送り状番号・到着推定日・follow_trigger（docs/TRACKING.md）
// すべて架空データ。配送会社への通信は無い（UrlFetchApp が一度も呼ばれないことを確認）。follow_trigger 未設定/'ship' のとき送信対象が従来と完全に同じことを固定する。
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const SRC = path.join(__dirname, '..', 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8');

let props = { TENANT_MASTER_SHEET_ID: 'MASTER', DRY_RUN: 'false', ADMIN_EMAIL: 'admin@example.jp' };
const PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; } }) };
const cacheStore = {};
const CacheService = { getScriptCache: () => ({ get: k => cacheStore[k] || null, put: (k, v) => { cacheStore[k] = v; }, remove: k => { delete cacheStore[k]; } }) };
const pad = n => String(n).padStart(2, '0');
const crypto = require('crypto');
const jst = d => new Date(d.getTime() + 9 * 3600e3);
const Utilities = { computeDigest: (a, str) => [...crypto.createHash('sha256').update(str, 'utf8').digest()].map(b => (b > 127 ? b - 256 : b)), DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 }, base64Encode: b => Buffer.from(b).toString('base64'), getUuid: () => 'uuid-' + Math.random().toString(36).slice(2),
  formatDate: (d, tz, fmt) => { const j = jst(d);
    const s = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`; return fmt === 'yyyy-MM-dd' ? s : `${s} ${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`; } };
const logs = []; const Logger = { log: m => logs.push(String(m)) };
const LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
const MailApp = { sendEmail: () => {} };
let fetchCalls = 0;
const UrlFetchApp = { fetch: () => { fetchCalls++; throw new Error('外部通信は行わない'); } };
class Sheet {
  constructor(rows) { this.rows = rows.map(r => r.slice()); }
  getLastColumn() { return Math.max(...this.rows.map(r => r.length)); }
  getLastRow() { return this.rows.length; }
  getDataRange() { const s = this; return { getValues: () => s.rows.map(r => { const c = r.slice(); while (c.length < s.getLastColumn()) c.push(''); return c; }) }; }
  getRange(r, c, nr = 1, nc = 1) { const s = this; return {
    getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => (s.rows[r - 1 + i] || [])[c - 1 + j] ?? '')),
    setValues: v => v.forEach((row, i) => { while (s.rows.length < r + i) s.rows.push([]); row.forEach((x, j) => { s.rows[r - 1 + i][c - 1 + j] = x; }); }),
    setValue: v => { while (s.rows.length < r) s.rows.push([]); s.rows[r - 1][c - 1] = v; } }; }
  appendRow(r) { this.rows.push(r.slice()); }
}
class SS { constructor(sheets) { this.sheets = sheets; } getSheetByName(n) { return this.sheets[n] || null; } insertSheet(n) { return (this.sheets[n] = new Sheet([])); } getSpreadsheetTimeZone() { return 'Asia/Tokyo'; } }

const master = new Sheet([['tenant_id','shop_name','spreadsheet_id','status','shop_email','cc_email','plan','billing_provider','billing_status','trial_start','trial_end']]);
const books = { MASTER: new SS({ tenants: master, billing_events: new Sheet([['event_id','fincode_event_id','tenant_id','source','event_type','from_status','to_status','note','at']]), tenant_auth: new Sheet([['tenant_id','token_hash','issued_at','status','kind','expires_at','salt','last_used_at']]) }) };
const SpreadsheetApp = { openById: id => { if (!books[id]) throw new Error('no book ' + id); return books[id]; } };

const ctx = { PropertiesService, CacheService, Utilities, Logger, SpreadsheetApp, LockService, MailApp, UrlFetchApp, console, isDryRun_: () => false };
vm.createContext(ctx);
['tenant.gs', 'config.gs', 'billing.gs', 'auth.gs', 'reviews_import.gs', 'tracking.gs', 'mailer.gs', 'review_thanks.gs', 'review_tiers.gs', 'line.gs', 'rakuten_api.gs']
  .forEach(f => vm.runInContext(load(f), ctx, { filename: f }));
const sentMails = [];
vm.runInContext(`
  const TERMS_VERSION = '1.3';
  function termsNowIso_() { return '2026-11-08T12:00:00+09:00'; }
  getRmsCredentials = (t) => ({ shop_name: 'S-' + t, from_email: t + '@shop.jp', from_name: 'x', reply_to: '', cc_email: '', shop_signature: '署名' });
  sendViaBridge_ = (tenantId, to, fromEmail, fromName, subject, body) => { __sent.push({ tenantId, to, subject, body }); return { ok: true }; };
`, ctx); ctx.__sent = sentMails;

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const clear = () => Object.keys(cacheStore).forEach(k => delete cacheStore[k]);
const plain = o => JSON.parse(JSON.stringify(o));
const G = name => vm.runInContext(name, ctx);

const ago = n => jst(new Date(Date.now() - n * 86400000)).toISOString().slice(0, 10);
const agoAt = (n, hms) => ago(n) + ' ' + (hms || '10:00:00');

// ---- 店舗フィクスチャ（orders に配送列あり／なしを選べる） ----
const ORD_HDR = ['order_number','order_date','buyer_key','masked_email','buyer_name','item_code','item_name','amount','purchase_count','prefecture','ship_date','status','review_linked'];
const TRK_COLS = ['carrier', 'tracking_number', 'est_delivery_date', 'delivered_at'];
const SEND_HDR = ['send_id','order_number','buyer_key','type','sent_at','template_id','result'];
const REV_HDR = ['review_id','order_number','buyer_key','item_code','rating','posted_at','body','deleted_at'];
let shopSeq = 0;
/** o: { settings, noTrackCols, orders:[{n, ship, est, dl, carrier, tn, status}], sends:[[order,type,sent_at,result]] } */
function mkShop(o) {
  o = o || {}; const tid = 'p3shop' + (++shopSeq), sid = 'SS_' + tid;
  master.rows.push([tid, tid, sid, 'active', tid + '@shop.jp', '', 'standard', 'manual', 'active', '', '']);
  const base = { follow_days_after_ship: '5', go_live_date: '2026-01-01', dry_run: 'false', exclude_orders: '' };
  const st = Object.assign({}, base, o.settings || {});
  const settings = new Sheet([['key','value','description','editable_by_tenant']].concat(Object.keys(st).map(k => [k, st[k], '', 'FALSE'])));
  const templates = new Sheet([['template_id','subject','body','updated_at'], ['follow_v1', '件名 {{shop_name}}', '本文 {{buyer_name}} {{order_history_url}}', ''], ['review_thanks_v1', '礼', '本文', '']]);
  const hdr = o.noTrackCols ? ORD_HDR : ORD_HDR.concat(TRK_COLS);
  const orders = new Sheet([hdr].concat((o.orders || []).map(x => {
    const r = [x.n, '2026-03-15', 'bk-' + x.n, x.n + '@pc.fw.rakuten.ne.jp', '氏名' + x.n, 'ITEM-A', '商品', 3000, 1, '東京都', x.ship === undefined ? ago(6) : x.ship, x.status || 'shipped', ''];
    return o.noTrackCols ? r : r.concat([x.carrier || '', x.tn || '', x.est || '', x.dl || '']);
  })));
  const sends = new Sheet([SEND_HDR].concat((o.sends || []).map((s, i) => ['sid' + i, s[0], 'bk-' + s[0], s[1], s[2] || agoAt(1), '', s[3] === undefined ? 'sent' : s[3]])));
  const reviews = new Sheet([REV_HDR]);
  books[sid] = new SS({ settings, templates, orders, sends, reviews });
  clear();
  return { tid, sid, sheets: books[sid].sheets, settingVal: k => { const r = settings.rows.find(x => x[0] === k); return r ? r[1] : undefined; },
    setting: (k, v) => { const r = settings.rows.find(x => x[0] === k); if (r) r[1] = v; else settings.rows.push([k, v, '', 'FALSE']); clear(); },
    sendRows: () => sends.rows.slice(1), ordersRows: () => orders.rows };
}

// =====================================================================
console.log('3-1 配送会社・送り状番号の正規化');
t('normalizeCarrier_: コード', () => {
  assert.equal(ctx.normalizeCarrier_('1001', ''), 'yamato'); assert.equal(ctx.normalizeCarrier_(1001, ''), 'yamato');
  assert.equal(ctx.normalizeCarrier_('1002', ''), 'sagawa'); assert.equal(ctx.normalizeCarrier_('1003', ''), 'japanpost');
  assert.equal(ctx.normalizeCarrier_(' 1001 ', null), 'yamato');
});
t('normalizeCarrier_: 名称（コード体系が違っていた場合の保険）', () => {
  assert.equal(ctx.normalizeCarrier_('', 'ヤマト運輸'), 'yamato'); assert.equal(ctx.normalizeCarrier_('', '宅急便（ヤマト）'), 'yamato');
  assert.equal(ctx.normalizeCarrier_('', '佐川急便'), 'sagawa');
  assert.equal(ctx.normalizeCarrier_('', '日本郵便'), 'japanpost'); assert.equal(ctx.normalizeCarrier_('', 'ゆうパック'), 'japanpost'); assert.equal(ctx.normalizeCarrier_('', '郵便局'), 'japanpost');
  assert.equal(ctx.normalizeCarrier_('9999', 'ヤマト運輸'), 'yamato');
});
t('normalizeCarrier_: その他・不明', () => {
  assert.equal(ctx.normalizeCarrier_('1000', 'その他'), 'other'); assert.equal(ctx.normalizeCarrier_('', '西濃運輸'), 'other'); assert.equal(ctx.normalizeCarrier_('55', ''), 'other');
  assert.equal(ctx.normalizeCarrier_('', ''), ''); assert.equal(ctx.normalizeCarrier_(null, undefined), '');
});
t('normalizeTrackingNumber_: 空白除去・英数字とハイフンのみ・40文字まで', () => {
  assert.equal(ctx.normalizeTrackingNumber_('  1234-5678-9012 '), '1234-5678-9012'); assert.equal(ctx.normalizeTrackingNumber_(123456789012), '123456789012');
  assert.equal(ctx.normalizeTrackingNumber_('A'.repeat(40)), 'A'.repeat(40)); assert.equal(ctx.normalizeTrackingNumber_('A'.repeat(41)), '');
  ['12 34', '1234_5678', '１２３４', '番号123', '=1+1', '12/34', '', null, undefined].forEach(v => assert.equal(ctx.normalizeTrackingNumber_(v), '', String(v)));
});
t('プロバイダ枠: 3社とも available:false・fetch なし・理由あり。該当なしは null', () => {
  ['yamato', 'sagawa', 'japanpost'].forEach(k => { const p = ctx.getTrackingProvider_(k); assert.ok(p, k); assert.equal(p.available, false); assert.equal(p.fetch, null); assert.ok(p.label && p.reason); });
  assert.equal(ctx.getTrackingProvider_('other'), null); assert.equal(ctx.getTrackingProvider_(''), null); assert.equal(ctx.getTrackingProvider_('toString'), null);
  assert.equal(G('TRACKING_MAX_QUERIES_PER_RUN_'), 30); assert.equal(G('TRACKING_DEFAULT_LEAD_DAYS_'), 2);
});
t('tracking.gs に外部通信（UrlFetchApp）の呼び出しが無い', () => { assert.ok(!/UrlFetchApp/.test(load('tracking.gs').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))); });

// =====================================================================
console.log('3-1 buildOrderRow_');
const H_OLD = ORD_HDR.concat(['order_datetime', 'units', 'coupon_shop_price', 'coupon_codes', 'goods_price']);
const H_NEW = H_OLD.concat(TRK_COLS);
const mkOrder = over => Object.assign({
  orderNumber: 'N1', orderDatetime: '2026-11-01T10:00:00+0900', orderProgress: 500, totalPrice: 3000, goodsPrice: 2800,
  OrdererModel: { emailAddress: 'a@pc.fw.rakuten.ne.jp', familyName: '購入', firstName: '太郎', prefecture: '大阪府', zipCode1: '7770001', phoneNumber1: '0123456789', subAddress: '注文者住所XYZ' },
  PackageModelList: [{
    SenderModel: { prefecture: '沖縄県', familyName: '届先', firstName: '花子', zipCode1: '9000001', phoneNumber1: '0987654321', city: '那覇市', subAddress: '届け先住所ABC' },
    ItemModelList: [{ itemNumber: 'I1', itemName: '商品', units: 1 }],
    ShippingModelList: [{ shippingDate: '2026-11-02', shippingNumber: ' 1234-5678-9012 ', deliveryCompany: '1001', deliveryCompanyName: 'ヤマト運輸' }] }],
}, over || {});
const col = (row, h, c) => row[h.indexOf(c)];
t('新しい列があるとき carrier / tracking_number / est_delivery_date が入る（発送元 東京都→届け先 沖縄県=3日）', () => {
  const r = ctx.buildOrderRow_(H_NEW, mkOrder(), null, { shipFromPrefecture: '東京都' });
  assert.equal(col(r, H_NEW, 'carrier'), 'yamato'); assert.equal(col(r, H_NEW, 'tracking_number'), '1234-5678-9012');
  assert.equal(col(r, H_NEW, 'est_delivery_date'), '2026-11-05'); assert.equal(col(r, H_NEW, 'delivered_at'), '');
});
t('opts なしでも動く（発送元不明＝既定2日）。opts に発送元が無い・不正な場合も同じ', () => {
  assert.equal(col(ctx.buildOrderRow_(H_NEW, mkOrder(), null), H_NEW, 'est_delivery_date'), '2026-11-04');
  assert.equal(col(ctx.buildOrderRow_(H_NEW, mkOrder(), null, {}), H_NEW, 'est_delivery_date'), '2026-11-04');
  assert.equal(col(ctx.buildOrderRow_(H_NEW, mkOrder(), null, { shipFromPrefecture: 'どこか' }), H_NEW, 'est_delivery_date'), '2026-11-04');
});
t('届け先の都道府県が取れなければ注文者の都道府県、どちらも無ければ既定日数', () => {
  const o1 = mkOrder(); delete o1.PackageModelList[0].SenderModel.prefecture;   // 注文者=大阪府: 東京→大阪=2
  assert.equal(col(ctx.buildOrderRow_(H_NEW, o1, null, { shipFromPrefecture: '東京都' }), H_NEW, 'est_delivery_date'), '2026-11-04');
  const o2 = mkOrder(); delete o2.PackageModelList[0].SenderModel.prefecture; delete o2.OrdererModel.prefecture;
  assert.equal(col(ctx.buildOrderRow_(H_NEW, o2, null, { shipFromPrefecture: '北海道' }), H_NEW, 'est_delivery_date'), '2026-11-04');
});
t('列が無いシートでは何も変わらない（既存列は新列ありのときと完全に同じ・行の長さも増えない）', () => {
  const ro = ctx.buildOrderRow_(H_OLD, mkOrder(), null, { shipFromPrefecture: '東京都' });
  const rn = ctx.buildOrderRow_(H_NEW, mkOrder(), null, { shipFromPrefecture: '東京都' });
  assert.equal(ro.length, H_OLD.length); assert.deepEqual(plain(rn.slice(0, H_OLD.length)), plain(ro));
  const ex = ro.slice(); ex[H_OLD.indexOf('review_linked')] = 'true';
  assert.equal(ctx.buildOrderRow_(H_OLD, mkOrder(), ex)[H_OLD.indexOf('review_linked')], 'true');
});
t('行のどの列にも、届け先の住所・電話番号・氏名・届け先の都道府県は入らない', () => {
  const rn = ctx.buildOrderRow_(H_NEW, mkOrder(), null, { shipFromPrefecture: '東京都' });
  const all = JSON.stringify(rn);
  ['沖縄', '届先', '花子', '9000001', '0987654321', '那覇', '届け先住所ABC', '注文者住所XYZ', '7770001', '0123456789'].forEach(s => assert.ok(!all.includes(s), s + ' が行に入っている: ' + all));
  assert.equal(col(rn, H_NEW, 'prefecture'), '大阪府');   // 既存列（注文者の都道府県）は従来どおり
});
t('発送情報の無い注文で既存の値を空で上書きしない（carrier / tracking_number / est_delivery_date）', () => {
  const ex = ctx.buildOrderRow_(H_NEW, mkOrder(), null, { shipFromPrefecture: '東京都' });
  const o = mkOrder(); o.PackageModelList[0].ShippingModelList = [{ shippingDate: '2026-11-02' }];
  const r = ctx.buildOrderRow_(H_NEW, o, ex, { shipFromPrefecture: '東京都' });
  assert.equal(col(r, H_NEW, 'carrier'), 'yamato'); assert.equal(col(r, H_NEW, 'tracking_number'), '1234-5678-9012'); assert.equal(col(r, H_NEW, 'est_delivery_date'), '2026-11-05');
  const o2 = mkOrder(); o2.PackageModelList[0].ShippingModelList = [];
  const r2 = ctx.buildOrderRow_(H_NEW, o2, ex);
  assert.equal(col(r2, H_NEW, 'carrier'), 'yamato'); assert.equal(col(r2, H_NEW, 'tracking_number'), '1234-5678-9012');
});
t('不正な送り状番号は保存しない（既存値は保持）。新規は空', () => {
  const o = mkOrder(); o.PackageModelList[0].ShippingModelList[0].shippingNumber = '12 34 56';
  assert.equal(col(ctx.buildOrderRow_(H_NEW, o, null), H_NEW, 'tracking_number'), '');
  const o2 = mkOrder(); o2.PackageModelList[0].ShippingModelList[0].shippingNumber = 'A'.repeat(41);
  assert.equal(col(ctx.buildOrderRow_(H_NEW, o2, null), H_NEW, 'tracking_number'), '');
  const ex = ctx.buildOrderRow_(H_NEW, mkOrder(), null);
  assert.equal(col(ctx.buildOrderRow_(H_NEW, o, ex), H_NEW, 'tracking_number'), '1234-5678-9012');
});
t('発送情報が複数: shippingNumber が入っている最初のものを使う。無ければ先頭', () => {
  const o = mkOrder(); o.PackageModelList[0].ShippingModelList = [
    { shippingDate: '2026-11-02', deliveryCompany: '1002' }, { shippingDate: '2026-11-02', shippingNumber: 'ZZ-99', deliveryCompany: '1003', deliveryCompanyName: '日本郵便' }, { shippingNumber: 'LATE-1', deliveryCompany: '1001' }];
  const r = ctx.buildOrderRow_(H_NEW, o, null);
  assert.equal(col(r, H_NEW, 'tracking_number'), 'ZZ-99'); assert.equal(col(r, H_NEW, 'carrier'), 'japanpost');
  o.PackageModelList[0].ShippingModelList = [{ shippingDate: '2026-11-02', deliveryCompany: '1002' }, { deliveryCompany: '1001' }];
  const r2 = ctx.buildOrderRow_(H_NEW, o, null); assert.equal(col(r2, H_NEW, 'carrier'), 'sagawa'); assert.equal(col(r2, H_NEW, 'tracking_number'), '');
});
t('est_delivery_date: 既存値は ship_date が変わったときだけ計算し直す。発送日が無ければ作らない', () => {
  const ex = ctx.buildOrderRow_(H_NEW, mkOrder(), null, { shipFromPrefecture: '東京都' });
  ex[H_NEW.indexOf('est_delivery_date')] = '2026-11-20';   // 手で直した値（発送日が同じなら保持）
  assert.equal(col(ctx.buildOrderRow_(H_NEW, mkOrder(), ex, { shipFromPrefecture: '東京都' }), H_NEW, 'est_delivery_date'), '2026-11-20');
  const o = mkOrder(); o.PackageModelList[0].ShippingModelList[0].shippingDate = '2026-11-10';
  assert.equal(col(ctx.buildOrderRow_(H_NEW, o, ex, { shipFromPrefecture: '東京都' }), H_NEW, 'est_delivery_date'), '2026-11-13');
  const exDate = ex.slice(); exDate[H_NEW.indexOf('ship_date')] = new Date('2026-11-02T00:00:00+09:00');   // シートが日付型で返しても同じ日なら保持
  assert.equal(col(ctx.buildOrderRow_(H_NEW, mkOrder(), exDate, { shipFromPrefecture: '東京都' }), H_NEW, 'est_delivery_date'), '2026-11-20');
  const o3 = mkOrder(); o3.PackageModelList[0].ShippingModelList = []; o3.orderProgress = 300;
  assert.equal(col(ctx.buildOrderRow_(H_NEW, o3, null), H_NEW, 'est_delivery_date'), '');
});
t('upsertOrdersBatch_ は opts を渡す。opts 無しの呼び出しも従来どおり動く', () => {
  const sh = new Sheet([H_NEW]);
  ctx.upsertOrdersBatch_(sh, [mkOrder({ orderNumber: 'U1' })], { shipFromPrefecture: '東京都' });
  ctx.upsertOrdersBatch_(sh, [mkOrder({ orderNumber: 'U2' })]);
  assert.equal(sh.rows[1][H_NEW.indexOf('est_delivery_date')], '2026-11-05'); assert.equal(sh.rows[2][H_NEW.indexOf('est_delivery_date')], '2026-11-04');
  ctx.upsertOrdersBatch_(sh, [mkOrder({ orderNumber: 'U1' })]);   // 更新（opts なし）でも発送日が同じなら既存値を保持
  assert.equal(sh.rows[1][H_NEW.indexOf('est_delivery_date')], '2026-11-05'); assert.equal(sh.rows.length, 3);
});

console.log('3-1 ensureTrackingColumns_');
t('末尾に追加・冪等・既存列の順序とデータは不変', () => {
  const s = mkShop({ noTrackCols: true, orders: [{ n: 'A1' }] });
  const before = plain(s.sheets.orders.rows);
  assert.deepEqual(plain(ctx.ensureTrackingColumns_(s.tid)), TRK_COLS);
  assert.deepEqual(plain(s.sheets.orders.rows[0]), ORD_HDR.concat(TRK_COLS));
  assert.deepEqual(plain(s.sheets.orders.rows.slice(1)), before.slice(1));
  assert.deepEqual(plain(ctx.ensureTrackingColumns_(s.tid)), []); assert.deepEqual(plain(s.sheets.orders.rows[0]), ORD_HDR.concat(TRK_COLS));
});
t('一部だけある場合は足りない列だけ末尾に追加（分析列の後ろにも追記できる）', () => {
  const s = mkShop({ noTrackCols: true }); s.sheets.orders.rows[0] = ORD_HDR.concat(['order_datetime', 'carrier']);
  assert.deepEqual(plain(ctx.ensureTrackingColumns_(s.tid)), ['tracking_number', 'est_delivery_date', 'delivered_at']);
  assert.deepEqual(plain(s.sheets.orders.rows[0]), ORD_HDR.concat(['order_datetime', 'carrier', 'tracking_number', 'est_delivery_date', 'delivered_at']));
});

// =====================================================================
console.log('3-3 都道府県別リードタイム');
t('47都道府県がすべて地方に対応・距離表は対称で 1〜4 の整数・対角は1', () => {
  const m = G('PREF_REGION_'), regs = G('TRACKING_REGIONS_'), mx = G('TRACKING_LEAD_MATRIX_');
  assert.equal(Object.keys(m).length, 47);
  Object.keys(m).forEach(p => assert.ok(regs.includes(m[p]), p));
  assert.equal(mx.length, regs.length);
  for (let i = 0; i < regs.length; i++) { assert.equal(mx[i].length, regs.length); assert.equal(mx[i][i], 1);
    for (let j = 0; j < regs.length; j++) { assert.equal(mx[i][j], mx[j][i], regs[i] + regs[j]); assert.ok(Number.isInteger(mx[i][j]) && mx[i][j] >= 1 && mx[i][j] <= 4); } }
});
t('東京都／東京・京都府／京都・北海道 どちらの書き方でも判定できる', () => {
  Object.keys(G('PREF_REGION_')).forEach(p => { const short = p === '北海道' ? p : p.slice(0, -1); assert.equal(ctx.regionOfPrefecture_(short), G('PREF_REGION_')[p], short); assert.equal(ctx.regionOfPrefecture_(p), G('PREF_REGION_')[p], p); });
  assert.equal(ctx.regionOfPrefecture_('東京'), '関東'); assert.equal(ctx.regionOfPrefecture_('京都'), '関西'); assert.equal(ctx.regionOfPrefecture_('京都府'), '関西'); assert.equal(ctx.regionOfPrefecture_('北海道'), '北海道');
  assert.equal(ctx.regionOfPrefecture_(' 東京都 '), '関東'); assert.equal(ctx.regionOfPrefecture_('北海'), ''); assert.equal(ctx.regionOfPrefecture_('都'), ''); assert.equal(ctx.regionOfPrefecture_(''), '');
});
t('estimateLeadDays_: 同一地方=1・隣接=1・遠距離=2・九州↔北海道=3・沖縄=3・沖縄↔北海道=4・不明=既定2', () => {
  assert.equal(ctx.estimateLeadDays_('東京都', '埼玉県'), 1); assert.equal(ctx.estimateLeadDays_('東京', '東京都'), 1);
  assert.equal(ctx.estimateLeadDays_('東京都', '宮城県'), 1); assert.equal(ctx.estimateLeadDays_('愛知県', '大阪府'), 1);
  assert.equal(ctx.estimateLeadDays_('東京都', '大阪府'), 2); assert.equal(ctx.estimateLeadDays_('東京都', '福岡県'), 2); assert.equal(ctx.estimateLeadDays_('東京都', '北海道'), 2); assert.equal(ctx.estimateLeadDays_('北海道', '京都府'), 2);
  assert.equal(ctx.estimateLeadDays_('北海道', '福岡県'), 3); assert.equal(ctx.estimateLeadDays_('福岡県', '北海道'), 3);
  assert.equal(ctx.estimateLeadDays_('東京都', '沖縄県'), 3); assert.equal(ctx.estimateLeadDays_('沖縄県', '福岡県'), 3); assert.equal(ctx.estimateLeadDays_('沖縄', '沖縄県'), 1);
  assert.equal(ctx.estimateLeadDays_('北海道', '沖縄県'), 4); assert.equal(ctx.estimateLeadDays_('沖縄県', '北海道'), 4);
  assert.equal(ctx.estimateLeadDays_('', '東京都'), 2); assert.equal(ctx.estimateLeadDays_('東京都', ''), 2); assert.equal(ctx.estimateLeadDays_('Narnia', '東京都'), 2); assert.equal(ctx.estimateLeadDays_(null, undefined), 2);
});
t('estimateDeliveryDate_: 月またぎ・年またぎ・うるう日・Date 入力・不正入力', () => {
  assert.equal(ctx.estimateDeliveryDate_('2026-11-29', '東京都', '大阪府'), '2026-12-01');
  assert.equal(ctx.estimateDeliveryDate_('2026-12-30', '東京都', '沖縄県'), '2027-01-02');
  assert.equal(ctx.estimateDeliveryDate_('2026-02-27', '東京都', '東京都'), '2026-02-28'); assert.equal(ctx.estimateDeliveryDate_('2028-02-28', '東京都', '北海道'), '2028-03-01');
  assert.equal(ctx.estimateDeliveryDate_('2026-11-29 10:00:00', '', ''), '2026-12-01');
  assert.equal(ctx.estimateDeliveryDate_(new Date('2026-11-29T10:00:00+09:00'), '東京都', '埼玉県'), '2026-11-30');
  ['', null, undefined, 'abc', '2026-13-01', '2026-02-30', new Date('invalid')].forEach(v => assert.equal(ctx.estimateDeliveryDate_(v, '東京都', '大阪府'), '', String(v)));
});

// =====================================================================
console.log('3-4 follow_trigger / followBaseDate_');
t('getFollowTrigger_: delivered だけ delivered。未設定・ship・不正値は ship', () => {
  const s = mkShop(); assert.equal(ctx.getFollowTrigger_(s.tid), 'ship');
  [['ship', 'ship'], ['', 'ship'], ['foo', 'ship'], ['delivered', 'delivered'], [' DELIVERED ', 'delivered']].forEach(([v, e]) => { s.setting('follow_trigger', v); assert.equal(ctx.getFollowTrigger_(s.tid), e, v); });
});
t('followBaseDate_: ship / 未設定 / 不正値は ship_date を値・型を変えずに返す', () => {
  const d = new Date('2026-11-01T00:00:00+09:00');
  [d, '2026-11-01', '2026-11-01 10:00:00', '', null, undefined, 'abc'].forEach(v => {
    ['ship', '', undefined, 'whatever'].forEach(tr => assert.strictEqual(ctx.followBaseDate_({ ship_date: v, delivered_at: '2026-11-20', est_delivery_date: '2026-11-10' }, tr), v));
  });
});
t('followBaseDate_(delivered): delivered_at → est → ship+既定日数。日付型も可・不正値は次へ', () => {
  assert.equal(ctx.followBaseDate_({ ship_date: '2026-11-01', delivered_at: '2026-11-05', est_delivery_date: '2026-11-03' }, 'delivered'), '2026-11-05');
  assert.equal(ctx.followBaseDate_({ ship_date: '2026-11-01', delivered_at: '', est_delivery_date: '2026-11-03' }, 'delivered'), '2026-11-03');
  assert.equal(ctx.followBaseDate_({ ship_date: '2026-11-01', delivered_at: 'x', est_delivery_date: new Date('2026-11-04T00:00:00+09:00') }, 'delivered'), '2026-11-04');
  assert.equal(ctx.followBaseDate_({ ship_date: '2026-11-01', delivered_at: '', est_delivery_date: '' }, 'delivered'), '2026-11-03');
  assert.equal(ctx.followBaseDate_({ ship_date: '2026-11-30' }, 'delivered'), '2026-12-02');
  assert.strictEqual(ctx.followBaseDate_({ ship_date: 'abc' }, 'delivered'), 'abc');
});

// ---- 送信対象の比較 ----
const DAY = 86400000;
const diffOf = ship => Math.floor((Date.now() - new Date(ship)) / DAY);
const sentFollowOrders = s => s.sendRows().filter(r => r[3] === 'follow' && r[6] === 'sent').map(r => r[1]).sort();
// 1通目: PHASE 3 前の参照実装（起点＝ship_date）。境界（ちょうど5日）は避けた日付だけを使う
const ONE = [
  { n: 'A', ship: ago(8), est: ago(1), dl: ago(0) }, { n: 'B', ship: ago(2), est: ago(20), dl: ago(15) }, { n: 'C', ship: ago(10), est: ago(-5) }, { n: 'D', ship: ago(3) },
  { n: 'E', ship: ago(9), est: ago(0), status: 'cancelled' }, { n: 'F', ship: '', est: ago(30) }, { n: 'G', ship: '2025-12-01', est: ago(30), dl: ago(30) },
  { n: 'H', ship: ago(1), dl: ago(50) }, { n: 'I', ship: ago(12), dl: ago(1) },
];
const refOne = (orders, days, goLive) => orders.filter(o => o.status !== 'cancelled' && o.ship && o.ship >= goLive && diffOf(o.ship) >= days).map(o => o.n).sort();
console.log('3-4 1通目の送信対象');
['未設定', 'ship', '不正値'].forEach(label => {
  t(`follow_trigger ${label}: est_delivery_date / delivered_at に値があっても送信対象は従来（起点＝ship_date）と完全に一致`, () => {
    const s = mkShop({ orders: ONE, settings: label === '未設定' ? {} : { follow_trigger: label === 'ship' ? 'ship' : 'bogus' } });
    sentMails.length = 0; ctx.sendPendingMails(s.tid);
    const want = refOne(ONE, 5, '2026-01-01'); assert.ok(want.length >= 3, '参照側が空では検証にならない: ' + want);
    assert.deepEqual(sentFollowOrders(s), want);
    assert.equal(sentMails.length, want.length);
  });
});
t('配送列の無い（旧）シートでも未設定なら従来どおり', () => {
  const s = mkShop({ orders: ONE, noTrackCols: true }); ctx.sendPendingMails(s.tid);
  assert.deepEqual(sentFollowOrders(s), refOne(ONE, 5, '2026-01-01'));
});
t("follow_trigger='delivered' の配送列が無い旧シートは ship_date＋既定2日で数える（落ちない）", () => {
  const o = [{ n: 'X', ship: ago(9) }, { n: 'Y', ship: ago(6) }];
  const s = mkShop({ orders: o, noTrackCols: true, settings: { follow_trigger: 'delivered' } }); ctx.sendPendingMails(s.tid);
  assert.deepEqual(sentFollowOrders(s), ['X']);
});
t("follow_trigger='delivered': delivered_at 優先 → est → ship+既定日数。起点が未来なら送らない", () => {
  const O = [
    { n: 'D1', ship: ago(12), dl: ago(8), est: ago(1) },   // delivered_at が起点で8日 → 送る
    { n: 'D2', ship: ago(12), dl: ago(2), est: ago(10) },  // delivered_at(2日前)が est より優先 → まだ
    { n: 'D3', ship: ago(12), est: ago(8) },               // est が起点で8日 → 送る
    { n: 'D4', ship: ago(12), est: ago(-3) },              // 到着推定が未来 → 送らない
    { n: 'D5', ship: ago(9) },                             // どちらも無い: ship+2 = 7日前 → 送る
    { n: 'D6', ship: ago(6) },                             // ship+2 = 4日前 → まだ（ship_date 起点なら送られる注文）
    { n: 'D7', ship: ago(12), est: ago(7) },               // est から7日 → 送る
    { n: 'D8', ship: ago(12), est: ago(3) },               // est から3日 → まだ
    { n: 'D9', ship: ago(12), est: ago(8), status: 'cancelled' },
  ];
  const s = mkShop({ orders: O, settings: { follow_trigger: 'delivered' } }); ctx.sendPendingMails(s.tid);
  assert.deepEqual(sentFollowOrders(s), ['D1', 'D3', 'D5', 'D7']);
  assert.ok(refOne(O, 5, '2026-01-01').includes('D6'), 'ship 起点なら D6 は送られる（対比）');
});
t("'delivered' でも go_live_date は ship_date で判定する。メール本文の {{ship_date}} は発送日", () => {
  const O = [{ n: 'G1', ship: '2025-12-20', dl: ago(20) }, { n: 'G2', ship: ago(12), dl: ago(8) }];
  const s = mkShop({ orders: O, settings: { follow_trigger: 'delivered' } });
  s.sheets.templates.rows[1][2] = '発送 {{ship_date}}'; clear(); sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.deepEqual(sentFollowOrders(s), ['G2']);
  const sd = ago(12).replace(/-/g, '/'); assert.ok(sentMails[0].body.includes(sd), sentMails[0].body + ' / ' + sd);
});

console.log('3-4 2通目・3通目の送信対象');
const STEP_SETTINGS = { follow_steps_since: '2026-01-01', follow_step2_enabled: 'true', follow_step2_days: '8', follow_step2_subject: '2通目 {{buyer_name}}', follow_step2_body: '本文2' };
const mkStepShop = (orders, extra) => mkShop({ orders, settings: Object.assign({}, STEP_SETTINGS, extra || {}), sends: orders.map(o => [o.n, 'follow', agoAt(3), 'sent']) });
const targetsOf = r => r.targets.map(x => x.step + ':' + x.order_number).sort();
const STEPO = [
  { n: 'S1', ship: ago(12), est: ago(1), dl: ago(0) }, { n: 'S2', ship: ago(6), est: ago(30), dl: ago(25) }, { n: 'S3', ship: ago(15), est: ago(-4) },
  { n: 'S4', ship: ago(20), dl: ago(3) }, { n: 'S5', ship: ago(30) }, { n: 'S6', ship: ago(10), status: 'cancelled', est: ago(30) },
];
['未設定', 'ship'].forEach(label => t(`2・3通目 follow_trigger ${label}: targets が従来（起点＝ship_date）と完全に一致`, () => {
  const s = mkStepShop(STEPO, label === 'ship' ? { follow_trigger: 'ship' } : {});
  const r = ctx.collectPendingFollowSteps_(s.tid);
  const want = STEPO.filter(o => o.status !== 'cancelled' && diffOf(o.ship) >= 8).map(o => '2:' + o.n).sort();
  assert.ok(want.length >= 3); assert.deepEqual(targetsOf(r), want);
}));
t("2・3通目 follow_trigger='delivered': 1通目と同じ起点（delivered_at → est → ship+既定日数）", () => {
  const O = [
    { n: 'T1', ship: ago(20), dl: ago(10) },                 // 送る
    { n: 'T2', ship: ago(20), dl: ago(3), est: ago(15) },    // delivered_at 優先でまだ
    { n: 'T3', ship: ago(20), est: ago(12) },                // 送る
    { n: 'T4', ship: ago(20), est: ago(-3) },                // 未来
    { n: 'T5', ship: ago(14) },                              // ship+2=12日前 → 送る
    { n: 'T6', ship: ago(8) },                               // ship+2=6日前 → まだ（ship 起点なら8日で送られうる）
  ];
  const s = mkStepShop(O, { follow_trigger: 'delivered' });
  assert.deepEqual(targetsOf(ctx.collectPendingFollowSteps_(s.tid)), ['2:T1', '2:T3', '2:T5']);
});
t('3通目も同じ起点（delivered）', () => {
  const O = [{ n: 'U1', ship: ago(30), est: ago(14) }, { n: 'U2', ship: ago(30), est: ago(5) }];
  const s = mkShop({ orders: O, settings: Object.assign({}, STEP_SETTINGS, { follow_trigger: 'delivered', follow_step3_enabled: 'true', follow_step3_days: '12', follow_step3_subject: '3', follow_step3_body: '3' }),
    sends: O.map(o => [o.n, 'follow', agoAt(5), 'sent']).concat(O.map(o => [o.n, 'follow2', agoAt(3), 'sent'])) });
  assert.deepEqual(targetsOf(ctx.collectPendingFollowSteps_(s.tid)), ['3:U1']);
});

// =====================================================================
console.log('3-2 updateTrackingStatuses_');
const trkOrders = (n, extra) => Array.from({ length: n }, (_, i) => Object.assign({ n: 'K' + String(i + 1).padStart(2, '0'), ship: ago(5), carrier: 'yamato', tn: 'T' + String(i + 1).padStart(4, '0') }, extra || {}));
const dlOf = s => s.ordersRows().slice(1).map(r => r[ORD_HDR.length + 3]);
t('既定のプロバイダ（3社とも available:false）では UrlFetchApp が呼ばれず queried=0', () => {
  const O = [{ n: 'Y1', carrier: 'yamato', tn: 'A1' }, { n: 'S1', carrier: 'sagawa', tn: 'A2' }, { n: 'J1', carrier: 'japanpost', tn: 'A3' }];
  const s = mkShop({ orders: O, settings: { follow_trigger: 'delivered' } }); fetchCalls = 0;
  const r = plain(ctx.updateTrackingStatuses_(s.tid)); assert.deepEqual(r, { queried: 0, updated: 0, deferred: 0, unavailable: 3 }); assert.equal(fetchCalls, 0);
  assert.deepEqual(dlOf(s), ['', '', '']);
});
t('fetchOrders 経路（外部取得をモック）でも配送会社への通信なし。配送状況の更新が失敗しても受注取得は完走する', () => {
  const s = mkShop({ orders: [{ n: 'Y1', carrier: 'yamato', tn: 'A1' }], settings: { follow_trigger: 'delivered' } });
  const orig = { s: ctx.searchOrderNumbers_, c: ctx.syncCancelledOrders_, u: ctx.updateTrackingStatuses_ };
  try {
    ctx.searchOrderNumbers_ = () => []; ctx.syncCancelledOrders_ = () => 0; fetchCalls = 0;
    ctx.fetchOrders(s.tid); assert.equal(fetchCalls, 0);
    ctx.updateTrackingStatuses_ = () => { throw new Error('boom'); };
    assert.doesNotThrow(() => ctx.fetchOrders(s.tid));
  } finally { ctx.searchOrderNumbers_ = orig.s; ctx.syncCancelledOrders_ = orig.c; ctx.updateTrackingStatuses_ = orig.u; }
});
t("follow_trigger が 'delivered' でなければ（未設定・ship）何もしない（偽プロバイダも呼ばれない）", () => {
  let called = 0; const P = { yamato: { available: true, fetch: () => { called++; return { delivered: true, delivered_at: '2026-11-20' }; } } };
  ['ship', undefined].forEach(v => { const s = mkShop({ orders: trkOrders(3), settings: v ? { follow_trigger: v } : {} });
    assert.deepEqual(plain(ctx.updateTrackingStatuses_(s.tid, P)), { queried: 0, updated: 0, deferred: 0, unavailable: 0 }); assert.deepEqual(dlOf(s), ['', '', '']); });
  assert.equal(called, 0);
});
t('偽プロバイダ: 上限30件・超過は deferred・delivered_at が書かれる・例外の注文はスキップ・不正な日付は書かない・次回に回る', () => {
  const calls = [];
  const P = { yamato: { available: true, fetch: tn => { calls.push(tn); if (tn === 'T0001') throw new Error('x'); if (tn === 'T0002') return { delivered: true, delivered_at: '2026-13-45' };
    if (tn === 'T0003') return { delivered: false }; return { delivered: true, delivered_at: '2026-11-20' }; } } };
  const O = trkOrders(35).concat([
    { n: 'Z1', ship: ago(5), carrier: 'yamato', tn: 'Q1', status: 'cancelled' }, { n: 'Z2', ship: '', carrier: 'yamato', tn: 'Q2' }, { n: 'Z3', ship: ago(5), carrier: 'yamato', tn: 'Q3', dl: '2026-11-01' },
    { n: 'Z4', ship: ago(5), carrier: 'yamato', tn: '' }, { n: 'Z5', ship: ago(5), carrier: '', tn: 'Q5' }, { n: 'Z6', ship: ago(5), carrier: 'other', tn: 'Q6' }, { n: 'Z7', ship: ago(5), carrier: 'sagawa', tn: 'Q7' }]);
  const s = mkShop({ orders: O, settings: { follow_trigger: 'delivered' } }); fetchCalls = 0;
  const r = plain(ctx.updateTrackingStatuses_(s.tid, P));
  assert.deepEqual(r, { queried: 30, updated: 27, deferred: 5, unavailable: 2 }); assert.equal(calls.length, 30); assert.equal(fetchCalls, 0);
  assert.deepEqual(calls.slice(0, 3), ['T0001', 'T0002', 'T0003']); assert.ok(!calls.some(c => /^Q/.test(c)));
  const d = dlOf(s); assert.deepEqual(d.slice(0, 4), ['', '', '', '2026-11-20']); assert.equal(d[29], '2026-11-20'); assert.equal(d[30], ''); assert.equal(d[35], ''); assert.equal(d[37], '2026-11-01');
  // 次回: 残り（T0001〜T0003 と超過分5件）を問い合わせる
  calls.length = 0; const r2 = plain(ctx.updateTrackingStatuses_(s.tid, P));
  assert.deepEqual(r2, { queried: 8, updated: 5, deferred: 0, unavailable: 2 }); assert.deepEqual(calls.slice(3), ['T0031', 'T0032', 'T0033', 'T0034', 'T0035']);
});
t('配送列の無いシートでは何もしない', () => {
  const s = mkShop({ orders: [{ n: 'A1' }], noTrackCols: true, settings: { follow_trigger: 'delivered' } });
  assert.deepEqual(plain(ctx.updateTrackingStatuses_(s.tid, { yamato: { available: true, fetch: () => { throw new Error('呼ばれない'); } } })), { queried: 0, updated: 0, deferred: 0, unavailable: 0 });
});

// =====================================================================
console.log('3-4 設定の保存・取得');
const FP = over => ({ follow: Object.assign({ delay_days: 5, subject: '件名', body: '本文 {{buyer_name}}' }, over || {}) });
t('保存: trigger と ship_from_prefecture が settings に入り、取得できる。履歴の対象キーにも入る', () => {
  const s = mkShop(); const g0 = ctx.getStoreSettings_(s.tid).follow;
  assert.equal(g0.trigger, 'ship'); assert.equal(g0.ship_from_prefecture, ''); assert.equal(g0.prefectures.length, 47); assert.equal(g0.prefectures[12], '東京都');
  const r = ctx.saveStoreSettings_(s.tid, FP({ trigger: 'delivered', ship_from_prefecture: '東京都' })); assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.settingVal('follow_trigger'), 'delivered'); assert.equal(s.settingVal('ship_from_prefecture'), '東京都');
  const g = ctx.getStoreSettings_(s.tid).follow; assert.equal(g.trigger, 'delivered'); assert.equal(g.ship_from_prefecture, '東京都');
  assert.ok(G('REVIEW_TIER_SETTING_KEYS_').includes('follow_trigger') && G('REVIEW_TIER_SETTING_KEYS_').includes('ship_from_prefecture'));
  assert.ok(JSON.stringify(s.sheets.settings_history.rows).includes('follow_trigger'));
  assert.equal(ctx.saveStoreSettings_(s.tid, FP({ trigger: 'ship', ship_from_prefecture: '' })).ok, true); assert.equal(s.settingVal('follow_trigger'), 'ship'); assert.equal(s.settingVal('ship_from_prefecture'), '');
});
t('省略したら既存値は変えない（follow を送らない保存・trigger だけ省略の保存）', () => {
  const s = mkShop({ settings: { follow_trigger: 'delivered', ship_from_prefecture: '大阪府' } });
  assert.equal(ctx.saveStoreSettings_(s.tid, FP()).ok, true); assert.equal(s.settingVal('follow_trigger'), 'delivered'); assert.equal(s.settingVal('ship_from_prefecture'), '大阪府');
  assert.equal(ctx.saveStoreSettings_(s.tid, { exclusion: { min_amount: 100 } }).ok, true); assert.equal(s.settingVal('follow_trigger'), 'delivered');
  assert.equal(ctx.saveStoreSettings_(s.tid, FP({ trigger: 'ship' })).ok, true); assert.equal(s.settingVal('follow_trigger'), 'ship'); assert.equal(s.settingVal('ship_from_prefecture'), '大阪府');
  const m = mkShop(); assert.equal(ctx.saveStoreSettings_(m.tid, FP()).ok, true); assert.equal(m.settingVal('follow_trigger'), undefined, '省略時に行も作らない');
});
t('検証エラー bad_follow_trigger / bad_prefecture（何も書かれない）', () => {
  const s = mkShop({ settings: { follow_trigger: 'delivered', ship_from_prefecture: '大阪府' } }); const snap = JSON.stringify(s.sheets.settings.rows);
  ['foo', '', 'Delivered', 1, null, true].forEach(v => assert.equal(ctx.saveStoreSettings_(s.tid, FP({ trigger: v })).error, 'bad_follow_trigger', String(v)));
  ['東京', 'Narnia', '東京都都', 123, '北海'].forEach(v => assert.equal(ctx.saveStoreSettings_(s.tid, FP({ ship_from_prefecture: v })).error, 'bad_prefecture', String(v)));
  assert.equal(JSON.stringify(s.sheets.settings.rows), snap);
});
t('設定キーの既定は空・店舗編集不可（新規テナントの settings に追記される定義）', () => {
  const defs = G('TENANT_SETTING_DEFS_');
  ['follow_trigger', 'ship_from_prefecture'].forEach(k => { const d = defs.find(x => x.key === k); assert.ok(d, k); assert.equal(d.value, ''); assert.equal(d.editable, 'FALSE'); });
});
t('ここまでの全テストで配送会社への通信は一度も発生していない', () => { assert.equal(fetchCalls, 0); });

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
