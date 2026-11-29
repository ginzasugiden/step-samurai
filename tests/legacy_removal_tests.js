// node tests/legacy_removal_tests.js — tokyoflower 暫定例外（legacy / min_rating 方式）の削除確認
//  A. 従来方式（rating >= min_rating なら送る）と migrateTenantTiers_ 後の mode=tiers で対象が完全に一致する（min_rating=2,3,4,5）
//  B. 段階未保存の tokyoflower は他店と同じく tiers_unset で 0件
//  C. 旧キー review_thanks_min_rating は店舗画面（update_setting / get_settings）から編集不可。管理者経路は従来どおり書ける
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const SRC = path.join(__dirname, '..', 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8');

let props = { TENANT_MASTER_SHEET_ID: 'MASTER', DRY_RUN: 'false' };
const PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; } }) };
const cacheStore = {};
const CacheService = { getScriptCache: () => ({ get: k => cacheStore[k] || null, put: (k, v) => { cacheStore[k] = v; }, remove: k => { delete cacheStore[k]; } }) };
const pad = n => String(n).padStart(2, '0');
const crypto = require('crypto');
const Utilities = { computeDigest: (a, str) => [...crypto.createHash('sha256').update(str, 'utf8').digest()].map(b => (b > 127 ? b - 256 : b)), DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 }, base64Encode: b => Buffer.from(b).toString('base64'), getUuid: () => 'uuid-' + Math.random().toString(36).slice(2),
  formatDate: (d, tz, fmt) => { const j = new Date(d.getTime() + 9 * 3600e3);
    const s = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`; return fmt === 'yyyy-MM-dd' ? s : `${s} ${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`; } };
const logs = []; const Logger = { log: m => logs.push(String(m)) };
const LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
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

const master = new Sheet([['tenant_id','shop_name','spreadsheet_id','status','shop_email','cc_email','plan','billing_provider','billing_status','trial_start','trial_end'],
  ['tokyoflower','東京フラワー','SS_T','active','info@tokyoflower.jp','','standard','manual','active','',''],
  ['shopx','店X','SS_X','active','x@shop-x.jp','','standard','manual','active','','']]);
const books = { MASTER: new SS({ tenants: master, billing_events: new Sheet([['event_id','fincode_event_id','tenant_id','source','event_type','from_status','to_status','note','at']]), tenant_auth: new Sheet([['tenant_id','token_hash','issued_at','status','kind','expires_at','salt','last_used_at']]) }) };
const SpreadsheetApp = { openById: id => { if (!books[id]) throw new Error('no book ' + id); return books[id]; } };
const ctx = { PropertiesService, CacheService, Utilities, Logger, SpreadsheetApp, LockService, console, isDryRun_: () => false, MailApp: { sendEmail() {} } };
vm.createContext(ctx);
['tenant.gs', 'config.gs', 'billing.gs', 'auth.gs', 'reviews_import.gs', 'tracking.gs', 'mailer.gs', 'review_thanks.gs', 'review_tiers.gs', 'line.gs', 'sync_alerts.gs', 'reviews_ext.gs', 'license_alerts.gs', 'admin_api.gs', 'webapp.gs'].forEach(f => vm.runInContext(load(f), ctx, { filename: f }));
vm.runInContext(`ContentService = { createTextOutput: s => ({ _s: s, setMimeType() { return this; }, getContent() { return this._s; } }), MimeType: { JSON: 1, TEXT: 2 } };
  getRmsCredentials = () => ({ shop_name: '店', from_email: 'a@b.jp', from_name: 'x', reply_to: '', cc_email: '', shop_signature: '署名' });`, ctx);

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const clear = () => Object.keys(cacheStore).forEach(k => delete cacheStore[k]);

const SINCE = '2026-09-01', GO_LIVE = '2026-08-22';
const OHDR = ['order_number','order_date','buyer_key','masked_email','buyer_name','item_code','item_name','amount','purchase_count','prefecture','ship_date','status','review_linked'];
// 注文フィクスチャ: [注文番号, ship_date, status]
const ORDERS = [
  ['R1', '2026-09-02', 'shipped'], ['R2', '2026-09-02', 'shipped'], ['R3', '2026-09-02', 'shipped'], ['R4', '2026-09-02', 'shipped'], ['R5', '2026-09-02', 'shipped'],
  ['NOREV', '2026-09-02', 'shipped'], ['CANC', '2026-09-02', 'cancelled'], ['EXCL', '2026-09-02', 'shipped'], ['OLDREV', '2026-09-02', 'shipped'],
  ['SENT', '2026-09-02', 'shipped'], ['PREGO', '2026-08-10', 'shipped'], ['NOSHIP', '', 'shipped'], ['MULTI', '2026-09-02', 'shipped'], ['EDGE', '2026-08-22', 'shipped'],
];
// レビューフィクスチャ: [注文番号, rating, posted_at]
const REVIEWS = [
  ['R1', 1, '2026-09-10'], ['R2', 2, '2026-09-10'], ['R3', 3, '2026-09-10'], ['R4', 4, '2026-09-10'], ['R5', 5, '2026-09-10'],
  ['CANC', 5, '2026-09-10'], ['EXCL', 5, '2026-09-10'], ['OLDREV', 5, '2026-08-30'], ['SENT', 5, '2026-09-10'], ['PREGO', 5, '2026-09-10'], ['NOSHIP', 5, '2026-09-10'],
  ['MULTI', 5, '2026-09-10'], ['MULTI', 2, '2026-09-11'],   // 同一注文に複数: 最低評価（2）・最新投稿で判定
  ['EDGE', 3, '2026-09-01'],                                  // since 当日・go_live 当日は含む
  ['ORPHAN', 5, '2026-09-10'],                                // 注文に無いレビュー
];
const EXCLUDED = ['EXCL'], ALREADY_SENT = ['SENT'];

/** 従来方式の参照実装（削除前の collectPendingReviewThanks_ legacy 分岐と同じ規則）: rating >= minRating なら送る。他の条件は同じ */
function legacyTargets(minRating) {
  const byOrder = {};
  REVIEWS.forEach(([o, rating, posted]) => {
    const cur = byOrder[o];
    if (!cur) { byOrder[o] = { posted_at: posted, rating }; return; }
    if (posted > cur.posted_at) cur.posted_at = posted;
    if (rating < cur.rating) cur.rating = rating;
  });
  const out = [];
  ORDERS.forEach(([o, ship, status]) => {
    const rv = byOrder[o]; if (!rv) return;
    if (EXCLUDED.includes(o)) return;
    if (status === 'cancelled') return;
    if (!ship) return;
    if (ship < GO_LIVE) return;
    if (!rv.posted_at || rv.posted_at < SINCE) return;
    if (rv.rating < minRating) return;
    if (ALREADY_SENT.includes(o)) return;
    out.push(o);
  });
  return out.sort();
}

function buildBook(minRating) {
  const settings = new Sheet([['key','value','description','editable_by_tenant'], ['follow_days_after_ship','5','','TRUE'], ['go_live_date', GO_LIVE,'','FALSE'], ['dry_run','false','','FALSE'],
    ['exclude_orders', EXCLUDED.join(','),'','FALSE'], ['review_thanks_since', SINCE,'','FALSE'], ['review_thanks_min_rating', String(minRating),'','TRUE']]);
  const templates = new Sheet([['template_id','subject','body','updated_at'], ['follow_v1','フォロー','本文',''], ['review_thanks_v1','お礼 {{shop_name}}','{{buyer_name}} 様','']]);
  const reviews = new Sheet([['review_id','order_number','buyer_key','item_code','rating','posted_at','body']]);
  REVIEWS.forEach(([o, r, p], i) => reviews.appendRow(['RV' + i, o, '', '', r, p, '']));
  const orders = new Sheet([OHDR]);
  ORDERS.forEach(([o, ship, st]) => orders.appendRow([o, '2026-08-30', 'b-' + o, o + '@pc.fw.rakuten.ne.jp', '名', '', '', 1, 1, '', ship, st, '']));
  const sends = new Sheet([['send_id','order_number','buyer_key','type','sent_at','template_id','result']]);
  ALREADY_SENT.forEach(o => sends.appendRow(['s-' + o, o, '', 'review_thanks', '2026-09-12 10:00:00', 'review_thanks_v1', 'sent']));
  return new SS({ settings, templates, reviews, orders, sends });
}

console.log('A. 従来方式と mode=tiers の対象一致（参照実装との比較）');
t('参照実装の自己確認: min_rating ごとに対象が単調に変わる（フィクスチャが判別力を持つ）', () => {
  const sizes = [2, 3, 4, 5].map(m => legacyTargets(m).length);
  assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2] && sizes[2] > sizes[3], JSON.stringify(sizes));
  assert.ok(!legacyTargets(2).includes('CANC') && !legacyTargets(2).includes('EXCL') && !legacyTargets(2).includes('SENT') && !legacyTargets(2).includes('OLDREV') && !legacyTargets(2).includes('NOREV') && !legacyTargets(2).includes('PREGO') && !legacyTargets(2).includes('NOSHIP'));
});
[2, 3, 4, 5].forEach(min => {
  t(`min_rating=${min}: migrateTenantTiers_ 後の collectPendingReviewThanks_ の対象が従来方式と完全一致`, () => {
    books.SS_T = buildBook(min); clear();
    assert.equal(ctx.collectPendingReviewThanks_('tokyoflower').disabled, 'tiers_unset', '移行前は送らない');
    ctx.migrateTenantTiers_('tokyoflower'); clear();
    const p = ctx.collectPendingReviewThanks_('tokyoflower');
    assert.equal(p.mode, 'tiers'); assert.equal(p.disabled, undefined);
    const got = p.targets.map(x => x.order_number).sort();
    assert.deepEqual(got, legacyTargets(min));
    p.targets.forEach(x => assert.equal(x.tier_no, 1, '送る対象はすべて tier1（★' + min + '以上）'));
    assert.equal(ctx.getReviewTierConfig_('tokyoflower').b1, min);
  });
});

console.log('B. 暫定例外の削除');
t('段階未保存の tokyoflower は tiers_unset で 0件（例外が無くなった）。他店も同じ', () => {
  books.SS_T = buildBook(3); books.SS_X = buildBook(3); clear();
  ['tokyoflower', 'shopx'].forEach(id => { const p = ctx.collectPendingReviewThanks_(id); assert.equal(p.disabled, 'tiers_unset'); assert.equal(p.targets.length, 0); assert.equal(p.mode, undefined); });
  assert.ok(logs.some(l => l.includes('[tokyoflower]') && l.includes('未保存')));
});
t('sendPendingReviewThanks も段階未保存の tokyoflower では何も送らない', () => {
  books.SS_T = buildBook(3); clear(); vm.runInContext(`sendViaBridge_ = () => { throw new Error('送ってはいけない'); };`, ctx);
  assert.equal(ctx.sendPendingReviewThanks('tokyoflower'), 0);
});
t('legacy 用の関数・定数・low_rating スキップはソースに残っていない（getReviewThanksMinRating_ と tier_no 無し送信は残す）', () => {
  const src = ['tracking.gs', 'review_tiers.gs', 'review_thanks.gs'].map(load).join('\n');
  assert.ok(!/LEGACY_REVIEW_THANKS_TENANTS_|isLegacyReviewThanksTenant_|mode\s*=\s*'legacy'|low_rating/.test(src));
  assert.ok(/function getReviewThanksMinRating_/.test(load('config.gs')));
  assert.ok(/review_thanks_v1/.test(load('review_thanks.gs')));
});

console.log('C. review_thanks_min_rating は店舗画面で編集不可');
const tokenOf = id => ctx.issueTenantToken_(id);
const call = (token, action, payload) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token, action, payload }) } }).getContent());
const sheetVal = key => books.SS_T.sheets.settings.rows.find(r => r[0] === key);
t('setTenantSettingValue_ は editable_by_tenant=TRUE のシートでも not_editable（値は変わらない）', () => {
  books.SS_T = buildBook(3); clear(); assert.equal(sheetVal('review_thanks_min_rating')[3], 'TRUE');
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.setTenantSettingValue_('tokyoflower', 'review_thanks_min_rating', '5'))), { ok: false, error: 'not_editable' });
  assert.equal(sheetVal('review_thanks_min_rating')[1], '3');
  assert.equal(ctx.setTenantSettingValue_('tokyoflower', 'follow_days_after_ship', '7').ok, true);   // 他の編集可キーは従来どおり
});
t('update_setting（doPost）も not_editable。get_settings は editable_by_tenant:false で返し、シートは変えない', () => {
  clear(); const tk = tokenOf('tokyoflower');
  assert.deepEqual(call(tk, 'update_setting', { key: 'review_thanks_min_rating', value: '1' }), { ok: false, error: 'not_editable' });
  const g = call(tk, 'get_settings', {}); assert.equal(g.ok, true);
  const mr = g.settings.find(s => s.key === 'review_thanks_min_rating'), fd = g.settings.find(s => s.key === 'follow_days_after_ship');
  assert.equal(mr.editable_by_tenant, false); assert.equal(mr.value, '3'); assert.equal(fd.editable_by_tenant, true);
  assert.equal(sheetVal('review_thanks_min_rating')[3], 'TRUE'); assert.equal(sheetVal('review_thanks_min_rating')[1], '3');
});
t('管理者経路（setTenantSettingValueAdmin_）は従来どおり書ける', () => {
  assert.equal(ctx.setTenantSettingValueAdmin_('tokyoflower', 'review_thanks_min_rating', '4').ok, true); assert.equal(sheetVal('review_thanks_min_rating')[1], '4');
});
t('新規テナント用の既定: review_thanks_min_rating は editable FALSE・説明が旧方式の案内。license_expires_at が追加される', () => {
  const defs = vm.runInContext('TENANT_SETTING_DEFS_', ctx);
  const d = defs.find(x => x.key === 'review_thanks_min_rating'); assert.equal(d.editable, 'FALSE'); assert.ok(d.description.includes('旧方式') && d.description.includes('settings.html'));
  const l = defs.find(x => x.key === 'license_expires_at'); assert.ok(l); assert.equal(l.editable, 'FALSE'); assert.equal(l.value, '');
  books.SS_X.sheets.settings = new Sheet([['key','value','description','editable_by_tenant']]); clear();
  const added = ctx.ensureTenantSettingsKeys_('shopx'); assert.ok(added.includes('review_thanks_min_rating') && added.includes('license_expires_at'));
  assert.equal(books.SS_X.sheets.settings.rows.find(r => r[0] === 'review_thanks_min_rating')[3], 'FALSE');
});
t('webui/app.js: 旧キーは入力欄を出さず案内リンク（settings.html）を出す', () => {
  const app = load('../../webui/app.js').split('\r\n').join('\n');
  assert.ok(/LEGACY_READONLY_SETTING_KEYS\s*=\s*\['review_thanks_min_rating'\]/.test(app));
  assert.ok(app.includes('★の区切りはメール設定（settings.html）で編集します'));
});

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
