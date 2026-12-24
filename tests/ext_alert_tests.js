// node tests/ext_alert_tests.js — 拡張の警告の誤検知（Sheets が日時文字列を Date に変換する）の回帰テスト。値はすべて架空。
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm'), crypto = require('crypto');
const SRC = path.join(__dirname, '..', 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8');

let props = { TENANT_MASTER_SHEET_ID: 'MASTER', DRY_RUN: 'false', ADMIN_EMAIL: 'admin@example.jp' };
const PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; }, getProperties: () => Object.assign({}, props) }) };
const pad = n => String(n).padStart(2, '0');
const Utilities = {
  getUuid: () => crypto.randomUUID(),
  DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
  computeDigest: (a, s) => Array.from(crypto.createHash('sha256').update(s, 'utf8').digest()),
  formatDate: (d, tz, fmt) => { const j = new Date(d.getTime() + 9 * 3600e3);
    const s = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`; return fmt === 'yyyy-MM-dd' ? s : `${s} ${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`; },
};
const logs = []; const Logger = { log: m => logs.push(String(m)) };
const mails = []; const MailApp = { sendEmail: (to, subject, body) => mails.push({ to, subject, body }) };

let ctx;
const vmDate = ms => vm.runInContext(`new Date(${ms})`, ctx);   // vm 内の Date（instanceof 判定のため）
/** 実際の Sheets と同じく、書き込まれた日時らしい文字列は Date になる */
const coerce = v => {
  const m = typeof v === 'string' && /^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}:\d{2}))?$/.exec(v);
  return m ? vmDate(Date.parse(`${m[1]}T${m[2] || '00:00:00'}+09:00`)) : v;
};
class Sheet {
  constructor(rows) { this.rows = rows.map(r => r.slice()); }
  getLastColumn() { return Math.max(...this.rows.map(r => r.length), 0); }
  getLastRow() { return this.rows.length; }
  getDataRange() { const s = this; return {
    getValues: () => s.rows.map(r => { const c = r.slice(); while (c.length < s.getLastColumn()) c.push(''); return c; }),
    getDisplayValues: () => s.rows.map(r => r.map(x => String(x))),
    getNumberFormats: () => s.rows.map(r => r.map(() => '')) }; }
  getRange(r, c, nr = 1, nc = 1) { const s = this; return {
    getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => (s.rows[r - 1 + i] || [])[c - 1 + j] ?? '')),
    setValues: v => v.forEach((row, i) => { while (s.rows.length < r + i) s.rows.push([]); row.forEach((x, j) => { s.rows[r - 1 + i][c - 1 + j] = coerce(x); }); }),
    setValue: v => { while (s.rows.length < r) s.rows.push([]); s.rows[r - 1][c - 1] = coerce(v); } }; }
  appendRow(r) { this.rows.push(r.map(coerce)); }
}
class SS { constructor(sheets) { this.sheets = sheets; } getSheetByName(n) { return this.sheets[n] || null; } insertSheet(n) { return (this.sheets[n] = new Sheet([])); } getSheets() { return Object.values(this.sheets); } getSpreadsheetTimeZone() { return 'Asia/Tokyo'; } }

let books;
const SpreadsheetApp = { openById: id => { if (!books[id]) throw new Error('no book ' + id); return books[id]; } };
const cacheStore = {};
const CacheService = { getScriptCache: () => ({ get: k => (k in cacheStore ? cacheStore[k] : null), put: (k, v) => { cacheStore[k] = v; }, remove: k => { delete cacheStore[k]; } }) };
ctx = { PropertiesService, Utilities, Logger, SpreadsheetApp, MailApp, console, CacheService, LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) } };
vm.createContext(ctx);
['tenant.gs', 'config.gs', 'billing.gs', 'auth.gs', 'review_tiers.gs', 'sync_alerts.gs', 'reviews_ext.gs'].concat(fs.existsSync(path.join(SRC, 'diag_ext_alert.gs')) ? ['diag_ext_alert.gs'] : [])
  .forEach(f => vm.runInContext(load(f), ctx, { filename: f }));

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const plain = o => JSON.parse(JSON.stringify(o));
const H = 3600e3, D = 24 * H;
const fmt = ms => Utilities.formatDate(new Date(ms), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
const TOKEN = 'sse_' + 'a'.repeat(64);

/** トークン発行が ageMs 前の tokyoflower 1店舗だけの状態を作る */
function reset(ageMs) {
  mails.length = 0; logs.length = 0; Object.keys(cacheStore).forEach(k => delete cacheStore[k]);
  books = {
    MASTER: new SS({
      tenants: new Sheet([['tenant_id', 'shop_name', 'spreadsheet_id', 'status', 'shop_email', 'cc_email', 'plan', 'billing_provider', 'billing_status', 'trial_start', 'trial_end'],
        ['tokyoflower', '架空店', 'SS1', 'active', 'shop@example.jp', '', 'standard', 'manual', 'active', '', '']]),
      billing_events: new Sheet([['event_id', 'fincode_event_id', 'tenant_id', 'source', 'event_type', 'from_status', 'to_status', 'note', 'at']]),
      tenant_auth: new Sheet([['tenant_id', 'token_hash', 'issued_at', 'status', 'kind', 'expires_at', 'salt', 'last_used_at']]),
    }),
    SS1: new SS({ settings: new Sheet([['key', 'value', 'description', 'editable_by_tenant']]),
      reviews: new Sheet([['review_id', 'order_number', 'rating', 'posted_at', 'source', 'updated_at']]) }),
  };
  books.MASTER.sheets.tenant_auth.appendRow(['tokyoflower', ctx.hashToken_(TOKEN), fmt(Date.now() - ageMs), 'active', 'ext_review', '', '', '']);
}
const settings = () => ctx.getSyncStatus_('tokyoflower', Date.now(), issued());
const issued = () => ctx.activeExtTokenIssuedMap_().tokyoflower || '';
const run = ms => plain(ctx.processSyncAlerts_(ms));
const ingest0 = () => ctx.handleExtIngestReviews_({ token: TOKEN, dry_run: false, reviews: [], ext_version: '1.1.0' });
const AGE = 59.5 * D;

console.log('成功後に解除');
t('取込成功の後は何度判定してもメールが出ず、起点は空・state は ok・最終成功は秒まで読める', () => {
  reset(AGE);
  for (let i = 0; i < 3; i++) { ctx.recordExtStatus_('tokyoflower', { status: 'ok', version: '1.1.0' }); assert.deepEqual(run(Date.now() + 60e3), []); }
  assert.equal(mails.length, 0);
  const s = settings(); assert.equal(s.state, 'ok'); assert.equal(s.problem_since, ''); assert.match(s.last_review_sync_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});
t('送信記録の episode_since が Date になっても同じ段階を二重に送らない', () => {
  reset(AGE);
  ctx.logSyncAlert_('tokyoflower', '2026-10-26 05:47:57', 'admin_week:0', 'never', 400, '運営1件');
  assert.deepEqual(plain(ctx.sentStagesFor_('tokyoflower', '2026-10-26 05:47:57')), ['admin_week:0']);
});

console.log('成功後に再停止');
t('成功後に取り込み失敗 → 店舗宛て first（原因は failed）', () => {
  reset(AGE); ingest0(); ctx.recordExtStatus_('tokyoflower', { status: 'failed' });
  assert.deepEqual(run(Date.now() + 60e3).map(x => x.stage), ['first']);
  assert.ok(mails[0].body.includes('取り込みの失敗')); assert.ok(mails[0].body.includes('最後に成功した日時: 20'));
});
t('成功後に49時間途絶 → 48h（店舗＋運営）。「一度も」とは書かず最終成功日時を出す', () => {
  reset(AGE); ingest0();
  assert.deepEqual(run(Date.now() + 49 * H).map(x => x.stage), ['48h']);
  assert.equal(mails.length, 2);
  mails.forEach(m => { assert.ok(!m.body.includes('一度も')); assert.ok(m.body.includes('最後に成功した日時: 20')); });
});
t('成功より古い起点が残っていても、停止は最終成功から数え直す（店舗宛てが抑止されない）', () => {
  reset(AGE); ingest0();
  ctx.setTenantSettingValueAdmin_('tokyoflower', 'ext_problem_since', fmt(Date.now() - AGE));
  assert.deepEqual(run(Date.now() + 49 * H).map(x => x.stage), ['48h']);
  assert.ok(settings().problem_since > fmt(Date.now() - D));
});
t('settings の記録が無くても last_used_at があれば「一度も」にしない', () => {
  reset(AGE); ctx.recordExtLastUsed_(TOKEN);
  const s = ctx.listSyncProblems_(Date.now() + 49 * H);
  assert.equal(s.length, 1); assert.equal(s[0].cause, 'stale'); assert.ok(s[0].last_review_sync_at);
});

console.log('未導入');
t('一度も連絡が無ければ never を1通だけ。14日を超えたら運営へ（警告は残る）', () => {
  reset(25 * H);
  assert.deepEqual(run(Date.now()).map(x => x.stage), ['never']);
  assert.deepEqual(run(Date.now() + H), []);
  mails.length = 0;
  assert.deepEqual(run(Date.now() + 15 * D).map(x => x.stage), ['admin_week:0']);
  assert.ok(mails[0].body.includes('一度も')); assert.ok(mails[0].body.includes('最後に成功した日時: まだありません'));
});

console.log('0件取込');
t('レビュー0件でも成功として記録し、起点を解除する', () => {
  reset(AGE);
  ctx.recordExtStatus_('tokyoflower', { status: 'not_logged_in' });
  const r = ingest0(); assert.equal(r.ok, true);
  const s = settings(); assert.equal(s.state, 'ok'); assert.equal(s.problem_since, '');
  assert.ok(ctx.getTenantAuthSheet_().getDataRange().getValues()[1][7], 'last_used_at');
  assert.equal(books.SS1.sheets.reviews.rows.length, 1);
  assert.deepEqual(run(Date.now() + H), []);
});

console.log('回帰');
t('他の日付キーは従来どおり yyyy-MM-dd', () => {
  reset(AGE); ctx.setTenantSettingValueAdmin_('tokyoflower', 'follow_steps_since', '2026-11-01');
  assert.equal(ctx.getTenantSettingValue_('tokyoflower', 'follow_steps_since'), '2026-11-01');
});

console.log('診断（読み取り専用）');
const snapshot = () => JSON.stringify(Object.keys(books).map(b => [b, Object.keys(books[b].sheets).map(n => [n, books[b].sheets[n].rows.map(r => r.map(String))])]));
t('成功直後は A、49時間後は B。書き込み・タブ作成・メール送信をせず、ハッシュとメールアドレスを出さない', () => {
  reset(AGE); ingest0(); mails.length = 0; logs.length = 0;
  const before = snapshot();
  const a = ctx.diagExtAlert_('tokyoflower', Date.now() + H);
  assert.equal(a.verdict, 'A'); assert.equal(a.settings.last_review_sync_at[0].type, 'date'); assert.deepEqual(plain(a.duplicate_keys), []);
  assert.equal(ctx.diagExtAlert_('tokyoflower', Date.now() + 49 * H).verdict, 'B');
  assert.equal(snapshot(), before); assert.equal(mails.length, 0);
  const text = logs.join('\n'); assert.ok(!text.includes(ctx.hashToken_(TOKEN))); assert.ok(!text.includes('@example.jp'));
});
t('成功の記録が無ければ B、キーの重複を検出する', () => {
  reset(AGE);
  books.SS1.sheets.settings.appendRow(['ext_status', '', '', 'FALSE']); books.SS1.sheets.settings.appendRow(['ext_status', '', '', 'FALSE']);
  const r = ctx.diagExtAlert_('tokyoflower');
  assert.equal(r.verdict, 'B'); assert.equal(r.reason, 'no_success_record'); assert.deepEqual(plain(r.duplicate_keys), ['ext_status']);
});

console.log(`\n${pass} passed`);
