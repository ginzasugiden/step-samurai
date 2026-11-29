// node tests/phase2_tests.js — PHASE 2: ★段階ごとの「URL登録／自動発行」（クーポン自動発行）。すべて架空データ・UrlFetchApp はモック（楽天 API は呼ばない）
// 最重要: coupon_api_enabled が 'true' でない店舗では、api の設定がシートに入っていても、送信・対象・記録が「api の設定が無い場合」と完全に同じ。
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const SRC = path.join(__dirname, '..', 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8').split('\r\n').join('\n');

let props = { TENANT_MASTER_SHEET_ID: 'MASTER', DRY_RUN: 'false', ADMIN_EMAIL: 'admin@example.jp', ADMIN_TOKEN: 'adm-' + 'x'.repeat(40) };
const PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; } }) };
const cacheStore = {};
const CacheService = { getScriptCache: () => ({ get: k => cacheStore[k] || null, put: (k, v) => { cacheStore[k] = v; }, remove: k => { delete cacheStore[k]; } }) };
const pad = n => String(n).padStart(2, '0');
const crypto = require('crypto');
const jst = d => new Date(d.getTime() + 9 * 3600e3);
const Utilities = { computeDigest: (a, str) => [...crypto.createHash('sha256').update(str, 'utf8').digest()].map(b => (b > 127 ? b - 256 : b)), DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 }, base64Encode: b => Buffer.from(b).toString('base64'), getUuid: () => 'uuid-' + Math.random().toString(36).slice(2),
  formatDate: (d, tz, fmt) => { const j = jst(d); const date = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`, time = `${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`;
    if (fmt === 'yyyy-MM-dd') return date; if (fmt === 'yyyy/MM/dd') return date.replace(/-/g, '/'); if (fmt === 'yyyy-MM-dd HH:mm') return `${date} ${time.slice(0, 5)}`; if (fmt.includes("'T'")) return `${date}T${time}+09:00`; return `${date} ${time}`; } };
const logs = []; const Logger = { log: m => logs.push(String(m)) };
let lockOk = true;
const LockService = { getScriptLock: () => ({ tryLock: () => lockOk, releaseLock: () => {} }) };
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

// 楽天 API のモック: 呼び出しをすべて記録する。scripted があれば順に返す（最後の要素は繰り返す）
let fetchCalls = []; let scripted = null; let throwOnFetch = false;
const GET_URL = 'https://coupon.rakuten.co.jp/getCoupon?couponCode=TESTCODE1';
const okBody = (url) => `<result><status><systemStatus>OK</systemStatus></status><coupon><couponCode>TESTCODE1</couponCode><pcGetUrl>${url === undefined ? GET_URL : url}</pcGetUrl></coupon></result>`;
const OKBODY = okBody();
const NGBODY = '<result><status><systemStatus>NG</systemStatus><message>Request data is wrong format</message></status></result>';
const UrlFetchApp = { fetch: (url, o) => { fetchCalls.push({ url, o }); if (throwOnFetch) throw new Error('network down'); const body = scripted ? scripted[Math.min(fetchCalls.length - 1, scripted.length - 1)] : OKBODY; return { getResponseCode: () => 200, getContentText: () => body }; } };

const ctx = { PropertiesService, CacheService, Utilities, Logger, SpreadsheetApp, LockService, MailApp, UrlFetchApp, console, isDryRun_: () => false };
vm.createContext(ctx);
['tenant.gs', 'config.gs', 'billing.gs', 'auth.gs', 'reviews_import.gs', 'tracking.gs', 'mailer.gs', 'review_thanks.gs', 'review_tiers.gs', 'line.gs', 'coupon_engine.gs', 'rakuten_api.gs', 'coupon_issue.gs', 'coupon_test.gs', 'sync_alerts.gs', 'license_alerts.gs', 'reviews_ext.gs', 'admin_api.gs', 'webapp.gs']
  .forEach(f => vm.runInContext(load(f), ctx, { filename: f }));
vm.runInContext(`ContentService = { createTextOutput: s => ({ _s: s, setMimeType() { return this; }, getContent() { return this._s; } }), MimeType: { JSON: 1, TEXT: 2 } };`, ctx);
const sentMails = [];
ctx.__failSend = false;
vm.runInContext(`
  const TERMS_VERSION = '1.3';
  function termsNowIso_() { return '2026-11-08T12:00:00+09:00'; }
  getRmsCredentials = (t) => ({ shop_name: 'ショップ', from_email: 'shop@shop.jp', from_name: 'x', reply_to: '', cc_email: '', shop_signature: '署名' });
  getRmsAuthHeader_ = () => ({ Authorization: 'ESA dummy' });
  sendViaBridge_ = (tenantId, to, fromEmail, fromName, subject, body) => { if (__failSend) throw new Error('smtp down'); __sent.push({ to, subject, body }); return { ok: true }; };
`, ctx); ctx.__sent = sentMails;

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const clear = () => Object.keys(cacheStore).forEach(k => delete cacheStore[k]);
const plain = o => JSON.parse(JSON.stringify(o));
const call = (token, action, payload) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token, action, payload }) } }).getContent());
const reset = () => { fetchCalls = []; scripted = null; throwOnFetch = false; sentMails.length = 0; ctx.__failSend = false; lockOk = true; };
const agree = (tid, v) => ctx.appendBillingEvent_(tid, 'store_ui', 'terms_agreed', '', '', `terms_version=${v};terms_agreed_at=x`);
const ago = n => jst(new Date(Date.now() - n * 86400000)).toISOString().slice(0, 10);

// ---- 店舗フィクスチャ ----
const ORD_HDR = ['order_number','order_date','buyer_key','masked_email','buyer_name','item_code','item_name','amount','purchase_count','prefecture','ship_date','status','review_linked'];
const SEND_HDR = ['send_id','order_number','buyer_key','type','sent_at','template_id','result'];
const REV_HDR = ['review_id','order_number','buyer_key','item_code','rating','posted_at','body','deleted_at'];
let shopSeq = 0;
const API_SETTINGS = { tier1_coupon_mode: 'api', tier1_coupon_discount_type: '1', tier1_coupon_discount_value: '300', tier1_coupon_valid_days: '30', tier1_coupon_min_amount: '3000', tier1_coupon_once: 'true' };
const BODY1 = '{{buyer_name}} 様\nクーポン: {{coupon_url}}\n有効期限: {{coupon_valid_until}}\n---\n{{shop_signature}}';
/** o: { settings, orders:[n], billing:'active'|'canceled', status } */
function mkShop(o) {
  o = o || {}; const tid = 'p2shop' + (++shopSeq), sid = 'SS_' + tid;
  master.rows.push([tid, tid, sid, o.status || 'active', tid + '@shop.jp', '', 'standard', 'manual', o.billing || 'active', '', '']);
  const base = { follow_days_after_ship: '5', go_live_date: '2026-01-01', dry_run: 'false', exclude_orders: '', review_thanks_since: '2026-01-01', review_tier_count: '1',
    tier1_enabled: 'true', tier1_subject: '礼 {{shop_name}}', tier1_body: BODY1, tier1_coupon_url: '' };
  const st = Object.assign({}, base, o.settings || {});
  const settings = new Sheet([['key','value','description','editable_by_tenant']].concat(Object.keys(st).map(k => [k, st[k], '', 'FALSE'])));
  const templates = new Sheet([['template_id','subject','body','updated_at'], ['follow_v1', '件名', '本文', ''], ['review_thanks_v1', '礼', '本文', '']]);
  const ords = (o.orders || ['A1']);
  const orders = new Sheet([ORD_HDR].concat(ords.map(n => [n, '2026-03-15', 'bk-' + n, n + '@pc.fw.rakuten.ne.jp', '氏名' + n, 'ITEM-A', '商品', 3000, 1, '東京都', ago(6), 'shipped', ''])));
  const sends = new Sheet([SEND_HDR]);
  const reviews = new Sheet([REV_HDR].concat(ords.map((n, i) => ['R' + i, n, 'b', '', o.rating || 5, ago(1), '本文', ''])));
  books[sid] = new SS({ settings, templates, orders, sends, reviews });
  clear();
  const sh = { tid, sid, sheets: books[sid].sheets,
    sendRows: () => sends.rows.slice(1), issues: () => (books[sid].sheets.coupon_issues ? books[sid].sheets.coupon_issues.rows.slice(1) : null),
    setting: (k, v) => { const r = settings.rows.find(x => x[0] === k); if (r) r[1] = v; else settings.rows.push([k, v, '', 'FALSE']); clear(); },
    settingVal: k => { const r = settings.rows.find(x => x[0] === k); return r ? r[1] : undefined; },
    setBilling: s => { master.rows.find(r => r[0] === tid)[8] = s; clear(); } };
  return sh;
}
const G = name => vm.runInContext(name, ctx);
const strip = rows => rows.map(r => [r[1], r[2], r[3], r[5], r[6], r[7], r[8]]);   // send_id と sent_at を除く

// =====================================================================
console.log('既定: coupon_api_enabled が true でない店舗は従来と完全に同じ（最重要）');
const withApi = Object.assign({}, API_SETTINGS);
[['未設定', undefined], ['false', 'false'], ['TRUE（厳密一致でない）', 'TRUE'], ['空', ''], ['1', '1']].forEach(([label, val]) => {
  t(`coupon_api_enabled=${label}: api の設定が入っていても API 呼び出し 0・メール/記録/対象が「api の設定なし」と完全一致`, () => {
    reset();
    const url = 'https://coupon.rakuten.co.jp/registered?c=1';
    const baseline = mkShop({ orders: ['A1', 'A2'], settings: { tier1_coupon_url: url } });
    const s = mkShop({ orders: ['A1', 'A2'], settings: Object.assign({ tier1_coupon_url: url }, withApi, val === undefined ? {} : { coupon_api_enabled: val }) });
    // 対象（collectPendingReviewThanks_）
    const pb = plain(ctx.collectPendingReviewThanks_(baseline.tid)), ps = plain(ctx.collectPendingReviewThanks_(s.tid));
    assert.equal(pb.targets.length, 2); assert.deepEqual(ps, pb);
    // 送信
    ctx.sendPendingReviewThanks(baseline.tid); const mailsB = sentMails.splice(0);
    ctx.sendPendingReviewThanks(s.tid); const mailsS = sentMails.splice(0);
    assert.equal(fetchCalls.length, 0, 'UrlFetchApp は一度も呼ばれない');
    assert.equal(mailsB.length, 2); assert.deepEqual(mailsS, mailsB);
    assert.ok(mailsS[0].body.includes(url) && mailsS[0].body.includes('有効期限: \n') , '登録済みURLが入り、{{coupon_valid_until}} は空');
    assert.deepEqual(strip(s.sendRows()), strip(baseline.sendRows()));
    assert.equal(s.issues(), null, 'coupon_issues タブは作られない');
    // 再実行しても送らない（従来どおり）
    ctx.sendPendingReviewThanks(s.tid); assert.equal(sentMails.length, 0);
  });
});
t('api モードで coupon_url が空・無効店舗: 従来どおり coupon_url 行ごと消える（発行しない）', () => {
  reset(); const s = mkShop(Object.assign({ settings: Object.assign({}, withApi) })); ctx.sendPendingReviewThanks(s.tid);
  assert.equal(fetchCalls.length, 0); assert.equal(sentMails.length, 1); assert.ok(!sentMails[0].body.includes('クーポン:')); });
t('無効店舗でも保存済みの api 設定は getReviewTierConfig_ に出る（既存キーは変わらない）', () => {
  const s = mkShop({ settings: Object.assign({ tier1_coupon_url: 'https://coupon.rakuten.co.jp/x' }, withApi) }); const c = plain(ctx.getReviewTierConfig_(s.tid)).tiers[1];
  assert.deepEqual(c.coupon, { mode: 'api', discount_type: 1, discount_value: 300, valid_days: 30, min_amount: 3000, once: true });
  assert.equal(c.enabled, true); assert.equal(c.coupon_url, 'https://coupon.rakuten.co.jp/x'); assert.ok('subject' in c && 'body' in c); });
t('isCouponApiActive_: 厳密一致のみ true', () => {
  reset(); const s = mkShop({});
  assert.equal(ctx.isCouponApiActive_(s.tid), false);
  ['false', 'TRUE', 'True', ' true', '1', 'yes', ''].forEach(v => { s.setting('coupon_api_enabled', v); assert.equal(ctx.isCouponApiActive_(s.tid), false, JSON.stringify(v)); });
  s.setting('coupon_api_enabled', 'true'); assert.equal(ctx.isCouponApiActive_(s.tid), true);
  s.setting('coupon_api_enabled', 'false'); assert.equal(ctx.isCouponApiActive_(s.tid), false); });

// =====================================================================
console.log('有効時: 発行 → メールに取得URL・有効期限 → coupon_issues に issued');
const apiShop = (extra, o) => mkShop(Object.assign({ settings: Object.assign({ coupon_api_enabled: 'true' }, withApi, extra || {}) }, o || {}));
t('発行されたURLと有効期限がメールに入り、XML に issueCount=1・memberAvailMaxCount・RS003 が反映される', () => {
  reset(); const s = apiShop(); const t0 = Date.now();
  const r = ctx.sendPendingReviewThanks(s.tid); assert.equal(r, 1);
  assert.equal(fetchCalls.length, 1); assert.equal(fetchCalls[0].url, 'https://api.rms.rakuten.co.jp/es/1.0/coupon/issue');
  const xml = fetchCalls[0].o.payload;
  assert.ok(xml.includes('<issueCount>1</issueCount>') && xml.includes('<memberAvailMaxCount>1</memberAvailMaxCount>') && xml.includes('<discountType>1</discountType>') && xml.includes('<discountFactor>300</discountFactor>'));
  assert.ok(xml.includes('<conditionTypeCode>RS003</conditionTypeCode><startValue>3000</startValue>') && xml.includes('<itemType>4</itemType>') && !/ageRangeCond|multiPrefectureCond/.test(xml));
  const start = Date.parse(xml.match(/<couponStartDate>([^<]+)</)[1]), end = Date.parse(xml.match(/<couponEndDate>([^<]+)</)[1]);
  assert.ok(start - t0 >= 64 * 60e3 && start - t0 <= 66 * 60e3, '開始は現在+65分'); assert.equal(end - start, 30 * 86400e3);
  assert.ok(xml.includes('<couponName>レビューお礼クーポン</couponName>') && xml.includes('<couponCaption>レビューご投稿のお礼</couponCaption>'));
  assert.equal(sentMails.length, 1); const want = ctx.Utilities.formatDate(new Date(end), 'Asia/Tokyo', 'yyyy/MM/dd');
  assert.ok(sentMails[0].body.includes('クーポン: ' + GET_URL) && sentMails[0].body.includes('有効期限: ' + want), sentMails[0].body);
  const rows = s.issues(); assert.equal(rows.length, 1); assert.equal(rows[0][0], `${s.tid}|A1|1`); assert.equal(rows[0][1], 'A1'); assert.equal(rows[0][2], 1); assert.equal(rows[0][3], 'issued');
  assert.equal(rows[0][4], 'TESTCODE1'); assert.equal(rows[0][5], GET_URL); assert.equal(rows[0][6], want);
  assert.deepEqual(books[s.sid].sheets.coupon_issues.rows[0], ['issue_key', 'order_number', 'tier_no', 'status', 'coupon_code', 'get_url', 'valid_until', 'detail', 'at']);
  const sr = s.sendRows(); assert.equal(sr.length, 1); assert.equal(sr[0][3], 'review_thanks'); assert.equal(sr[0][5], 'review_tier1'); assert.equal(sr[0][6], 'sent'); });
t('once=false → memberAvailMaxCount=0 / 最低金額 0 → RS003 を出さない / 定率', () => {
  reset(); const s = apiShop({ tier1_coupon_once: 'false', tier1_coupon_min_amount: '0', tier1_coupon_discount_type: '2', tier1_coupon_discount_value: '10' });
  ctx.sendPendingReviewThanks(s.tid); const xml = fetchCalls[0].o.payload;
  assert.ok(xml.includes('<memberAvailMaxCount>0</memberAvailMaxCount>') && xml.includes('<discountType>2</discountType>') && xml.includes('<discountFactor>10</discountFactor>') && !xml.includes('otherConditions')); });
t('api モードで coupon_url が空でも {{coupon_url}} の行は残り、発行後のURLが入る', () => {
  reset(); const s = apiShop({ tier1_coupon_url: '' }); ctx.sendPendingReviewThanks(s.tid); assert.ok(sentMails[0].body.split('\n').some(l => l === 'クーポン: ' + GET_URL)); });
t('注文ごとに1枚（2注文なら2回発行・issue_key が別）', () => {
  reset(); const s = apiShop({}, { orders: ['A1', 'A2'] }); ctx.sendPendingReviewThanks(s.tid);
  assert.equal(fetchCalls.length, 2); assert.deepEqual(s.issues().map(r => r[0]).sort(), [`${s.tid}|A1|1`, `${s.tid}|A2|1`]); assert.equal(sentMails.length, 2); });
t('1回の実行の発行数は max_sends_per_run に従う（上限1なら1枚だけ。残りは次回）', () => {
  reset(); const s = apiShop({ max_sends_per_run: '1' }, { orders: ['A1', 'A2', 'A3'] }); ctx.sendPendingReviewThanks(s.tid);
  assert.equal(fetchCalls.length, 1); assert.equal(sentMails.length, 1); ctx.sendPendingReviewThanks(s.tid); assert.equal(fetchCalls.length, 2); assert.equal(sentMails.length, 2); });
t('発行失敗が続いても max_sends_per_run を超えて API を呼ばない', () => {
  reset(); scripted = [NGBODY]; const s = apiShop({ max_sends_per_run: '2' }, { orders: ['A1', 'A2', 'A3', 'A4'] }); ctx.sendPendingReviewThanks(s.tid); assert.equal(fetchCalls.length, 2); });

console.log('冪等・メール送信失敗時の再利用');
t('issueReviewCoupon_ を同じ注文・段階で2回: API は1回、2回目は reused:true で同じURL', () => {
  reset(); const s = apiShop(); const tc = ctx.getReviewTierConfig_(s.tid).tiers[1].coupon;
  const a = plain(ctx.issueReviewCoupon_(s.tid, { order_number: 'A1' }, 1, tc)), b = plain(ctx.issueReviewCoupon_(s.tid, { order_number: 'A1' }, 1, tc));
  assert.equal(a.ok, true); assert.equal(a.reused, false); assert.equal(b.ok, true); assert.equal(b.reused, true); assert.equal(b.coupon_url, a.coupon_url); assert.equal(b.valid_until, a.valid_until); assert.equal(fetchCalls.length, 1);
  assert.equal(s.issues().length, 1);
  ctx.issueReviewCoupon_(s.tid, { order_number: 'A1' }, 2, tc); assert.equal(fetchCalls.length, 2, '段階が違えば別のキー'); });
t('メール送信が失敗 → error を記録 → 次回は再発行せず同じURLで送る', () => {
  reset(); const s = apiShop(); ctx.__failSend = true; ctx.sendPendingReviewThanks(s.tid);
  assert.equal(fetchCalls.length, 1); assert.equal(sentMails.length, 0); assert.ok(s.sendRows()[0][6].startsWith('error: smtp down'));
  ctx.__failSend = false; ctx.sendPendingReviewThanks(s.tid);
  assert.equal(fetchCalls.length, 1, '再発行しない'); assert.equal(sentMails.length, 1); assert.ok(sentMails[0].body.includes(GET_URL)); assert.equal(s.issues().length, 1);
  assert.equal(s.sendRows().length, 2); assert.equal(s.sendRows()[1][6], 'sent'); });

console.log('発行失敗');
t('失敗: メールを送らない・sends に send_failed・coupon_issues に failed（detail は systemStatus と先頭200字まで）・次回は API を呼ばない', () => {
  reset(); scripted = [NGBODY]; const s = apiShop();
  const o = plain(ctx.collectPendingReviewThanks_(s.tid).targets[0]);
  const r = plain(ctx.sendReviewThanksMail(s.tid, o)); assert.deepEqual(r, { skipped: 'coupon_issue_failed' });
  assert.equal(sentMails.length, 0); assert.equal(s.sendRows().length, 1);
  const sr = s.sendRows()[0]; assert.equal(sr[1], 'A1'); assert.equal(sr[3], 'review_thanks'); assert.equal(sr[5], 'review_tier1'); assert.equal(sr[6], 'send_failed: coupon_issue_failed');
  const is = s.issues(); assert.equal(is.length, 1); assert.equal(is[0][3], 'failed'); assert.ok(is[0][7].startsWith('systemStatus=NG') && is[0][7].length <= 300); assert.equal(is[0][5], '');
  assert.equal(fetchCalls.length, 1);
  ctx.sendPendingReviewThanks(s.tid); assert.equal(fetchCalls.length, 1, '自動では再試行しない'); assert.equal(sentMails.length, 0); assert.equal(s.sendRows().length, 1); });
t('listCouponProblems_ に出る（店舗ID・店名・注文番号・段階・日時・内容）', () => {
  const s = master.rows.filter(r => /^p2shop/.test(r[0])).map(r => r[0]);
  const p = plain(ctx.listCouponProblems_()); assert.ok(p.length >= 1); const mine = p.find(x => x.order_number === 'A1' && /^p2shop/.test(x.tenant_id));
  assert.ok(mine && mine.tier_no === 1 && mine.shop_name && /^\d{4}-\d{2}-\d{2} /.test(mine.at) && mine.detail.startsWith('systemStatus=NG'), JSON.stringify(mine)); });
t('retry_coupon_issue: 管理者のみ・tenant 存在確認・該当なしは not_found・実行後は次の実行で再判定される（再発行→送信）', () => {
  reset(); scripted = [NGBODY, OKBODY]; const s = apiShop(); ctx.sendPendingReviewThanks(s.tid); assert.equal(fetchCalls.length, 1);
  assert.equal(call('bad-token', 'retry_coupon_issue', { tenant_id: s.tid, order_number: 'A1' }).error, 'unauthorized');
  assert.equal(call(props.ADMIN_TOKEN, 'retry_coupon_issue', { tenant_id: 'nope-nope', order_number: 'A1' }).error, 'tenant_not_found');
  assert.equal(call(props.ADMIN_TOKEN, 'retry_coupon_issue', { tenant_id: s.tid, order_number: 'ZZ' }).error, 'not_found');
  const lp = call(props.ADMIN_TOKEN, 'list_coupon_problems', {}); assert.equal(lp.ok, true); assert.ok(lp.problems.some(x => x.tenant_id === s.tid && x.order_number === 'A1'));
  const r = call(props.ADMIN_TOKEN, 'retry_coupon_issue', { tenant_id: s.tid, order_number: 'A1' }); assert.equal(r.ok, true);
  assert.equal(s.sendRows()[0][6], 'error: coupon_issue_failed (retry requested)');
  assert.equal(call(props.ADMIN_TOKEN, 'retry_coupon_issue', { tenant_id: s.tid, order_number: 'A1' }).error, 'not_found', '2回目は対象なし');
  ctx.sendPendingReviewThanks(s.tid); assert.equal(fetchCalls.length, 2); assert.equal(sentMails.length, 1); assert.ok(sentMails[0].body.includes(GET_URL));
  const is = s.issues(); assert.deepEqual(is.map(x => x[3]), ['failed', 'issued']);
  assert.ok(!plain(ctx.listCouponProblems_()).some(x => x.tenant_id === s.tid), '最新行が issued なら要対応から消える'); });
t('ADMIN_ACTIONS_ に追加されている', () => { const a = G('ADMIN_ACTIONS_'); assert.ok(a.includes('list_coupon_problems') && a.includes('retry_coupon_issue')); });
t('取得URLが rakuten.co.jp 以外なら失敗扱い（メールを送らない）', () => {
  ['https://evil.example.com/x', 'http://coupon.rakuten.co.jp/x', 'https://rakuten.co.jp.evil.com/x', ''].forEach(u => {
    reset(); scripted = [okBody(u)]; const s = apiShop(); ctx.sendPendingReviewThanks(s.tid);
    assert.equal(sentMails.length, 0, u); assert.equal(s.issues()[0][3], 'failed', u); assert.equal(s.sendRows()[0][6], 'send_failed: coupon_issue_failed'); }); });
t('API が例外を投げても throw せず failed を記録する', () => {
  reset(); throwOnFetch = true; const s = apiShop(); ctx.sendPendingReviewThanks(s.tid); assert.equal(sentMails.length, 0);
  assert.equal(s.issues()[0][3], 'failed'); assert.ok(s.issues()[0][7].includes('network down')); assert.equal(s.sendRows()[0][6], 'send_failed: coupon_issue_failed'); });
t('パラメータ検証エラー（有効日数が空など）も failed（API は呼ばない）', () => {
  reset(); const s = apiShop({ tier1_coupon_valid_days: '' }); ctx.sendPendingReviewThanks(s.tid); assert.equal(fetchCalls.length, 0); assert.equal(s.issues()[0][3], 'failed'); assert.equal(sentMails.length, 0); });
t('数式インジェクション: detail は sheetSafeText_ を通る', () => {
  reset(); scripted = ['=HYPERLINK("http://x")']; const s = apiShop(); ctx.sendPendingReviewThanks(s.tid); assert.ok(!/^[=+\-@]/.test(s.issues()[0][7]), s.issues()[0][7]); });

console.log('ゲート: dry_run / 課金 / ロック');
t('dry_run=true では API を呼ばない・メールも送らない・何も記録しない（coupon_issues も作らない）', () => {
  reset(); const s = apiShop({ dry_run: 'true' }); ctx.sendPendingReviewThanks(s.tid);
  assert.equal(fetchCalls.length, 0); assert.equal(sentMails.length, 0); assert.equal(s.sendRows().length, 0); assert.equal(s.issues(), null);
  const o = plain(ctx.collectPendingReviewThanks_(s.tid).targets[0]); const r = plain(ctx.sendReviewThanksMail(s.tid, o)); assert.equal(r.skipped, 'dry_run'); assert.ok(r.to && r.subject); assert.equal(fetchCalls.length, 0); });
t('グローバル DRY_RUN でも API を呼ばない', () => {
  reset(); const s = apiShop(); ctx.isDryRun_ = () => true; try { ctx.sendPendingReviewThanks(s.tid); } finally { ctx.isDryRun_ = () => false; }
  assert.equal(fetchCalls.length, 0); assert.equal(sentMails.length, 0); });
t('課金NG: 毎時経路も issueReviewCoupon_ も API を呼ばない・何も記録しない', () => {
  reset(); const s = apiShop({}, { billing: 'canceled' }); assert.equal(ctx.sendPendingReviewThanks(s.tid), 0);
  const tc = ctx.getReviewTierConfig_(s.tid).tiers[1].coupon;
  assert.deepEqual(plain(ctx.issueReviewCoupon_(s.tid, { order_number: 'A1' }, 1, tc)), { ok: false, error: 'billing_not_allowed' });
  const o = plain(ctx.collectPendingReviewThanks_(s.tid).targets[0] || { order_number: 'A1', tier_no: 1, masked_email: 'a@pc.fw.rakuten.ne.jp', buyer_key: 'bk-A1', review_rating: 5, order_date: '2026-03-15', ship_date: ago(6) });
  assert.deepEqual(plain(ctx.sendReviewThanksMail(s.tid, o)), { skipped: 'billing_not_allowed' });
  assert.equal(fetchCalls.length, 0); assert.equal(sentMails.length, 0); assert.equal(s.sendRows().length, 0); assert.equal(s.issues(), null); });
t('coupon_api_enabled でない店舗が issueReviewCoupon_ を直接呼んでも API を呼ばない', () => {
  reset(); const s = mkShop({ settings: withApi }); const tc = ctx.getReviewTierConfig_(s.tid).tiers[1].coupon;
  assert.deepEqual(plain(ctx.issueReviewCoupon_(s.tid, { order_number: 'A1' }, 1, tc)), { ok: false, error: 'coupon_api_not_enabled' }); assert.equal(fetchCalls.length, 0); assert.equal(s.issues(), null); });
t('ロックが取れないときは記録せずスキップ（busy）。次回は発行する', () => {
  reset(); const s = apiShop(); lockOk = false; ctx.sendPendingReviewThanks(s.tid);
  assert.equal(fetchCalls.length, 0); assert.equal(sentMails.length, 0); assert.equal(s.sendRows().length, 0); assert.equal(s.issues(), null);
  const o = plain(ctx.collectPendingReviewThanks_(s.tid).targets[0]); assert.deepEqual(plain(ctx.sendReviewThanksMail(s.tid, o)), { skipped: 'busy' });
  lockOk = true; ctx.sendPendingReviewThanks(s.tid); assert.equal(fetchCalls.length, 1); assert.equal(sentMails.length, 1); });
t('listCouponProblems_ は coupon_issues の無い店舗のタブを作らない（読み取りのみ）・active 以外は対象外', () => {
  reset(); const s = mkShop({ settings: { coupon_api_enabled: 'true' } }); ctx.listCouponProblems_(); assert.equal(s.issues(), null);
  const d = apiShop(); scripted = [NGBODY]; ctx.sendPendingReviewThanks(d.tid); assert.ok(plain(ctx.listCouponProblems_()).some(x => x.tenant_id === d.tid)); master.rows.find(r => r[0] === d.tid)[3] = 'disabled'; clear(); assert.ok(!plain(ctx.listCouponProblems_()).some(x => x.tenant_id === d.tid)); });

// =====================================================================
console.log('保存の検証（saveStoreSettings_）');
const tierIn = (coupon, extra) => Object.assign({ enabled: true, subject: '件名', body: '本文\n{{coupon_url}}', coupon_url: '' }, coupon === undefined ? {} : { coupon: coupon }, extra || {});
const saveRv = (tid, tiers, extra) => plain(ctx.saveStoreSettings_(tid, Object.assign({ review: { tier_count: Object.keys(tiers).length, b1: Object.keys(tiers).length === 1 ? null : 3, b2: null, tiers: tiers } }, extra || {})));
const goodApi = o => Object.assign({ mode: 'api', discount_type: 1, discount_value: 300, valid_days: 30, min_amount: 3000, once: true }, o || {});
const ready = () => { const s = mkShop({ settings: { coupon_api_enabled: 'true', review_tier_count: '', tier1_enabled: '' } }); agree(s.tid, '1.4'); clear(); return s; };
t('api を保存: 値が settings に入り、getStoreSettings_ / getReviewTierConfig_ に coupon が出る・coupon_api.enabled', () => {
  const s = ready(); const r = saveRv(s.tid, { 1: tierIn(goodApi()) }); assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(['mode', 'discount_type', 'discount_value', 'valid_days', 'min_amount', 'once'].map(f => s.settingVal('tier1_coupon_' + f)), ['api', '1', '300', '30', '3000', 'true']);
  const gs = plain(ctx.getStoreSettings_(s.tid)); assert.deepEqual(gs.coupon_api, { enabled: true }); assert.deepEqual(gs.review.tiers[1].coupon, { mode: 'api', discount_type: 1, discount_value: 300, valid_days: 30, min_amount: 3000, once: true });
  assert.ok(gs.variables.includes('coupon_valid_until'));
  const h = books[s.sid].sheets.settings_history.rows; assert.ok(h.some(x => String(x[5]).includes('tier1_coupon_mode')), '履歴の対象'); });
t('エラーコード: bad_coupon_mode / bad_coupon_discount / bad_coupon_valid_days / bad_coupon_min_amount（tier 番号つき）', () => {
  const s = ready();
  [[{ mode: 'x' }, 'bad_coupon_mode'], [{ mode: '' }, 'bad_coupon_mode'], [null, 'bad_coupon_mode'], ['api', 'bad_coupon_mode'],
   [goodApi({ discount_type: 3 }), 'bad_coupon_discount'], [goodApi({ discount_value: 0 }), 'bad_coupon_discount'], [goodApi({ discount_value: 100000 }), 'bad_coupon_discount'], [goodApi({ discount_type: 2, discount_value: 100 }), 'bad_coupon_discount'],
   [goodApi({ discount_value: 1.5 }), 'bad_coupon_discount'], [goodApi({ discount_value: 'abc' }), 'bad_coupon_discount'],
   [goodApi({ valid_days: 0 }), 'bad_coupon_valid_days'], [goodApi({ valid_days: 91 }), 'bad_coupon_valid_days'], [goodApi({ valid_days: 'x' }), 'bad_coupon_valid_days'], [goodApi({ valid_days: 1.5 }), 'bad_coupon_valid_days'],
   [goodApi({ min_amount: -1 }), 'bad_coupon_min_amount'], [goodApi({ min_amount: 1000000 }), 'bad_coupon_min_amount'], [goodApi({ min_amount: 1.5 }), 'bad_coupon_min_amount']]
    .forEach(([cp, code]) => { const r = saveRv(s.tid, { 1: tierIn(cp) }); assert.equal(r.ok, false, JSON.stringify(cp)); assert.equal(r.error, code, JSON.stringify(cp)); assert.equal(r.tier, 1); });
  const r2 = saveRv(s.tid, { 1: tierIn(goodApi()), 2: tierIn(goodApi({ valid_days: 0 })) }); assert.equal(r2.error, 'bad_coupon_valid_days'); assert.equal(r2.tier, 2);
  assert.ok(!s.settingVal('tier1_coupon_mode'), '検証エラーでは何も書かない'); });
t('境界値（定額1/99999・定率1/99・日数1/90・最低金額0/999999）は保存できる。定率・once=false・文字列の数値も可', () => {
  const s = ready();
  [goodApi({ discount_value: 1 }), goodApi({ discount_value: 99999 }), goodApi({ discount_type: 2, discount_value: 1 }), goodApi({ discount_type: 2, discount_value: 99 }), goodApi({ valid_days: 1 }), goodApi({ valid_days: 90 }),
   goodApi({ min_amount: 0 }), goodApi({ min_amount: 999999 }), goodApi({ once: false }), { mode: 'api', discount_type: '2', discount_value: '10', valid_days: '7', min_amount: '', once: 'false' }]
    .forEach(cp => { const r = saveRv(s.tid, { 1: tierIn(cp) }); assert.equal(r.ok, true, JSON.stringify(cp) + JSON.stringify(r)); });
  assert.equal(s.settingVal('tier1_coupon_once'), 'false'); assert.equal(s.settingVal('tier1_coupon_min_amount'), '0'); });
t('規約 v1.4 未同意（v1.3 のみ）は terms_required。同意なしも同様', () => {
  const s = mkShop({ settings: { coupon_api_enabled: 'true', review_tier_count: '', tier1_enabled: '' } }); agree(s.tid, '1.3'); clear();
  const r = saveRv(s.tid, { 1: tierIn(goodApi()) }); assert.equal(r.error, 'terms_required'); assert.ok(!s.settingVal('tier1_coupon_mode'));
  const s2 = mkShop({ settings: { coupon_api_enabled: 'true', review_tier_count: '', tier1_enabled: '' } }); assert.equal(saveRv(s2.tid, { 1: tierIn(goodApi()) }).error, 'terms_required');
  assert.equal(plain(ctx.getStoreSettings_(s.tid)).terms.coupon_api_ok, false); agree(s.tid, '1.4'); assert.equal(plain(ctx.getStoreSettings_(s.tid)).terms.coupon_api_ok, true);
  assert.equal(saveRv(s.tid, { 1: tierIn(goodApi()) }).ok, true); });
t('coupon_api_enabled でない店舗は api を保存できない（coupon_api_not_enabled）。url は保存できる', () => {
  ['未設定', 'false', 'TRUE'].forEach(v => {
    const s = mkShop({ settings: Object.assign({ review_tier_count: '', tier1_enabled: '' }, v === '未設定' ? {} : { coupon_api_enabled: v }) }); agree(s.tid, '1.4'); clear();
    const r = saveRv(s.tid, { 1: tierIn(goodApi()) }); assert.equal(r.ok, false, v); assert.equal(r.error, 'coupon_api_not_enabled', v); assert.equal(r.tier, 1); assert.ok(!s.settingVal('tier1_coupon_mode'));
    assert.equal(saveRv(s.tid, { 1: tierIn({ mode: 'url' }) }).ok, true, v); assert.equal(s.settingVal('tier1_coupon_mode'), 'url'); }); });
t('coupon を省略した保存は既存値を変えない（api 設定済みでも url 設定済みでも）', () => {
  const s = ready(); assert.equal(saveRv(s.tid, { 1: tierIn(goodApi()) }).ok, true);
  const snap = () => ['mode', 'discount_type', 'discount_value', 'valid_days', 'min_amount', 'once'].map(f => s.settingVal('tier1_coupon_' + f)).join(',');
  const before = snap(); const r = saveRv(s.tid, { 1: tierIn(undefined, { subject: '別の件名' }) }); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(snap(), before); assert.equal(s.settingVal('tier1_subject'), '別の件名');
  const s2 = mkShop({ settings: { review_tier_count: '', tier1_enabled: '' } }); assert.equal(saveRv(s2.tid, { 1: tierIn(undefined, { coupon_url: 'https://coupon.rakuten.co.jp/a' }) }).error, 'terms_required', '従来どおり v1.3 が要る');
  agree(s2.tid, '1.3'); clear(); assert.equal(saveRv(s2.tid, { 1: tierIn(undefined, { coupon_url: 'https://coupon.rakuten.co.jp/a' }) }).ok, true); assert.equal(s2.settingVal('tier1_coupon_mode') === undefined || s2.settingVal('tier1_coupon_mode') === '', true); });
t('設定保存済みの api を運営が無効化した後: 同じ値の再保存は通り、値を変えると coupon_api_not_enabled', () => {
  const s = ready(); saveRv(s.tid, { 1: tierIn(goodApi()) }); s.setting('coupon_api_enabled', 'false');
  assert.equal(saveRv(s.tid, { 1: tierIn(goodApi()) }).ok, true); assert.equal(saveRv(s.tid, { 1: tierIn(goodApi({ discount_value: 500 })) }).error, 'coupon_api_not_enabled'); });
t('段階ごとに異なるクーポン: api と url が混在・api の値違いは confirm_required。同じ api 設定なら不要', () => {
  const s = ready(); const two = (a, b, extra) => saveRv(s.tid, { 1: tierIn(a), 2: tierIn(b) }, extra);
  assert.equal(two(goodApi(), { mode: 'url' }).error, 'confirm_required');
  assert.equal(two(goodApi(), goodApi({ discount_value: 500 })).error, 'confirm_required');
  assert.equal(two(goodApi(), goodApi({ min_amount: 0 })).error, 'confirm_required');
  assert.equal(two(goodApi(), goodApi({ valid_days: 7, once: false })).error, undefined, '有効日数・1人1回の違いだけでは「異なるクーポン」にしない（割引種別・値・最低金額で比較）');
  const s2 = ready(); assert.equal(saveRv(s2.tid, { 1: tierIn(goodApi()), 2: tierIn(goodApi({ discount_type: 2, discount_value: 10 })) }).error, 'confirm_required');
  const ok = saveRv(s2.tid, { 1: tierIn(goodApi()), 2: tierIn(goodApi({ discount_type: 2, discount_value: 10 })) }, { confirm_diff_coupon: true }); assert.equal(ok.ok, true, JSON.stringify(ok)); assert.ok(s2.settingVal('tier_coupon_diff_agreed_at')); });
t('既存の URL 比較は従来どおり（api を使わない保存は confirm の判定が変わらない）', () => {
  const s = mkShop({ settings: { review_tier_count: '', tier1_enabled: '' } }); agree(s.tid, '1.3'); clear();
  assert.equal(saveRv(s.tid, { 1: tierIn(undefined, { coupon_url: 'https://coupon.rakuten.co.jp/a' }), 2: tierIn(undefined, { coupon_url: 'https://coupon.rakuten.co.jp/a' }) }).ok, true);
  assert.equal(saveRv(s.tid, { 1: tierIn(undefined, { coupon_url: 'https://coupon.rakuten.co.jp/a' }), 2: tierIn(undefined, { coupon_url: 'https://coupon.rakuten.co.jp/b' }) }).error, 'confirm_required'); });
t('新しい設定キーは TENANT_SETTING_DEFS_ に editable FALSE で定義され、coupon_api_enabled の既定は false・他は空。履歴の対象にも入る', () => {
  const defs = G('TENANT_SETTING_DEFS_'); const hist = G('REVIEW_TIER_SETTING_KEYS_');
  const d = defs.find(x => x.key === 'coupon_api_enabled'); assert.ok(d && d.value === 'false' && d.editable === 'FALSE');
  for (let n = 1; n <= 3; n++) ['mode', 'discount_type', 'discount_value', 'valid_days', 'min_amount', 'once'].forEach(f => { const k = `tier${n}_coupon_${f}`; const x = defs.find(y => y.key === k); assert.ok(x, k); assert.equal(x.value, ''); assert.equal(x.editable, 'FALSE'); assert.ok(hist.includes(k), k); });
  const s = mkShop({}); assert.equal(plain(ctx.setTenantSettingValue_(s.tid, 'coupon_api_enabled', 'true')).ok, false, '店舗は update_setting で変えられない'); });
t('{{coupon_valid_until}} は URL 登録の段階では空文字に展開される（プレビューも）。api が有効なプレビューはサンプル表示', () => {
  reset();
  const s = mkShop({ settings: { tier1_coupon_url: 'https://coupon.rakuten.co.jp/u', tier1_body: '期限[{{coupon_valid_until}}] {{coupon_url}}' } });
  const r = plain(ctx.previewStoreMail(s.tid, 'review', 1, null)); assert.equal(r.ok, true); assert.ok(r.body.includes('期限[] https://coupon.rakuten.co.jp/u'), r.body);
  const a = apiShop({ tier1_body: '期限[{{coupon_valid_until}}]\n{{coupon_url}}' }); const pa = plain(ctx.previewStoreMail(a.tid, 'review', 1, null)); assert.ok(pa.body.includes('yyyy/MM/dd') && pa.body.includes('発行されたクーポンのURL'), pa.body); assert.equal(fetchCalls.length, 0); });

// =====================================================================
console.log('runCouponIssueTestTokyoflower（人が GAS エディタから実行。tokyoflower・1枚だけ）');
master.rows.push(['tokyoflower', 'T', 'SS_TF', 'active', 'tf@x.jp', '', 'standard', 'manual', 'active', '', '']);
books.SS_TF = new SS({ settings: new Sheet([['key', 'value', 'description', 'editable_by_tenant'], ['dry_run', 'false', '', 'FALSE']]), sends: new Sheet([SEND_HDR]) });
const tfSettingsBefore = JSON.stringify(books.SS_TF.sheets.settings.rows);
const tfSetBilling = s => { master.rows.find(r => r[0] === 'tokyoflower')[8] = s; clear(); };
t('dry_run=true では発行しない（fetch 0）', () => { reset(); books.SS_TF.sheets.settings.rows[1][1] = 'true'; clear(); assert.equal(ctx.runCouponIssueTestTokyoflower(), null); assert.equal(fetchCalls.length, 0); assert.equal(books.SS_TF.sheets.sends.rows.length, 1); books.SS_TF.sheets.settings.rows[1][1] = 'false'; clear(); });
t('課金NGでは発行しない（fetch 0）', () => { reset(); tfSetBilling('canceled'); assert.equal(ctx.runCouponIssueTestTokyoflower(), null); assert.equal(fetchCalls.length, 0); tfSetBilling('active'); });
t('dryRunCouponIssueTestTokyoflower は fetch せず standard XML とゲートをログに出す', () => {
  reset(); logs.length = 0; const b = ctx.dryRunCouponIssueTestTokyoflower(); assert.equal(b.ok, true); assert.equal(fetchCalls.length, 0);
  assert.ok(logs.some(l => l.includes('[dry-run:standard]') && l.includes('<multiRankCond>')) && logs.some(l => l.includes('ゲート'))); });
t('通常は fetch が1回だけ・XML は standard・定額100円/上限1/1人1回/最低金額なし・開始は+65分/2日・sends に coupon_test 行・案内ログ', () => {
  reset(); logs.length = 0; const t0 = Date.now(); const r = plain(ctx.runCouponIssueTestTokyoflower());
  assert.equal(r.ok, true); assert.equal(fetchCalls.length, 1); const xml = fetchCalls[0].o.payload;
  assert.ok(xml.includes('<multiRankCond><rankCond>0</rankCond></multiRankCond><combineFlag>0</combineFlag><displayFlag>0</displayFlag>') && !/ageRangeCond|multiPrefectureCond|otherConditions/.test(xml));
  assert.ok(xml.includes('<issueCount>1</issueCount>') && xml.includes('<discountType>1</discountType>') && xml.includes('<discountFactor>100</discountFactor>') && xml.includes('<memberAvailMaxCount>1</memberAvailMaxCount>') && xml.includes('<itemType>4</itemType>'));
  const start = Date.parse(xml.match(/<couponStartDate>([^<]+)</)[1]), end = Date.parse(xml.match(/<couponEndDate>([^<]+)</)[1]); assert.ok(start - t0 >= 64 * 60e3 && start - t0 <= 66 * 60e3); assert.equal(end - start, 2 * 86400e3);
  const row = books.SS_TF.sheets.sends.rows[1]; assert.ok(/^coupon_test_/.test(row[0]) && row[3] === 'coupon_test' && row[5] === 'coupon_test' && row[6].includes('couponCode=TESTCODE1'));
  const all = logs.join('\n'); assert.ok(all.includes('RMS のクーポン管理で削除してください') && all.includes('TESTCODE1') && all.includes(GET_URL) && all.includes('systemStatus=OK') && all.includes('<couponIssueRequest>')); });
t('失敗しても再試行しない（fetch 1回）・sends に ERROR 行', () => {
  reset(); scripted = [NGBODY]; books.SS_TF.sheets.sends.rows.length = 1; const r = plain(ctx.runCouponIssueTestTokyoflower());
  assert.equal(r.ok, false); assert.equal(fetchCalls.length, 1); assert.ok(books.SS_TF.sheets.sends.rows[1][6].startsWith('ERROR [standard]')); });
t('例外でも再試行しない・throw しない', () => { reset(); throwOnFetch = true; const r = plain(ctx.runCouponIssueTestTokyoflower()); assert.equal(r.ok, false); assert.equal(fetchCalls.length, 1); });
t('tokyoflower の settings は書き換えない（coupon_api_enabled も入らない）', () => { assert.equal(JSON.stringify(books.SS_TF.sheets.settings.rows), tfSettingsBefore); });
t('旧経路 runCouponTestTokyoflower の variants は変わらない', () => { assert.deepEqual(plain(G('COUPON_TEST_VARIANTS_')), ['minimal', 'go_model', 'legacy']); });

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
