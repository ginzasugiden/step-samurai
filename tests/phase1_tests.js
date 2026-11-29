// node tests/phase1_tests.js — PHASE 1: 購入履歴URL / 受注・レビュー一覧 / レビュー施策の効果 / 送信除外 / フォローメール2通目・3通目
// すべて架空データ。既定（新しい設定キーが未設定）のとき、フォロー・レビューお礼の送信対象と送信日が従来と完全に同じであることを固定する。
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const SRC = path.join(__dirname, '..', 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8');
const { ssBuildCsv } = require(path.join(__dirname, '..', 'webui', 'orderlist.js'));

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

const ctx = { PropertiesService, CacheService, Utilities, Logger, SpreadsheetApp, LockService, MailApp, console, isDryRun_: () => false };
vm.createContext(ctx);
['tenant.gs', 'config.gs', 'billing.gs', 'auth.gs', 'reviews_import.gs', 'tracking.gs', 'mailer.gs', 'review_thanks.gs', 'review_tiers.gs', 'line.gs', 'order_list.gs', 'analytics_agg.gs', 'analytics_query.gs', 'sync_alerts.gs', 'reviews_ext.gs', 'admin_api.gs', 'webapp.gs']
  .forEach(f => vm.runInContext(load(f), ctx, { filename: f }));
vm.runInContext(`ContentService = { createTextOutput: s => ({ _s: s, setMimeType() { return this; }, getContent() { return this._s; } }), MimeType: { JSON: 1, TEXT: 2 } };`, ctx);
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
const call = (token, action, payload) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token, action, payload }) } }).getContent());

// ---- 日付ヘルパ（実時間基準。ship_date は余裕を持たせる: new Date('yyyy-MM-dd') は UTC 0時扱いのため、時刻次第で±1日ぶれる） ----
const todayJst = () => jst(new Date()).toISOString().slice(0, 10);
const ago = n => jst(new Date(Date.now() - n * 86400000)).toISOString().slice(0, 10);
const agoAt = (n, hms) => ago(n) + ' ' + (hms || '10:00:00');

// ---- 店舗フィクスチャ ----
const ORD_HDR = ['order_number','order_date','buyer_key','masked_email','buyer_name','item_code','item_name','amount','purchase_count','prefecture','ship_date','status','review_linked'];
const SEND_HDR = ['send_id','order_number','buyer_key','type','sent_at','template_id','result'];
const REV_HDR = ['review_id','order_number','buyer_key','item_code','rating','posted_at','body','deleted_at'];
let shopSeq = 0;
/** o: { settings:{k:v}, orders:[{n,..}], sends:[[order,buyer,type,sent_at,tpl,result,(tier_no)]], reviews:[[order,rating,posted_at,deleted_at]] } */
function mkShop(o) {
  o = o || {}; const tid = 'p1shop' + (++shopSeq), sid = 'SS_' + tid;
  master.rows.push([tid, tid, sid, 'active', tid + '@shop.jp', '', 'standard', 'manual', 'active', '', '']);
  const base = { follow_days_after_ship: '5', go_live_date: '2026-01-01', dry_run: 'false', exclude_orders: '' };
  const st = Object.assign({}, base, o.settings || {});
  const settings = new Sheet([['key','value','description','editable_by_tenant']].concat(Object.keys(st).map(k => [k, st[k], '', 'FALSE'])));
  const templates = new Sheet([['template_id','subject','body','updated_at'], ['follow_v1', '件名 {{shop_name}}', '本文 {{buyer_name}} {{order_history_url}}', ''], ['review_thanks_v1', '礼', '本文', '']]);
  const orders = new Sheet([ORD_HDR].concat((o.orders || []).map(x => [x.n, x.od === undefined ? '2026-03-15' : x.od, x.bk === undefined ? 'bk-' + x.n : x.bk, x.me === undefined ? x.n + '@pc.fw.rakuten.ne.jp' : x.me, x.name || '氏名' + x.n, x.item === undefined ? 'ITEM-A' : x.item,
    '商品', x.amount === undefined ? 3000 : x.amount, 1, '東京都', x.ship === undefined ? ago(6) : x.ship, x.status || 'shipped', x.rl === undefined ? '' : x.rl])));
  const sends = new Sheet([SEND_HDR].concat((o.sends || []).map((s, i) => ['sid' + i, s[0], s[1] === undefined ? 'bk-' + s[0] : s[1], s[2], s[3] || agoAt(1), s[4] || '', s[5] === undefined ? 'sent' : s[5]].concat(s[6] === undefined ? [] : [s[6]]))));
  if ((o.sends || []).some(s => s[6] !== undefined)) { sends.rows[0] = SEND_HDR.concat(['tier_no', 'rating']); }
  const reviews = new Sheet([REV_HDR].concat((o.reviews || []).map((r, i) => ['R' + i, r[0], 'b', '', r[1], r[2] || ago(1), '本文', r[3] || ''])));
  books[sid] = new SS({ settings, templates, orders, sends, reviews });
  clear();
  return { tid, sid, book: books[sid], sheets: books[sid].sheets, setting: (k, v) => { const r = settings.rows.find(x => x[0] === k); if (r) r[1] = v; else settings.rows.push([k, v, '', 'FALSE']); clear(); },
    settingVal: k => { const r = settings.rows.find(x => x[0] === k); return r ? r[1] : undefined; },
    sendRows: () => sends.rows.slice(1) };
}
const G = name => vm.runInContext(name, ctx);   // トップレベル const は ctx のプロパティにならないので評価して取る
const toList = () => sentMails.map(m => m.to);

// =====================================================================
console.log('1-1 購入履歴URL buildOrderHistoryUrl_');
const U = 'https://order.my.rakuten.co.jp/purchase-history/order-list?order_year=';
t('文字列・Date・日時つき文字列。月は2桁ゼロ埋め', () => {
  assert.equal(ctx.buildOrderHistoryUrl_('2026-11-03'), U + '2026&order_month=11');
  assert.equal(ctx.buildOrderHistoryUrl_('2026-01-31'), U + '2026&order_month=01');
  assert.equal(ctx.buildOrderHistoryUrl_('2026-09-30 23:59:59'), U + '2026&order_month=09');
  assert.equal(ctx.buildOrderHistoryUrl_(new Date('2025-03-05T10:00:00+09:00')), U + '2025&order_month=03');
  assert.equal(ctx.buildOrderHistoryUrl_(new Date('2026-03-31T16:00:00Z')), U + '2026&order_month=04', 'JST の暦日で判定する');
});
t('空・null・不正・実在しない日付は購入履歴トップ', () => {
  ['', null, undefined, 'abc', '2026-13-01', '2026-02-30', new Date('invalid'), 0].forEach(v => assert.equal(ctx.buildOrderHistoryUrl_(v), 'https://order.my.rakuten.co.jp/', String(v)));
  assert.equal(G('ORDER_HISTORY_TOP_URL_'), 'https://order.my.rakuten.co.jp/');
});
t('使える変数の一覧に order_history_url が出る（画面・保存時の警告対象）', () => {
  assert.ok(G('TIER_MAIL_VARIABLES_').includes('order_history_url')); assert.ok(G('KNOWN_TEMPLATE_PLACEHOLDERS_').includes('order_history_url'));
  assert.deepEqual(plain(ctx.findUnknownTierPlaceholders_('{{order_history_url}}')), []); assert.deepEqual(plain(ctx.findUnknownPlaceholders_('{{order_history_url}}')), []);
  const s = mkShop(); assert.ok(ctx.getStoreSettings_(s.tid).variables.includes('order_history_url'));
});
t('フォローメール（1通目）の本文で展開される（注文日の年月）', () => {
  const s = mkShop({ orders: [{ n: 'A1', od: '2026-03-15' }] }); sentMails.length = 0;
  ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 1);
  assert.ok(sentMails[0].body.includes(U + '2026&order_month=03'), sentMails[0].body);
});
t('注文日が空の注文はトップ URL', () => {
  const s = mkShop({ orders: [{ n: 'A1', od: '' }] }); sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.ok(sentMails[0].body.includes('https://order.my.rakuten.co.jp/') && !sentMails[0].body.includes('order_year'));
});
t('レビューお礼（★段階別）の本文で展開される', () => {
  const s = mkShop({ orders: [{ n: 'A1', od: '2026-07-20' }], reviews: [['A1', 5, ago(1)]], settings: { review_thanks_since: '2026-01-01', review_tier_count: '1', tier1_enabled: 'true', tier1_subject: '礼', tier1_body: '履歴 {{order_history_url}}' } });
  sentMails.length = 0; const p = ctx.collectPendingReviewThanks_(s.tid); assert.equal(p.targets.length, 1);
  assert.equal(p.targets[0].order_date, '2026-07-20');
  ctx.sendPendingReviewThanks(s.tid); assert.equal(sentMails.length, 1); assert.ok(sentMails[0].body.includes(U + '2026&order_month=07'), sentMails[0].body);
});
t('dry_run=true の店舗でも、プレビューは新変数を展開する（follow / follow2 / follow3 / review）', () => {
  const s = mkShop({ settings: { dry_run: 'true', review_tier_count: '1', tier1_enabled: 'true', tier1_subject: 'x', tier1_body: 'y' } });
  const ym = todayJst(); const want = U + ym.slice(0, 4) + '&order_month=' + ym.slice(5, 7);
  ['follow', 'follow2', 'follow3'].forEach(ty => { const r = ctx.previewStoreMail(s.tid, ty, null, { subject: 'S {{order_history_url}}', body: 'B {{order_history_url}}' }); assert.equal(r.ok, true, ty); assert.ok(r.subject.includes(want) && r.body.includes(want), ty); });
  const r = ctx.previewStoreMail(s.tid, 'review', 1, { subject: 'a', body: '{{order_history_url}}', coupon_url: '' }); assert.ok(r.body.includes(want));
});
t('テスト送信（handleSendTestMail_ / send_test_mail）の変数にも入る（dry_run 応答の件名で確認）', () => {
  const s = mkShop({ settings: { dry_run: 'true' } });
  s.sheets.templates.rows[1][1] = '履歴 {{order_history_url}}'; clear();
  const token = ctx.issueTenantToken_(s.tid); const r = call(token, 'send_test_mail', {});
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.dry_run, true); assert.ok(r.subject.includes('order_year=') && r.subject.startsWith('[テスト送信]'), r.subject);
});

// =====================================================================
console.log('1-2 受注・レビュー一覧 list_orders_reviews');
const NAME_A = '秘匿太郎', MAIL_A = 'hitoku-taro@example.invalid';
const listShop = () => mkShop({
  orders: [
    { n: 'L1', od: ago(3), ship: ago(2), name: NAME_A, me: MAIL_A }, { n: 'L2', od: ago(10), ship: ago(8) }, { n: 'L3', od: ago(10), ship: '' }, { n: 'L4', od: ago(40), ship: ago(38) },
    { n: 'L5', od: ago(200), ship: ago(199) }, { n: 'L6', od: ago(3), ship: ago(2), status: 'cancelled' },
  ],
  sends: [['L1', 'bk-L1', 'follow', agoAt(1, '09:00:00')], ['L1', 'bk-L1', 'follow', agoAt(0, '08:00:00')], ['L1', 'bk-L1', 'follow2', agoAt(0, '12:00:00')], ['L1', 'bk-L1', 'follow_test_abcd1234', agoAt(0, '13:00:00')],
    ['L2', 'bk-L2', 'follow', agoAt(5), '', 'error: boom'], ['L4', 'bk-L4', 'follow', agoAt(30), '', 'sent'], ['L1', 'bk-L1', 'review_thanks', agoAt(0, '11:00:00'), '', 'sent', 2], ['L1', 'bk-L1', 'review_thanks', agoAt(0, '07:00:00'), '', 'sent', 1],
    ['L4', 'bk-L4', 'review_thanks_test_zz', agoAt(0), '', 'sent', 1], ['L2', 'bk-L2', 'review_thanks', agoAt(1), '', 'error: x', 1]],
  reviews: [['L1', 5, ago(1) + ' 10:00:00'], ['L1', 3, ago(2) + ' 10:00:00'], ['L2', 4, ago(5)], ['L4', 2, ago(30), ago(29)], ['L5', 5, ago(100)]],
});
t('既定は直近90日（from=今日-89、to=今日）。新しい注文日順。個人情報の列は応答に無い', () => {
  const s = listShop(); const r = ctx.listOrdersReviews_(s.tid, {});
  assert.equal(r.ok, true); assert.equal(r.to, todayJst()); assert.equal(r.from, ago(89)); assert.equal(r.truncated, false);
  assert.deepEqual(plain(r.rows.map(x => x.order_number)).sort(), ['L1', 'L2', 'L3', 'L4', 'L6']);
  assert.deepEqual(r.rows.map(x => x.order_date), r.rows.map(x => x.order_date).slice().sort().reverse(), '注文日の降順'); assert.equal(r.total, 5);
  assert.ok(!r.rows.some(x => x.order_number === 'L5'), '90日より前は出ない');
  const json = JSON.stringify(r); [NAME_A, MAIL_A, '氏名L2', '@pc.fw.rakuten', 'bk-L1', 'buyer', 'masked_email', 'prefecture', '東京都'].forEach(x => assert.ok(!json.includes(x), '応答に含まれてはいけない: ' + x));
  assert.deepEqual(Object.keys(r.rows[0]).sort(), ['follow_sent_at', 'has_review', 'line_linked', 'order_date', 'order_number', 'rating', 'review_posted_at', 'ship_date', 'status', 'thanks_sent_at', 'tier_no']);   // line_linked は PHASE 4 で追加（LINE が無効なら常に false）
});
t('最新の sent_at を選ぶ（follow は今日 08:00 が昨日 09:00 より新しい）／ tier_no は最新のお礼行', () => {
  const s = listShop(); const r = ctx.listOrdersReviews_(s.tid, {}); const by = n => r.rows.find(x => x.order_number === n);
  assert.equal(by('L1').follow_sent_at, agoAt(0, '08:00:00')); assert.equal(by('L1').thanks_sent_at, agoAt(0, '11:00:00')); assert.equal(by('L1').tier_no, 2);
  assert.equal(by('L2').follow_sent_at, '', 'error 行は数えない'); assert.equal(by('L2').thanks_sent_at, '');
  assert.equal(by('L4').follow_sent_at, agoAt(30)); assert.equal(by('L4').thanks_sent_at, '', 'review_thanks_test_* は数えない'); assert.equal(by('L4').tier_no, '');
  assert.equal(by('L3').follow_sent_at, ''); assert.equal(by('L6').status, 'cancelled');
});
t('レビューは collectReviewsByOrder_ と同じ規則（最低評価・最新投稿日・削除済みは除外）', () => {
  const s = listShop(); const r = ctx.listOrdersReviews_(s.tid, {}); const by = n => r.rows.find(x => x.order_number === n);
  assert.equal(by('L1').has_review, true); assert.equal(by('L1').rating, 3); assert.equal(by('L1').review_posted_at, ago(1));
  assert.equal(by('L2').has_review, true); assert.equal(by('L2').rating, 4);
  assert.equal(by('L4').has_review, false, '削除済みのみ'); assert.equal(by('L4').rating, ''); assert.equal(by('L3').has_review, false);
});
t('期間指定・レビュー絞り込み（あり/なし）', () => {
  const s = listShop();
  const wide = ctx.listOrdersReviews_(s.tid, { from: ago(250), to: todayJst() }); assert.equal(wide.total, 6); assert.equal(wide.rows[wide.rows.length - 1].order_number, 'L5');
  const yes = ctx.listOrdersReviews_(s.tid, { from: ago(250), to: todayJst(), review: 'yes' }); assert.deepEqual(plain(yes.rows.map(x => x.order_number)).sort(), ['L1', 'L2', 'L5']);
  const no = ctx.listOrdersReviews_(s.tid, { from: ago(250), to: todayJst(), review: 'no' }); assert.deepEqual(plain(no.rows.map(x => x.order_number)).sort(), ['L3', 'L4', 'L6']); assert.equal(no.total, 3);
  const narrow = ctx.listOrdersReviews_(s.tid, { from: ago(10), to: ago(10) }); assert.deepEqual(plain(narrow.rows.map(x => x.order_number)).sort(), ['L2', 'L3']);
  assert.equal(ctx.listOrdersReviews_(s.tid, { review: 'maybe' }).error, 'invalid_filter');
});
t('不正な期間・長すぎる期間（最大400日）', () => {
  const s = listShop();
  ['abc', '2026-13-01', '2026-02-30', '2026/01/01'].forEach(v => assert.equal(ctx.listOrdersReviews_(s.tid, { from: v }).error, 'invalid_period', v));
  assert.equal(ctx.listOrdersReviews_(s.tid, { from: '2026-05-02', to: '2026-05-01' }).error, 'invalid_period');
  assert.equal(ctx.listOrdersReviews_(s.tid, { from: '2025-01-01', to: '2026-02-06' }).error, 'period_too_long');   // 401日
  assert.equal(ctx.listOrdersReviews_(s.tid, { from: '2025-01-01', to: '2026-02-06' }).ok, false);
  assert.equal(ctx.listOrdersReviews_(s.tid, { from: '2025-01-01', to: '2026-02-05' }).ok, true, '400日ちょうどは可');
});
t('2000行を超えたら truncated:true（total は全件数、新しい順に2000行）', () => {
  const orders = []; for (let i = 0; i < 2100; i++) orders.push({ n: 'M' + String(i).padStart(5, '0'), od: ago(i % 80), ship: ago(i % 80) });
  const s = mkShop({ orders }); const r = ctx.listOrdersReviews_(s.tid, {});
  assert.equal(r.total, 2100); assert.equal(r.truncated, true); assert.equal(r.rows.length, 2000);
  const ds = r.rows.map(x => x.order_date); assert.deepEqual(ds, ds.slice().sort().reverse());
  const r2 = ctx.listOrdersReviews_(mkShop({ orders: orders.slice(0, 2000) }).tid, {}); assert.equal(r2.truncated, false); assert.equal(r2.rows.length, 2000);
});
t('orders タブが空・無い店舗でも落ちない', () => {
  const s = mkShop(); const r = ctx.listOrdersReviews_(s.tid, {}); assert.equal(r.ok, true); assert.equal(r.total, 0); assert.deepEqual(plain(r.rows), []);
  delete s.book.sheets.orders; assert.equal(ctx.listOrdersReviews_(s.tid, {}).total, 0);
});
t('読み取り専用: 呼び出し前後でシートが変わらない', () => {
  const s = listShop(); const snap = JSON.stringify(Object.keys(s.sheets).map(k => s.sheets[k].rows)); ctx.listOrdersReviews_(s.tid, { from: ago(250), to: todayJst() });
  assert.equal(JSON.stringify(Object.keys(s.sheets).map(k => s.sheets[k].rows)), snap);
});
t('webapp 経由: tenant_id は常にトークン由来（payload の tenant_id は無視）。他店のデータは返らず、トークン無しは unauthorized', () => {
  const a = listShop(), b = mkShop({ orders: [{ n: 'B-ONLY', od: ago(1) }] });
  const token = ctx.issueTenantToken_(b.tid);
  const r = call(token, 'list_orders_reviews', { tenant_id: a.tid, from: ago(250), to: todayJst() });
  assert.equal(r.ok, true); assert.deepEqual(r.rows.map(x => x.order_number), ['B-ONLY']);
  assert.equal(call('bogus', 'list_orders_reviews', {}).error, 'unauthorized');
  assert.ok(!JSON.stringify(r).includes(NAME_A));
});

console.log('ssBuildCsv（webui/orderlist.js）');
t('UTF-8 BOM・CRLF・全値を "…" で囲む・" は ""', () => {
  const csv = ssBuildCsv([{ order_number: 'N"1', order_date: '2026-11-01', ship_date: '', follow_sent_at: '2026-11-05 10:00:00', has_review: true, rating: 5, thanks_sent_at: '', tier_no: 1 }]);
  assert.equal(csv.charCodeAt(0), 0xFEFF); const lines = csv.slice(1).split('\r\n');
  assert.equal(lines.length, 2); assert.equal(lines[0], '"注文番号","注文日","発送日","フォロー送信日時","レビュー","★","お礼送信日時","クーポン段階","LINE連携"');
  assert.equal(lines[1], '"N""1","2026-11-01","","2026-11-05 10:00:00","あり","5","","1","なし"'); assert.ok(!csv.slice(1).includes('\n') || csv.slice(1).split('\n').every((l, i, a) => i === a.length - 1 || l.endsWith('\r')));
});
t('先頭が = + - @ タブ CR の値には ' + "'" + ' を付けて数式化を防ぐ', () => {
  const rows = ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '\rx'].map(v => ({ order_number: v, order_date: '', ship_date: '', follow_sent_at: '', has_review: false, rating: '', thanks_sent_at: '', tier_no: '' }));
  const lines = ssBuildCsv(rows).slice(1).split('\r\n').slice(1);
  assert.ok(lines[0].startsWith('"\'=1+1"') && lines[1].startsWith('"\'+SUM(A1)"') && lines[2].startsWith('"\'-2+3"') && lines[3].startsWith('"\'@cmd"') && lines[4].startsWith('"\'\tx"'));
  assert.ok(ssBuildCsv(rows).includes('"\'\rx"'));
  assert.ok(!/(^|,)"[=+\-@]/.test(lines.join('\n')), '先頭が式の値が残っていない');
});
t('レビューなしの★は空、行なしならヘッダのみ', () => {
  const csv = ssBuildCsv([{ order_number: 'A', order_date: '2026-01-01', ship_date: '', follow_sent_at: '', has_review: false, rating: 3, thanks_sent_at: '', tier_no: '' }]);
  assert.equal(csv.slice(1).split('\r\n')[1], '"A","2026-01-01","","","なし","","","","なし"'); assert.equal(ssBuildCsv([]).slice(1).split('\r\n').length, 1); assert.equal(ssBuildCsv(undefined).slice(1).split('\r\n').length, 1);
});

// =====================================================================
console.log('1-3 レビュー施策の効果 review_program');
const RP_ORDERS = [{ order_number: 'A1', order_date: '2026-01-20', status: 'shipped' }];
const rpSends = [['follow', '2026-01-14 10:00:00', 'sent'], ['follow', '2026-01-20 10:00:00', 'sent'], ['follow', '2026-02-03 09:00:00', 'sent'], ['follow', '2026-02-28 23:59:59', 'sent'], ['follow', '2026-03-11 10:00:00', 'sent'],
  ['follow', '2026-02-10 10:00:00', 'error: x'], ['follow2', '2026-02-10 10:00:00', 'sent'], ['review_thanks', '2026-02-05 10:00:00', 'sent'], ['review_thanks', '2026-02-06 10:00:00', 'error: y'], ['follow_test_ab', '2026-02-06 10:00:00', 'sent']]
  .map(([type, sent_at, result], i) => ({ order_number: 'S' + i, type, sent_at, result }));
const rpReviews = [['2026-01-31 23:59:59', 3, ''], ['2026-02-01 00:00:00', 5, ''], ['2026-02-10 12:00:00', 4, ''], ['2026-02-11 12:00:00', 5, ''], ['2026-02-12 12:00:00', 1, '2026-02-20 00:00:00'], ['2026-02-13 12:00:00', 0, ''],
  ['2026-03-05 12:00:00', 2, ''], ['2026-03-12 12:00:00', 5, ''], ['2026-01-10 12:00:00', 5, '']].map(([posted_at, rating, deleted_at], i) => ({ order_number: 'R' + i, rating, posted_at, deleted_at }));
const rp = ctx.computeAnalytics_(RP_ORDERS, rpReviews, rpSends, [], { from: '2026-01-15', to: '2026-03-10' });
t('期間内の月ごと（月またぎ）。follow_sent / thanks_sent は type 厳密・sent のみ・期間内の日のみ', () => {
  const m = rp.review_program.monthly; assert.deepEqual(plain(m.map(x => x.ym)), ['2026-01', '2026-02', '2026-03']);
  assert.deepEqual(m.map(x => x.follow_sent), [1, 2, 0]); assert.deepEqual(m.map(x => x.thanks_sent), [0, 1, 0]);
});
t('reviews は posted_at の月（削除済み・期間外は除外）、stars は★1〜5のみ、avg_rating は小数2桁', () => {
  const m = rp.review_program.monthly;
  assert.deepEqual(m.map(x => x.reviews), [1, 4, 1]);   // 1月: 01-31 / 2月: 02-01,10,11,13(★0)。02-12 は削除済みで除外 / 3月: 03-05（03-12は期間外）
  assert.deepEqual(plain(m[0].stars), [0, 0, 1, 0, 0]); assert.deepEqual(plain(m[1].stars), [0, 0, 0, 1, 2]); assert.deepEqual(plain(m[2].stars), [0, 1, 0, 0, 0]);
  assert.equal(m[0].avg_rating, 3); assert.equal(m[1].avg_rating, 4.67); assert.equal(m[2].avg_rating, 2);
});
t('post_rate = reviews ÷ follow_sent（%・小数1桁）。follow_sent が 0 なら null', () => {
  const m = rp.review_program.monthly; assert.equal(m[0].post_rate, 100); assert.equal(m[1].post_rate, 200); assert.equal(m[2].post_rate, null);
});
t('total は月の合計から同じ規則で計算', () => {
  const T = rp.review_program.total; assert.equal(T.follow_sent, 3); assert.equal(T.reviews, 6); assert.equal(T.thanks_sent, 1); assert.deepEqual(plain(T.stars), [0, 1, 1, 1, 2]);
  assert.equal(T.avg_rating, 3.8); assert.equal(T.post_rate, 200); assert.equal(T.ym, 'total');
});
t('レビューも送信も無い期間は 0 と null（月の行は期間内の全月）', () => {
  const e = ctx.computeAnalytics_([], [], [], [], { from: '2026-05-01', to: '2026-06-30' }).review_program;
  assert.deepEqual(e.monthly.map(x => x.ym), ['2026-05', '2026-06']); assert.ok(e.monthly.every(x => x.post_rate === null && x.avg_rating === null && x.reviews === 0 && x.follow_sent === 0));
  assert.equal(e.total.post_rate, null);
});
t('既存のキーは変わらない（summary / monthly などの値・キー集合）。deleted_at が無い reviews でも動く', () => {
  const keys = Object.keys(rp).filter(k => k !== 'review_program' && k !== 'line');   // line は PHASE 4 で追加（既存キーの値は変えない）
  assert.deepEqual(keys, ['period', 'summary', 'hourly_orders', 'hourly_sales', 'weekday_orders', 'daily', 'monthly', 'star_dist', 'review_lead', 'hourly_reviews', 'review_time_rate', 'top_items', 'top_prefectures', 'warnings']);
  assert.deepEqual(Object.keys(rp.summary), ['orders', 'cancelled_excluded', 'sales', 'goods_sales', 'coupon_shop_total', 'goods_sales_net', 'avg_order', 'units', 'new', 'repeat', 'unknown', 'repeat_rate', 'shipped', 'follow_sent', 'follow_rate', 'reviewed_orders', 'review_rate', 'reviews_total', 'avg_rating', 'coupons_issued', 'coupons_used', 'coupon_use_rate']);
  const noDel = ctx.computeAnalytics_(RP_ORDERS, rpReviews.map(r => ({ order_number: r.order_number, rating: r.rating, posted_at: r.posted_at })), rpSends, [], { from: '2026-01-15', to: '2026-03-10' });
  assert.equal(JSON.stringify(Object.assign({}, noDel, { review_program: 0 })), JSON.stringify(Object.assign({}, rp, { review_program: 0 })), '既存の集計は deleted_at の有無に影響されない');
});
t('getAnalytics_ の5分キャッシュに一緒に載る（別キャッシュは作らない）。reviews の deleted_at が反映される', () => {
  const s = mkShop({ orders: [{ n: 'A1', od: ago(3) }], sends: [['A1', 'bk-A1', 'follow', agoAt(1), '', 'sent']], reviews: [['A1', 5, agoAt(1)], ['A1', 1, agoAt(1), agoAt(0)]] });
  clear(); const r1 = ctx.getAnalytics_(s.tid, { from: ago(30), to: todayJst() });
  assert.equal(r1.ok, true); assert.equal(r1.review_program.total.reviews, 1); assert.equal(r1.review_program.total.follow_sent, 1);
  const keys = Object.keys(cacheStore).filter(k => k.startsWith('analytics__' + s.tid)); assert.equal(keys.length, 1);
  assert.ok(JSON.parse(cacheStore[keys[0]]).review_program, 'キャッシュの中身に review_program が入る');
  assert.ok(!Object.keys(cacheStore).some(k => /review_program/.test(k)));
  const r2 = ctx.getAnalytics_(s.tid, { from: ago(30), to: todayJst() }); assert.deepEqual(plain(r2.review_program), plain(r1.review_program));
});

// =====================================================================
console.log('1-4 送信除外');
t('getFollowExclusionRules_: 既定（未設定・空）は何も除外しない。不正な値は無視（除外しない）', () => {
  const s = mkShop(); assert.deepEqual(plain(ctx.getFollowExclusionRules_(s.tid)), { item_codes: [], min_amount: 0, repeat_days: 0 }); assert.equal(ctx.followExclusionActive_(ctx.getFollowExclusionRules_(s.tid)), false);
  s.setting('exclude_item_codes', ''); s.setting('follow_min_amount', ''); s.setting('follow_repeat_suppress_days', ''); assert.equal(ctx.followExclusionActive_(ctx.getFollowExclusionRules_(s.tid)), false);
  s.setting('exclude_item_codes', 'bad code!'); s.setting('follow_min_amount', 'abc'); s.setting('follow_repeat_suppress_days', '-3');
  assert.deepEqual(plain(ctx.getFollowExclusionRules_(s.tid)), { item_codes: [], min_amount: 0, repeat_days: 0 });
  s.setting('follow_min_amount', '10000000'); s.setting('follow_repeat_suppress_days', '366'); assert.equal(ctx.getFollowExclusionRules_(s.tid).min_amount, 0); assert.equal(ctx.getFollowExclusionRules_(s.tid).repeat_days, 0);
  s.setting('exclude_item_codes', Array.from({ length: 201 }, (_, i) => 'c' + i).join(',')); assert.deepEqual(plain(ctx.getFollowExclusionRules_(s.tid).item_codes), []);
  s.setting('exclude_item_codes', ' X-1 , z_9,,X-1 '); s.setting('follow_min_amount', '2000'); s.setting('follow_repeat_suppress_days', '30');
  assert.deepEqual(plain(ctx.getFollowExclusionRules_(s.tid)), { item_codes: ['x-1', 'z_9'], min_amount: 2000, repeat_days: 30 });
});
const R = { item_codes: ['x-1'], min_amount: 2000, repeat_days: 30 };
const NOW = Date.parse('2026-11-20T12:00:00+09:00');
t('followExclusionReason_: 商品（完全一致・大文字小文字無視）／金額（未満）／amount 不明は除外しない', () => {
  const f = (o, rules, c) => ctx.followExclusionReason_(Object.assign({ order_number: 'N', item_code: 'a', amount: 5000, buyer_key: 'b' }, o), rules || R, c || { nowMs: NOW, recent: {} });
  assert.equal(f({ item_code: 'X-1' }), 'excluded_item'); assert.equal(f({ item_code: ' x-1 ' }), 'excluded_item'); assert.equal(f({ item_code: 'x-10' }), '', '部分一致では除外しない'); assert.equal(f({ item_code: '' }), '');
  assert.equal(f({ amount: 1999 }), 'below_min_amount'); assert.equal(f({ amount: 2000 }), ''); assert.equal(f({ amount: '1500' }), 'below_min_amount');
  assert.equal(f({ amount: '' }), ''); assert.equal(f({ amount: null }), ''); assert.equal(f({ amount: 'n/a' }), '');
  assert.equal(f({}, { item_codes: [], min_amount: 0, repeat_days: 0 }), ''); assert.equal(f({ item_code: 'x-1', amount: 0 }, { item_codes: [], min_amount: 0, repeat_days: 0 }), '');
});
t('followExclusionReason_: 再送抑止（別の注文・日数以内・1通目のみ・buyer_key 空は抑止しない）', () => {
  const c = { nowMs: NOW, recent: { b: [{ order_number: 'OLD', ms: NOW - 10 * 86400000 }], c: [{ order_number: 'OLD', ms: NOW - 31 * 86400000 }], d: [{ order_number: 'N', ms: NOW - 1 * 86400000 }] } };
  const f = (bk, ctx2) => ctx.followExclusionReason_({ order_number: 'N', item_code: 'a', amount: 5000, buyer_key: bk }, R, ctx2 || c);
  assert.equal(f('b'), 'repeat_suppressed'); assert.equal(f('c'), '', '30日を超えたら送られる'); assert.equal(f('d'), '', '同じ注文自身の送信は数えない'); assert.equal(f('e'), ''); assert.equal(f(''), '');
  assert.equal(f('b', Object.assign({}, c, { step: 2 })), '', '2通目・3通目には効かない');
});

// 従来ロジックの参照実装（テスト内。変更前の sendPendingMails と同じ判定）
function legacyExpected(shop, nowMs) {
  const set = {}; shop.sheets.settings.rows.slice(1).forEach(r => { set[r[0]] = r[1]; });
  const goLive = set.go_live_date, days = Number(set.follow_days_after_ship), max = set.max_sends_per_run ? Number(set.max_sends_per_run) : 50;
  const excluded = new Set(String(set.exclude_orders || '').split(',').map(x => x.trim()).filter(Boolean));
  const sent = new Set(shop.sheets.sends.rows.slice(1).filter(r => r[3] === 'follow' && !String(r[6]).startsWith('error')).map(r => r[1]));
  const out = [];
  shop.sheets.orders.rows.slice(1).forEach(r => {
    const [on, , , mail, , , , , , , ship, status] = r;
    if (!on || sent.has(on) || excluded.has(on) || status === 'cancelled' || !ship) return;
    if (String(ship).slice(0, 10) < goLive) return;
    if (Math.floor((nowMs - new Date(ship).getTime()) / 86400000) < days) return;
    if (out.length >= max) return;
    out.push(mail);
  });
  return out;
}
const legacyOrders = () => [
  { n: 'E1' }, { n: 'E2', ship: ago(2) }, { n: 'E3', status: 'cancelled' }, { n: 'E4', ship: '' }, { n: 'E5', ship: '2025-12-31' }, { n: 'E6' }, { n: 'E7' }, { n: 'E8', item: 'X-1' }, { n: 'E9', amount: 100 },
  { n: 'E10', bk: 'same' }, { n: 'E11', bk: 'same' }, { n: 'E12', item: 'x-1', amount: 1, bk: '' }, { n: 'E13', amount: '' },
];
const legacySends = () => [['E6', 'bk-E6', 'follow', agoAt(3), '', 'sent'], ['E7', 'bk-E7', 'follow', agoAt(3), '', 'error: bridge'], ['E10', 'same', 'follow', agoAt(2), '', 'sent'], ['E1', 'bk-E1', 'follow_test_x', agoAt(1), '', 'sent']];
console.log('既定（新しい設定キー未設定・空・不正）では sendPendingMails の対象が従来と完全に同じ');
const variants = {
  '新キー無し': {},
  '新キーがすべて空': { exclude_item_codes: '', follow_min_amount: '', follow_repeat_suppress_days: '', follow_step2_enabled: '', follow_step2_days: '', follow_step2_subject: '', follow_step2_body: '', follow_step3_enabled: '', follow_step3_days: '', follow_step3_subject: '', follow_step3_body: '', follow_steps_since: '' },
  '不正な値（無視される）': { exclude_item_codes: 'bad code!', follow_min_amount: 'abc', follow_repeat_suppress_days: '-3' },
  '2通目だけ有効だが since 未設定（fail-closed）': { follow_step2_enabled: 'true', follow_step2_days: '10', follow_step2_subject: 's', follow_step2_body: 'b', follow_step3_enabled: 'true', follow_step3_days: '20', follow_step3_subject: 's', follow_step3_body: 'b' },
  '上限あり（max_sends_per_run=4）': { max_sends_per_run: '4' },
};
Object.keys(variants).forEach(name => t(name + ': 実送信の宛先（順序つき）と sends の記録が従来実装と一致', () => {
  const s = mkShop({ settings: variants[name], orders: legacyOrders(), sends: legacySends() });
  const want = legacyExpected(s, Date.now()); assert.ok(want.length >= 4, '参照実装が空でない');
  sentMails.length = 0; const before = s.sendRows().length; ctx.sendPendingMails(s.tid);
  assert.deepEqual(toList(), want); assert.equal(s.sendRows().length - before, want.length);
  assert.ok(s.sendRows().slice(before).every(r => r[3] === 'follow' && r[6] === 'sent'), '新しい type（follow2/follow3）は一切発生しない');
  sentMails.length = 0; ctx.sendPendingMails(s.tid);   // 2回目は送信済みの分は送らない（max がある場合は残りだけ）
  assert.ok(!s.sendRows().some(r => r[3] === 'follow2' || r[3] === 'follow3'));
}));
t('既定のときは除外のログ行（送信除外 {...}）も出さない', () => {
  const s = mkShop({ orders: legacyOrders(), sends: legacySends() }); logs.length = 0; ctx.sendPendingMails(s.tid);
  assert.ok(!logs.some(l => l.includes('送信除外') || l.includes('follow_steps')));
});
console.log('送信除外を設定したとき');
t('商品・金額・再送抑止で送らない。スキップ件数は理由別に1行ログ。除外されない注文は従来どおり', () => {
  const orders = [{ n: 'O1', item: 'A-1', amount: 3000, bk: 'b1' }, { n: 'O2', item: 'x-1', amount: 5000, bk: 'b2' }, { n: 'O3', item: 'B', amount: 1000, bk: 'b3' }, { n: 'O4', item: 'B', amount: 2500, bk: 'b4' }, { n: 'O5', item: 'B', amount: 2500, bk: 'b4' },
    { n: 'O6', item: 'B', amount: 2500, bk: 'b6' }, { n: 'O7', item: 'B', amount: '', bk: 'b7' }, { n: 'O8', item: 'B', amount: 2500, bk: '' }, { n: 'O9', item: 'B', amount: 2500, bk: 'b9' }, { n: 'O10', item: 'B', amount: 2500, bk: 'b9' }];
  const s = mkShop({ settings: { exclude_item_codes: 'X-1,Z-9', follow_min_amount: '2000', follow_repeat_suppress_days: '30' }, orders,
    sends: [['OLD1', 'b4', 'follow', agoAt(10), '', 'sent'], ['OLD2', 'b6', 'follow', agoAt(40), '', 'sent'], ['OLD3', 'b7', 'follow2', agoAt(5), '', 'error: x']] });
  sentMails.length = 0; logs.length = 0; ctx.sendPendingMails(s.tid);
  assert.deepEqual(toList(), ['O1', 'O6', 'O7', 'O8', 'O9'].map(n => n + '@pc.fw.rakuten.ne.jp'));
  const line = logs.filter(l => l.includes('送信除外')); assert.equal(line.length, 1); assert.deepEqual(JSON.parse(line[0].slice(line[0].indexOf('{'))), { excluded_item: 1, below_min_amount: 1, repeat_suppressed: 3 });
  sentMails.length = 0; ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 0, '2回目は新しく送るものが無い');
});
t('除外された注文は上限（max_sends_per_run）を消費しない', () => {
  const orders = [{ n: 'X1', item: 'X-1' }, { n: 'X2', item: 'X-1' }, { n: 'Y1' }, { n: 'Y2' }];
  const s = mkShop({ settings: { exclude_item_codes: 'X-1', max_sends_per_run: '2' }, orders }); sentMails.length = 0; ctx.sendPendingMails(s.tid); assert.deepEqual(toList(), ['Y1@pc.fw.rakuten.ne.jp', 'Y2@pc.fw.rakuten.ne.jp']);
});
t('dry_run では送らず、再送抑止の記録も増えない', () => {
  const s = mkShop({ settings: { follow_repeat_suppress_days: '30', dry_run: 'true' }, orders: [{ n: 'D1', bk: 'z' }, { n: 'D2', bk: 'z' }] }); sentMails.length = 0; logs.length = 0; ctx.sendPendingMails(s.tid);
  assert.equal(sentMails.length, 0); assert.equal(logs.filter(l => l.includes('[DRY_RUN] would send follow mail')).length, 2);
});
console.log('送信除外の保存（検証・履歴）');
t('保存できる: 正規化（前後空白除去・重複除外・改行/全角カンマ区切り）、0・空は空で保存、履歴に残る、getStoreSettings_ に返る', () => {
  const s = mkShop(); const hBefore = (s.sheets.settings_history ? s.sheets.settings_history.rows.length : 0);
  const r = ctx.saveStoreSettings_(s.tid, { exclusion: { item_codes: ' X-1, y_2 ,x-1\nZ9、w-3', min_amount: '1500', repeat_suppress_days: 30 } }, 'store:' + s.tid);
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(r.history_id);
  assert.equal(s.settingVal('exclude_item_codes'), 'X-1,y_2,Z9,w-3'); assert.equal(s.settingVal('follow_min_amount'), '1500'); assert.equal(s.settingVal('follow_repeat_suppress_days'), '30');
  const h = s.sheets.settings_history.rows; assert.equal(h.length, hBefore + 1 + (hBefore ? 0 : 1)); const last = h[h.length - 1]; assert.equal(last[2], 'store:' + s.tid);
  assert.equal(JSON.parse(last[5]).exclude_item_codes, 'X-1,y_2,Z9,w-3'); assert.equal(JSON.parse(last[4]).exclude_item_codes, '');
  assert.deepEqual(plain(ctx.getStoreSettings_(s.tid).exclusion), { item_codes: 'X-1,y_2,Z9,w-3', min_amount: 1500, repeat_suppress_days: 30 });
  assert.equal(ctx.saveStoreSettings_(s.tid, { exclusion: { item_codes: '', min_amount: 0, repeat_suppress_days: '' } }).ok, true);
  assert.equal(s.settingVal('exclude_item_codes'), ''); assert.equal(s.settingVal('follow_min_amount'), ''); assert.equal(s.settingVal('follow_repeat_suppress_days'), '');
  assert.equal(ctx.saveStoreSettings_(s.tid, { exclusion: { min_amount: 800 } }).ok, true); assert.equal(s.settingVal('follow_min_amount'), '800');   // 省略した項目は変えない
});
t('不正は拒否され何も書かれない: bad_item_codes / bad_min_amount / bad_repeat_days', () => {
  const s = mkShop(); ctx.saveStoreSettings_(s.tid, { exclusion: { item_codes: 'A1', min_amount: 10, repeat_suppress_days: 5 } }); const snap = JSON.stringify(s.sheets.settings.rows), hl = s.sheets.settings_history.rows.length;
  const bad = [[{ item_codes: 'ok, bad code' }, 'bad_item_codes'], [{ item_codes: 'a@b' }, 'bad_item_codes'], [{ item_codes: 'あいう' }, 'bad_item_codes'], [{ item_codes: 'a'.repeat(65) }, 'bad_item_codes'],
    [{ item_codes: Array.from({ length: 201 }, (_, i) => 'c' + i).join(',') }, 'bad_item_codes'], [{ min_amount: -1 }, 'bad_min_amount'], [{ min_amount: 10000000 }, 'bad_min_amount'], [{ min_amount: 'abc' }, 'bad_min_amount'], [{ min_amount: 2.5 }, 'bad_min_amount'],
    [{ repeat_suppress_days: 366 }, 'bad_repeat_days'], [{ repeat_suppress_days: -1 }, 'bad_repeat_days'], [{ repeat_suppress_days: '1.5' }, 'bad_repeat_days']];
  bad.forEach(([ex, err]) => assert.equal(ctx.saveStoreSettings_(s.tid, { exclusion: ex }).error, err, JSON.stringify(ex)));
  assert.equal(JSON.stringify(s.sheets.settings.rows), snap); assert.equal(s.sheets.settings_history.rows.length, hl);
  assert.equal(ctx.saveStoreSettings_(s.tid, { exclusion: { item_codes: Array.from({ length: 200 }, (_, i) => 'c' + i).join(','), min_amount: 9999999, repeat_suppress_days: 365 } }).ok, true, '上限ちょうどは保存できる');
});
t('新しい設定キーは TENANT_SETTING_DEFS_ に既定値（空）・editable FALSE で定義されている（店舗が update_setting で直接書けない）', () => {
  ['exclude_item_codes', 'follow_min_amount', 'follow_repeat_suppress_days', 'follow_step2_enabled', 'follow_step2_days', 'follow_step2_subject', 'follow_step2_body', 'follow_step3_enabled', 'follow_step3_days', 'follow_step3_subject', 'follow_step3_body', 'follow_steps_since']
    .forEach(k => { const d = G('TENANT_SETTING_DEFS_').find(x => x.key === k); assert.ok(d, k); assert.equal(d.value, '', k); assert.equal(d.editable, 'FALSE', k); assert.ok(G('REVIEW_TIER_SETTING_KEYS_').includes(k), '履歴の対象: ' + k); });
  const s = mkShop({ settings: { exclude_item_codes: '' } }); s.sheets.settings.rows.find(r => r[0] === 'exclude_item_codes')[3] = 'FALSE'; clear();
  assert.equal(ctx.setTenantSettingValue_(s.tid, 'exclude_item_codes', 'A').error, 'not_editable');
});

// =====================================================================
console.log('1-6 フォローメール 2通目・3通目');
const stepSettings = (extra) => Object.assign({ follow_step2_enabled: 'true', follow_step2_days: '10', follow_step2_subject: '2通目 {{shop_name}}', follow_step2_body: '2通目本文 {{order_history_url}}',
  follow_step3_enabled: 'true', follow_step3_days: '20', follow_step3_subject: '3通目', follow_step3_body: '3通目本文', follow_steps_since: ago(30) }, extra || {});
const stepOrders = () => [
  { n: 'P1', ship: ago(12) }, { n: 'P2', ship: ago(12) }, { n: 'P3', ship: ago(40) }, { n: 'P4', ship: ago(12) }, { n: 'P5', ship: ago(12) }, { n: 'P6', ship: ago(12), rl: 'true' }, { n: 'P7', ship: ago(7) },
  { n: 'P8', ship: ago(22) }, { n: 'P9', ship: ago(22) }, { n: 'P10', ship: ago(22) }, { n: 'P11', ship: ago(12), status: 'cancelled' }, { n: 'P12', ship: ago(12) }, { n: 'P13', ship: ago(12), item: 'X-1' }, { n: 'P14', ship: ago(12), bk: 'rep' },
];
const F = (n, bk) => [n, bk === undefined ? 'bk-' + n : bk, 'follow', agoAt(8), 'follow_v1', 'sent'];
const stepSends = () => [F('P1'), F('P3'), F('P4'), F('P5'), F('P6'), F('P7'), F('P8'), [ 'P8', 'bk-P8', 'follow2', agoAt(5), 'follow_step2', 'sent'], F('P9'), ['P9', 'bk-P9', 'follow2', agoAt(5), 'follow_step2', 'sent'], ['P9', 'bk-P9', 'follow3', agoAt(1), 'follow_step3', 'sent'],
  F('P10'), ['P10', 'bk-P10', 'follow2', agoAt(5), 'follow_step2', 'error: bridge'], F('P11'), F('P12'), F('P13'), F('P14', 'rep'), ['OTHER', 'rep', 'follow', agoAt(2), 'follow_v1', 'sent']];
const stepShop = (extra, oSettings) => mkShop({ settings: stepSettings(Object.assign({ exclude_orders: 'P12', exclude_item_codes: 'X-1', follow_repeat_suppress_days: '30' }, extra || {})), orders: oSettings || stepOrders(), sends: stepSends(),
  reviews: [['P4', 5, ago(3)], ['P5', 5, ago(3), agoAt(2)]] });
const tg = p => plain(p.targets.map(x => [x.order_number, x.step, x.type]));
t('対象: 前の通が送信済み・発送日≧since・N日経過・自分が未送信・レビュー無し・除外なし。error は再試行対象', () => {
  const s = stepShop(); const p = ctx.collectPendingFollowSteps_(s.tid);
  assert.deepEqual(tg(p), [['P1', 2, 'follow2'], ['P5', 2, 'follow2'], ['P8', 3, 'follow3'], ['P10', 2, 'follow2'], ['P14', 2, 'follow2']]);
  assert.deepEqual(plain(p.skipped.reviewed.sort()), ['P4', 'P6']); assert.deepEqual(plain(p.skipped.excluded), ['P12']); assert.deepEqual(plain(p.skipped.excluded_item), ['P13']);
  assert.equal(p.disabled, '');
});
t('collectPendingFollowSteps_ は送信しない（シートも変わらない）', () => {
  const s = stepShop(); const snap = JSON.stringify(s.sheets.sends.rows); sentMails.length = 0; ctx.collectPendingFollowSteps_(s.tid); assert.equal(sentMails.length, 0); assert.equal(JSON.stringify(s.sheets.sends.rows), snap);
});
t('削除済みレビューだけの注文には送る（P5）。商品除外・再送抑止: 2通目以降には商品・金額の除外だけ効き、再送抑止は効かない（P14）', () => {
  const s = stepShop(); const p = ctx.collectPendingFollowSteps_(s.tid); const ids = p.targets.map(x => x.order_number);
  assert.ok(ids.includes('P5') && ids.includes('P14') && !ids.includes('P13'));
});
t('送信: type follow2 / follow3、template_id follow_step2 / follow_step3、件名・本文に変数が展開される', () => {
  const s = stepShop(); sentMails.length = 0; const before = s.sendRows().length; ctx.sendPendingFollowSteps_(s.tid, { remaining: 50 });
  assert.equal(sentMails.length, 5); const rec = s.sendRows().slice(before);
  assert.deepEqual(plain(rec.map(r => [r[1], r[3], r[5], r[6]])), [['P1', 'follow2', 'follow_step2', 'sent'], ['P5', 'follow2', 'follow_step2', 'sent'], ['P8', 'follow3', 'follow_step3', 'sent'], ['P10', 'follow2', 'follow_step2', 'sent'], ['P14', 'follow2', 'follow_step2', 'sent']]);
  assert.equal(sentMails[0].subject, '2通目 S-' + s.tid); assert.ok(sentMails[0].body.includes(U + '2026&order_month=03'), sentMails[0].body); assert.equal(sentMails[2].subject, '3通目');
  sentMails.length = 0; ctx.sendPendingFollowSteps_(s.tid, { remaining: 50 }); assert.equal(sentMails.length, 0, '2回目（直後）: 2通目を送ったばかりの P10 へ3通目は続けて送らない（24時間あける）');
  const later = new Date(Date.now() + 25 * 3600e3);
  sentMails.length = 0; ctx.sendPendingFollowSteps_(s.tid, { remaining: 50 }, later);
  assert.deepEqual(sentMails.map(m => [m.to, m.subject]), [['P10@pc.fw.rakuten.ne.jp', '3通目']], '25時間後: 再試行で2通目が送れた P10 は（22日経過・2通目送信済みなので）3通目の対象になるだけ。他は送らない');
  sentMails.length = 0; ctx.sendPendingFollowSteps_(s.tid, { remaining: 50 }, later); assert.equal(sentMails.length, 0, '3回目は送らない');
  });
t('2通目が送信済みになった注文だけが3通目の対象になる（同じ実行で連続せず、24時間あける）', () => {
  const s = mkShop({ settings: stepSettings(), orders: [{ n: 'Q1', ship: ago(22) }], sends: [F('Q1')] });
  assert.deepEqual(tg(ctx.collectPendingFollowSteps_(s.tid)), [['Q1', 2, 'follow2']]); ctx.sendPendingFollowSteps_(s.tid, { remaining: 5 });
  const soon = ctx.collectPendingFollowSteps_(s.tid); assert.deepEqual(tg(soon), [], '2通目の直後は3通目の対象にしない'); assert.deepEqual(plain(soon.skipped.too_soon_after_prev), ['Q1']);
  const later = new Date(Date.now() + 25 * 3600e3);
  assert.deepEqual(tg(ctx.collectPendingFollowSteps_(s.tid, later)), [['Q1', 3, 'follow3']]); ctx.sendPendingFollowSteps_(s.tid, { remaining: 5 }, later);
  assert.deepEqual(tg(ctx.collectPendingFollowSteps_(s.tid, later)), []); assert.deepEqual(plain(s.sendRows().map(r => r[3])), ['follow', 'follow2', 'follow3']);
});
t('sendPendingMails の後段で動く。1通目の type・集計・template_id は変わらない', () => {
  const s = mkShop({ settings: stepSettings(), orders: [{ n: 'Q1', ship: ago(22) }, { n: 'Q2', ship: ago(12) }, { n: 'Q3', ship: ago(6) }], sends: [F('Q1'), F('Q2')] });
  sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.deepEqual(plain(s.sendRows().slice(2).map(r => [r[1], r[3], r[5]])), [['Q3', 'follow', 'follow_v1'], ['Q1', 'follow2', 'follow_step2'], ['Q2', 'follow2', 'follow_step2']]);
  assert.equal(sentMails.length, 3);
});
t('既定（未設定）では follow2 / follow3 が一切発生しない。since 未設定でも送らない', () => {
  const o = stepOrders(), sd = stepSends();
  const cnt = sh => sh.sendRows().filter(r => r[3] === 'follow2' || r[3] === 'follow3').length;
  const off = mkShop({ settings: {}, orders: o, sends: sd }); const n0 = cnt(off); sentMails.length = 0; ctx.sendPendingMails(off.tid); assert.equal(cnt(off), n0);
  const noSince = mkShop({ settings: stepSettings({ follow_steps_since: '' }), orders: o, sends: sd }); const n1 = cnt(noSince); sentMails.length = 0; ctx.sendPendingMails(noSince.tid);
  assert.equal(cnt(noSince), n1); assert.equal(ctx.collectPendingFollowSteps_(noSince.tid).disabled, 'steps_since_unset');
  const bad = mkShop({ settings: stepSettings({ follow_steps_since: '2026-13-45' }), orders: o, sends: sd }); assert.equal(ctx.collectPendingFollowSteps_(bad.tid).targets.length, 0);
  assert.equal(ctx.collectPendingFollowSteps_(off.tid).disabled, 'not_enabled');
});
t('since より前の発送は送らない（境界: since 当日の発送は対象）', () => {
  const s = mkShop({ settings: stepSettings({ follow_steps_since: ago(15) }), orders: [{ n: 'B1', ship: ago(16) }, { n: 'B2', ship: ago(15) }, { n: 'B3', ship: ago(14) }], sends: [F('B1'), F('B2'), F('B3')] });
  assert.deepEqual(plain(ctx.collectPendingFollowSteps_(s.tid).targets.map(x => x.order_number)), ['B2', 'B3']);
});
t('日数の整合が崩れた設定は送らない（2通目が1通目以下・3通目が2通目以下・2通目が無効なら3通目も送らない・文面が空）', () => {
  const o = [{ n: 'C1', ship: ago(30) }], sd = [F('C1'), ['C1', 'bk-C1', 'follow2', agoAt(5), '', 'sent']];
  const run = ex => ctx.collectPendingFollowSteps_(mkShop({ settings: stepSettings(ex), orders: o, sends: sd }).tid).targets.map(x => x.type);
  assert.deepEqual(plain(run({})), ['follow3']);
  assert.deepEqual(plain(run({ follow_step3_days: '10' })), [], '3通目が2通目以下');
  assert.deepEqual(plain(run({ follow_step2_enabled: 'false' })), [], '2通目が無効なら3通目も送らない');
  assert.deepEqual(plain(run({ follow_step3_body: '  ' })), [], '文面が空');
  assert.deepEqual(plain(run({ follow_step3_days: '91' })), []); assert.deepEqual(plain(run({ follow_step3_days: 'x' })), []);
  const s2 = mkShop({ settings: stepSettings({ follow_step2_days: '5', follow_step3_enabled: '' }), orders: [{ n: 'C2', ship: ago(30) }], sends: [F('C2')] }); assert.equal(ctx.collectPendingFollowSteps_(s2.tid).targets.length, 0, '2通目の日数が1通目（5日）以下');
});
t('上限（max_sends_per_run）は1〜3通目の合計で共有される', () => {
  const orders = [{ n: 'U1', ship: ago(6) }, { n: 'U2', ship: ago(6) }, { n: 'V1', ship: ago(12) }, { n: 'V2', ship: ago(12) }, { n: 'V3', ship: ago(12) }, { n: 'W1', ship: ago(22) }];
  const s = mkShop({ settings: stepSettings({ max_sends_per_run: '3' }), orders, sends: [F('V1'), F('V2'), F('V3'), F('W1'), ['W1', 'bk-W1', 'follow2', agoAt(5), '', 'sent']] });
  sentMails.length = 0; logs.length = 0; ctx.sendPendingMails(s.tid);
  assert.equal(sentMails.length, 3); assert.deepEqual(plain(s.sendRows().slice(5).map(r => [r[1], r[3]])), [['U1', 'follow'], ['U2', 'follow'], ['V1', 'follow2']]); assert.ok(logs.some(l => l.includes('follow_steps: 上限に達した')));
  sentMails.length = 0; ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 3, '次回: 残りの3通（V2, V3, W1の3通目）'); assert.deepEqual(plain(s.sendRows().slice(8).map(r => [r[1], r[3]])), [['V2', 'follow2'], ['V3', 'follow2'], ['W1', 'follow3']]);
  const s0 = mkShop({ settings: stepSettings({ max_sends_per_run: '2' }), orders: [{ n: 'U1', ship: ago(6) }, { n: 'U2', ship: ago(6) }, { n: 'V1', ship: ago(12) }], sends: [F('V1')] });
  sentMails.length = 0; ctx.sendPendingMails(s0.tid); assert.deepEqual(sentMails.map(m => m.to), ['U1@pc.fw.rakuten.ne.jp', 'U2@pc.fw.rakuten.ne.jp'], '1通目で上限に達したら2通目は次回');
});
t('dry_run はログのみ（sends に記録しない・上限も消費しない）', () => {
  const s = stepShop({ dry_run: 'true' }); sentMails.length = 0; logs.length = 0; const before = s.sendRows().length; ctx.sendPendingFollowSteps_(s.tid, { remaining: 50 });
  assert.equal(sentMails.length, 0); assert.equal(s.sendRows().length, before); assert.equal(logs.filter(l => l.includes('[DRY_RUN] would send follow2')).length, 4); assert.equal(logs.filter(l => l.includes('[DRY_RUN] would send follow3')).length, 1);
});
t('送信失敗は error として記録し、次回に再試行される。失敗しても例外は外に出ない（sendPendingMails は完走）', () => {
  const s = mkShop({ settings: stepSettings(), orders: [{ n: 'T1', ship: ago(12) }], sends: [F('T1')] });
  vm.runInContext(`__origSend = sendViaBridge_; sendViaBridge_ = () => { throw new Error('bridge down'); };`, Object.assign(ctx, { __origSend: null }));
  try { ctx.sendPendingMails(s.tid); } finally { vm.runInContext('sendViaBridge_ = __origSend;', ctx); }
  assert.ok(s.sendRows().some(r => r[3] === 'follow2' && String(r[6]).startsWith('error')));
  sentMails.length = 0; ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 1); assert.ok(s.sendRows().some(r => r[3] === 'follow2' && r[6] === 'sent'));
});
t('go_live_date 未設定の店舗は2通目以降も送らない', () => {
  const s = mkShop({ settings: stepSettings({ go_live_date: '' }), orders: [{ n: 'G1', ship: ago(12) }], sends: [F('G1')] }); assert.equal(ctx.collectPendingFollowSteps_(s.tid).disabled, 'go_live_date_unset');
});

console.log('2通目・3通目の保存・プレビュー・テスト送信');
const stepsIn = (o) => Object.assign({ 2: { enabled: true, days: 10, subject: '2通目件名', body: '2通目本文' }, 3: { enabled: false, days: '', subject: '', body: '' } }, o || {});
const followIn = (steps, d) => ({ follow: { delay_days: d || 5, subject: '1通目件名', body: '1通目本文', steps: steps } });
t('2通目を有効にして保存すると follow_steps_since に今日(JST)が入る。以後の保存では変わらない。履歴に残る', () => {
  const s = mkShop(); assert.equal(s.settingVal('follow_steps_since'), undefined);
  const r = ctx.saveStoreSettings_(s.tid, followIn(stepsIn()), 'store:' + s.tid); assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.settingVal('follow_steps_since'), todayJst()); assert.equal(s.settingVal('follow_step2_enabled'), 'true'); assert.equal(s.settingVal('follow_step2_days'), '10'); assert.equal(s.settingVal('follow_step3_enabled'), 'false');
  const h = s.sheets.settings_history.rows; const a = JSON.parse(h[h.length - 1][5]); assert.equal(a.follow_steps_since, todayJst()); assert.equal(a.follow_step2_subject, '2通目件名');
  s.setting('follow_steps_since', '2026-02-01'); assert.equal(ctx.saveStoreSettings_(s.tid, followIn(stepsIn({ 3: { enabled: true, days: 20, subject: '3', body: '3' } }))).ok, true); assert.equal(s.settingVal('follow_steps_since'), '2026-02-01', '入っている値は店舗の保存では変えない');
  assert.equal(ctx.getStoreSettings_(s.tid).follow.steps_since, '2026-02-01'); assert.equal(ctx.getStoreSettings_(s.tid).follow.steps[3].enabled, true); assert.equal(ctx.getStoreSettings_(s.tid).follow.steps[2].days, 10);
  assert.ok(ctx.getStoreSettings_(s.tid).follow.step_defaults[2].subject.includes('{{shop_name}}'));
});
t('2通目を無効のまま保存しても since は入らない。steps を省略したら既存値は変わらない', () => {
  const s = mkShop(); assert.equal(ctx.saveStoreSettings_(s.tid, followIn(stepsIn({ 2: { enabled: false, days: '', subject: '', body: '' } }))).ok, true); assert.ok(!s.settingVal('follow_steps_since'));
  assert.equal(ctx.saveStoreSettings_(s.tid, followIn(stepsIn())).ok, true); const snap = ['follow_step2_enabled', 'follow_step2_days', 'follow_step2_subject', 'follow_step2_body', 'follow_steps_since'].map(k => s.settingVal(k));
  assert.equal(ctx.saveStoreSettings_(s.tid, { follow: { delay_days: 6, subject: 'a', body: 'b' } }).ok, true); assert.deepEqual(['follow_step2_enabled', 'follow_step2_days', 'follow_step2_subject', 'follow_step2_body', 'follow_steps_since'].map(k => s.settingVal(k)), snap);
});
t('検証: bad_step2_days / bad_step3_days / step3_requires_step2 / stepN_text_required など。失敗時は何も書かない', () => {
  const s = mkShop(); ctx.saveStoreSettings_(s.tid, followIn(stepsIn())); const snap = JSON.stringify(s.sheets.settings.rows), hl = s.sheets.settings_history.rows.length;
  const E = (steps, d) => ctx.saveStoreSettings_(s.tid, followIn(steps, d)).error;
  const on = (n, days, o) => Object.assign({ enabled: true, days: days, subject: 's', body: 'b' }, o || {});
  assert.equal(E(stepsIn({ 2: on(2, 5) })), 'bad_step2_days', '1通目の日数(5)以下'); assert.equal(E(stepsIn({ 2: on(2, 3) })), 'bad_step2_days'); assert.equal(E(stepsIn({ 2: on(2, 61) })), 'bad_step2_days'); assert.equal(E(stepsIn({ 2: on(2, 'x') })), 'bad_step2_days');
  assert.equal(E(stepsIn({ 2: on(2, 7.5) })), 'bad_step2_days'); assert.equal(E(stepsIn({ 2: on(2, '') })), 'bad_step2_days'); assert.equal(E(stepsIn({ 2: on(2, 10), 3: on(3, 10) })), 'bad_step3_days', '2通目以下');
  assert.equal(E(stepsIn({ 2: on(2, 10), 3: on(3, 91) })), 'bad_step3_days'); assert.equal(E(stepsIn({ 2: on(2, 10), 3: on(3, 'z') })), 'bad_step3_days');
  assert.equal(E(stepsIn({ 2: { enabled: false, days: '', subject: '', body: '' }, 3: on(3, 20) })), 'step3_requires_step2');
  assert.equal(E(stepsIn({ 2: on(2, 10, { subject: '' }) })), 'step2_text_required'); assert.equal(E(stepsIn({ 2: on(2, 10, { body: ' ' }) })), 'step2_text_required'); assert.equal(E(stepsIn({ 2: on(2, 10), 3: on(3, 20, { subject: '' }) })), 'step3_text_required');
  assert.equal(E(stepsIn({ 2: on(2, 10, { subject: 'a'.repeat(121) }) })), 'step2_subject_too_long'); assert.equal(E(stepsIn({ 2: on(2, 10, { body: 'a'.repeat(5001) }) })), 'step2_body_too_long');
  assert.equal(E({ 2: 'x' }), 'bad_steps'); assert.equal(ctx.saveStoreSettings_(s.tid, { follow: { delay_days: 5, subject: 'a', body: 'b', steps: 5 } }).error, 'bad_steps');
  assert.equal(E(stepsIn(), 10), 'bad_step2_days', '1通目の日数を2通目以上に上げる保存も拒否（整合）');
  assert.equal(E(stepsIn({ 2: on(2, 60), 3: on(3, 90) })), undefined);
  assert.equal(ctx.saveStoreSettings_(s.tid, followIn(stepsIn({ 2: on(2, 10), 3: on(3, 20) }))).ok, true);
  assert.equal(ctx.saveStoreSettings_(s.tid, followIn({ 2: { enabled: false, days: '', subject: '', body: '' } })).error, 'step3_requires_step2', '3通目が有効なまま2通目だけ無効にはできない');
  const t2 = mkShop(); assert.equal(ctx.saveStoreSettings_(t2.tid, followIn(stepsIn(), 5)).ok, true); assert.equal(ctx.saveStoreSettings_(t2.tid, { follow: { delay_days: 30, subject: 'a', body: 'b' } }).error, 'bad_step2_days', 'steps を省略しても有効な2通目と矛盾する日数は拒否');
  void snap; void hl;
});
t('プレビュー（follow2 / follow3）: 保存済みの文面・編集中の draft。未保存で draft も無ければ template_missing', () => {
  const s = mkShop(); assert.equal(ctx.previewStoreMail(s.tid, 'follow2', null, undefined).error, 'template_missing');
  ctx.saveStoreSettings_(s.tid, followIn(stepsIn({ 3: { enabled: true, days: 20, subject: '3通目 {{shop_name}}', body: '履歴 {{order_history_url}}' } })));
  const r2 = ctx.previewStoreMail(s.tid, 'follow2'); assert.equal(r2.ok, true); assert.equal(r2.subject, '2通目件名'); const r3 = ctx.previewStoreMail(s.tid, 'follow3'); assert.equal(r3.subject, '3通目 S-' + s.tid); assert.ok(r3.body.includes('order_year='));
  assert.equal(ctx.previewStoreMail(s.tid, 'follow2', null, { subject: '編集中', body: 'x' }).subject, '編集中'); assert.equal(ctx.previewStoreMail(s.tid, 'followX').error, 'bad_type');
});
t('テスト送信: 宛先は店舗の登録メール固定・記録 type は follow_test_{runId}（実送信の follow2/follow3 とは別）。dry_run は送らない', () => {
  const s = mkShop({ settings: { follow_step2_subject: '2', follow_step2_body: 'b' } }); sentMails.length = 0;
  const r = ctx.sendStoreTestMail(s.tid, 'follow2', null, { subject: 'テスト2', body: 'b' }); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(sentMails.length, 1); assert.equal(sentMails[0].to, s.tid + '@shop.jp'); assert.ok(sentMails[0].subject.startsWith('[テスト送信] '));
  const rec = s.sendRows().slice(-1)[0]; assert.match(rec[3], /^follow_test_[0-9a-z]{8}$/); assert.equal(rec[5], 'follow_step2'); assert.equal(rec[1].startsWith('test-'), true);
  assert.equal(ctx.sendStoreTestMail(s.tid, 'follow3', null, { subject: 'x', body: 'y' }).ok, true); assert.equal(s.sendRows().slice(-1)[0][5], 'follow_step3');
  s.setting('dry_run', 'true'); sentMails.length = 0; const d = ctx.sendStoreTestMail(s.tid, 'follow3', null, { subject: 'x', body: 'y' }); assert.equal(d.dry_run, true); assert.equal(sentMails.length, 0);
  assert.ok(!s.sendRows().some(r => r[3] === 'follow2' || r[3] === 'follow3'), 'テスト送信が本番の重複判定を汚さない');
});
t('webapp 経由の保存・取得（tenant_id は常にトークン由来）', () => {
  const a = mkShop(), b = mkShop(); const token = ctx.issueTenantToken_(a.tid); const bBefore = JSON.stringify(b.sheets.settings.rows);
  const r = call(token, 'save_store_settings', Object.assign({ tenant_id: b.tid }, followIn(stepsIn()), { exclusion: { min_amount: 500 } })); assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(a.settingVal('follow_step2_enabled'), 'true'); assert.equal(a.settingVal('follow_min_amount'), '500'); assert.equal(JSON.stringify(b.sheets.settings.rows), bBefore);
  const g = call(token, 'get_store_settings', {}); assert.equal(g.follow.steps['2'].enabled, true); assert.equal(g.exclusion.min_amount, 500);
});

// =====================================================================
console.log('レビューお礼の対象は新しい設定キーを設定しても変わらない');
t('collectPendingReviewThanks_ の targets と実送信の宛先が、除外・2通目・3通目のキーをすべて設定しても同じ', () => {
  const tierSettings = { review_thanks_since: '2026-01-01', review_tier_count: '2', review_tier_b1: '3', tier1_enabled: 'true', tier1_subject: '礼1', tier1_body: '本文1 {{order_history_url}}', tier2_enabled: 'false' };
  const orders = [{ n: 'K1', item: 'X-1', amount: 100, bk: 'rep' }, { n: 'K2', item: 'ITEM-B', amount: 99999, bk: 'rep' }, { n: 'K3', ship: ago(1), od: '2026-06-01' }, { n: 'K4' }, { n: 'K5', status: 'cancelled' }];
  const reviews = [['K1', 5, ago(2)], ['K2', 4, ago(2)], ['K3', 3, ago(2)], ['K4', 2, ago(2)], ['K5', 5, ago(2)]];
  const sends = [['OLD', 'rep', 'follow', agoAt(1), '', 'sent']];
  const mk = () => mkShop({ settings: tierSettings, orders, reviews, sends });
  const a = mk(), b = mk();
  const newKeys = { exclude_item_codes: 'X-1,ITEM-A,ITEM-B', follow_min_amount: '9999999', follow_repeat_suppress_days: '365', follow_step2_enabled: 'true', follow_step2_days: '10', follow_step2_subject: 's', follow_step2_body: 'b', follow_step3_enabled: 'true', follow_step3_days: '20', follow_step3_subject: 's', follow_step3_body: 'b', follow_steps_since: ago(100) };
  Object.keys(newKeys).forEach(k => b.setting(k, newKeys[k]));
  const pa = ctx.collectPendingReviewThanks_(a.tid), pb = ctx.collectPendingReviewThanks_(b.tid);
  assert.ok(pa.targets.length >= 3); assert.deepEqual(plain(pb.targets), plain(pa.targets)); assert.deepEqual(plain(pb.skipped), plain(pa.skipped));
  sentMails.length = 0; ctx.sendPendingReviewThanks(a.tid); const toA = toList(); sentMails.length = 0; ctx.sendPendingReviewThanks(b.tid); assert.deepEqual(toList(), toA);
  assert.deepEqual(plain(b.sendRows().map(r => [r[1], r[3], r[5]])), plain(a.sendRows().map(r => [r[1], r[3], r[5]])).slice(0, b.sendRows().length));
  assert.ok(b.sendRows().filter(r => r[3] !== 'review_thanks' && r[1] !== 'OLD').length === 0, 'お礼の実行でフォロー系の type は作られない');
});

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
