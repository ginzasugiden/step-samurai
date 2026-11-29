// node tests/sync_alerts_cutoff_tests.js — 拡張の警告メールの打ち切り（店舗宛ては14日まで・以降は運営へ週1回）。値はすべて架空。
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const SRC = path.join(__dirname, '..', 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8');

let props = { TENANT_MASTER_SHEET_ID: 'MASTER', DRY_RUN: 'false', ADMIN_EMAIL: 'admin@example.jp' };
const PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; } }) };
const pad = n => String(n).padStart(2, '0');
const Utilities = { getUuid: () => 'uuid-' + Math.random().toString(36).slice(2),
  formatDate: (d, tz, fmt) => { const j = new Date(d.getTime() + 9 * 3600e3);
    const s = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`; return fmt === 'yyyy-MM-dd' ? s : `${s} ${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`; } };
const logs = []; const Logger = { log: m => logs.push(String(m)) };
const mails = []; const MailApp = { sendEmail: (to, subject, body) => mails.push({ to, subject, body }) };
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

const tenantHeader = ['tenant_id', 'shop_name', 'spreadsheet_id', 'status', 'shop_email', 'cc_email', 'plan', 'billing_provider', 'billing_status', 'trial_start', 'trial_end'];
const IDS = ['t_act', 't_paused', 't_disabled', 't_setup', 't_revoked'];
const statusOf = { t_act: 'active', t_paused: 'paused', t_disabled: 'disabled', t_setup: 'setup', t_revoked: 'active' };
const mkSettings = () => new Sheet([['key', 'value', 'description', 'editable_by_tenant']]);
const books = { MASTER: new SS({
  tenants: new Sheet([tenantHeader].concat(IDS.map(id => [id, '店' + id, 'SS_' + id, statusOf[id], id + '@shop.jp', '', 'standard', 'manual', 'active', '', '']))),
  billing_events: new Sheet([['event_id', 'fincode_event_id', 'tenant_id', 'source', 'event_type', 'from_status', 'to_status', 'note', 'at']]),
  tenant_auth: new Sheet([['tenant_id', 'token_hash', 'issued_at', 'status', 'kind', 'expires_at', 'salt', 'last_used_at']]),
}) };
IDS.forEach(id => { books['SS_' + id] = new SS({ settings: mkSettings() }); });
const SpreadsheetApp = { openById: id => { if (!books[id]) throw new Error('no book ' + id); return books[id]; } };

const ctx = { PropertiesService, Utilities, Logger, SpreadsheetApp, MailApp, console, CacheService: { getScriptCache: () => ({ get: () => null, put: () => {}, remove: () => {} }) }, LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) }, isDryRun_: () => false };
vm.createContext(ctx);
['tenant.gs', 'config.gs', 'billing.gs', 'auth.gs', 'review_tiers.gs', 'sync_alerts.gs'].forEach(f => vm.runInContext(load(f), ctx, { filename: f }));

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const plain = o => JSON.parse(JSON.stringify(o));
const H = 3600e3, D = 24 * H;
const auth = books.MASTER.sheets.tenant_auth;
['t_act', 't_paused', 't_disabled', 't_setup'].forEach(id => auth.rows.push([id, 'h', '2026-01-01 00:00:00', 'active', 'ext_review', '', '', '']));
auth.rows.push(['t_revoked', 'h', '2026-01-01 00:00:00', 'revoked', 'ext_review', '', '', '']);   // 失効済み
const settingsOf = id => { const m = {}; books['SS_' + id].sheets.settings.rows.slice(1).forEach(r => { m[r[0]] = r[1]; }); return m; };
const SINCE = '2026-06-01 00:00:00';
const T0 = ctx.parseJstMs_(SINCE);
const day = ms => Utilities.formatDate(new Date(ms), 'Asia/Tokyo', 'yyyy-MM-dd');
const resetAll = () => {
  mails.length = 0; logs.length = 0;
  IDS.forEach(id => { books['SS_' + id].sheets.settings.rows = [['key', 'value', 'description', 'editable_by_tenant']]; });
  books.MASTER.sheets.sync_alerts = undefined; delete books.MASTER.sheets.sync_alerts;
  props.ADMIN_EMAIL = 'admin@example.jp';
  // 既定は全店舗が正常（未連絡の never 扱いにならないよう、最終成功を遠い未来にしておく）
  IDS.forEach(id => { try { ctx.setTenantSettingValueAdmin_(id, 'ext_status', 'ok'); ctx.setTenantSettingValueAdmin_(id, 'last_review_sync_at', '2099-01-01 00:00:00'); } catch (e) { /* disabled */ } });
};
// 全店舗を「未ログイン」の問題中（起点 SINCE）にする
const startProblem = (ids, since) => ids.forEach(id => { try { ctx.setTenantSettingValueAdmin_(id, 'ext_status', 'not_logged_in'); ctx.setTenantSettingValueAdmin_(id, 'ext_status_at', since || SINCE); ctx.setTenantSettingValueAdmin_(id, 'ext_problem_since', since || SINCE); } catch (e) { /* disabled は設定シートを開けない（それでも送らないことを確認する） */ } });
const logRows = () => (books.MASTER.sheets.sync_alerts ? books.MASTER.sheets.sync_alerts.rows.slice(1) : []);

console.log('planSyncAlert_（純粋関数）');
const plan = (h, sent, cause) => plain(ctx.planSyncAlert_(h, sent || [], '2026-06-20', cause || 'not_logged_in'));
t('定数', () => { assert.equal(vm.runInContext('SYNC_ALERT_STORE_MAX_DAYS_', ctx), 14); assert.equal(vm.runInContext('SYNC_ALERT_ADMIN_INTERVAL_DAYS_', ctx), 7); });
t('13日目: 48h 送信済み・その日の daily 未送信 → store は daily、admin は null', () => {
  const p = plan(13 * 24, ['first', '24h', '48h']); assert.equal(p.store, 'daily:2026-06-20'); assert.equal(p.admin, null);
});
t('14日ちょうど: まだ店舗宛て（daily）。admin は null', () => {
  const p = plan(14 * 24, ['first', '24h', '48h']); assert.equal(p.store, 'daily:2026-06-20'); assert.equal(p.admin, null);
});
t('14日+1時間: store は null、admin は admin_week:0', () => {
  const p = plan(14 * 24 + 1, ['first', '24h', '48h']); assert.equal(p.store, null); assert.equal(p.admin, 'admin_week:0');
});
t('15日目: admin_week:0 が送信済みなら何も無し', () => {
  const p = plan(15 * 24, ['first', '24h', '48h', 'admin_week:0']); assert.equal(p.store, null); assert.equal(p.admin, null);
});
t('21日ちょうど: k=0 のまま（送信済みなら無し）', () => {
  assert.equal(plan(21 * 24, ['admin_week:0']).admin, null); assert.equal(plan(21 * 24, []).admin, 'admin_week:0');
});
t('21日+1時間: admin_week:1 ／ 28日+1時間: admin_week:2', () => {
  assert.equal(plan(21 * 24 + 1, ['admin_week:0']).admin, 'admin_week:1');
  assert.equal(plan(28 * 24, ['admin_week:0', 'admin_week:1']).admin, null);
  assert.equal(plan(28 * 24 + 1, ['admin_week:0', 'admin_week:1']).admin, 'admin_week:2');
});
t('14日超で first・24h・48h が未送信でも store は null（店舗宛てを送らない）', () => {
  const p = plan(14 * 24 + 1, []); assert.equal(p.store, null); assert.deepEqual(p.storeSkipped, []); assert.equal(p.admin, 'admin_week:0');
  assert.equal(plan(20 * 24, []).store, null);
});
t('14日以内は従来どおり（初回 → 24h → 48h）で admin は null', () => {
  assert.equal(plan(0, []).store, 'first'); assert.equal(plan(24, ['first']).store, '24h'); assert.equal(plan(50, ['first']).store, '48h');
  assert.deepEqual(plan(60, []).storeSkipped, ['first', '24h']); assert.equal(plan(60, []).admin, null);
});
t("cause 'never': 14日以内は 'never' を1回だけ。14日超は店舗宛てなし・運営へ週1回", () => {
  assert.equal(plan(30, [], 'never').store, 'never'); assert.equal(plan(30, ['never'], 'never').store, null);
  assert.equal(plan(14 * 24, [], 'never').store, 'never');
  const p = plan(14 * 24 + 1, [], 'never'); assert.equal(p.store, null); assert.equal(p.admin, 'admin_week:0');
  assert.equal(plan(14 * 24 + 1, ['never', 'admin_week:0'], 'never').admin, null);
});
t('既存の nextAlertStage_ は変更なし', () => {
  assert.equal(ctx.nextAlertStage_(0, [], 'd').stage, 'first'); assert.equal(ctx.nextAlertStage_(100, ['first', '24h', '48h', 'daily:d'], 'd'), null);
});

console.log('processSyncAlerts_（nowMs 注入）');
const run = ms => plain(ctx.processSyncAlerts_(ms));
const to13 = () => mails.filter(m => m.to === 't_act@shop.jp');
t('13日目: 店舗へ1通・運営へは送らない', () => {
  resetAll(); startProblem(['t_act']);
  run(T0 + 49 * H); mails.length = 0;   // 48時間段階（店舗＋運営）は送信済みにしておく
  const r = run(T0 + 13 * D + H); assert.equal(r.length, 1); assert.ok(/^daily:/.test(r[0].stage));
  assert.equal(mails.length, 1); assert.equal(mails[0].to, 't_act@shop.jp'); assert.ok(mails[0].subject.startsWith('【要対応】'));
});
t('14日ちょうどは店舗宛て、14日超は店舗へ0通・運営へ1通（件名・本文に店舗名と経過日数・秘密値なし）', () => {
  resetAll(); startProblem(['t_act']);
  run(T0 + 49 * H); mails.length = 0;
  run(T0 + 14 * D); assert.equal(mails.length, 1); assert.equal(mails[0].to, 't_act@shop.jp');
  mails.length = 0;
  const r = run(T0 + 14 * D + 2 * H); assert.deepEqual(r, [{ tenant_id: 't_act', stage: 'admin_week:0' }]);
  assert.equal(mails.length, 1); assert.equal(mails[0].to, 'admin@example.jp');
  assert.equal(mails[0].subject, '[step-samurai] 要対応が続いています：レビューの自動取り込み（店t_act・14日経過）');
  const b = mails[0].body; assert.ok(b.includes('店t_act') && b.includes('t_act') && b.includes('14日') && b.includes(SINCE) && b.includes('未ログイン'));
  assert.ok(b.includes('店舗宛ての自動メールは14日で停止しています。運営画面の要対応一覧から状況を確認し、店舗へ個別に連絡するか、拡張機能を使わない店舗であればレビュー取込トークンを失効してください。'));
  assert.ok(!/ADMIN_TOKEN|token_hash|sse_|@shop\.jp/.test(b));
});
t('14日超で未送信の first/24h/48h が残っていても店舗宛ては0通', () => {
  resetAll(); startProblem(['t_act']);
  run(T0 + 20 * D); assert.equal(mails.filter(m => m.to === 't_act@shop.jp').length, 0); assert.equal(mails.length, 1);
});
t('同じ週に何度走らせても運営へは1通だけ。21日を過ぎたらもう1通', () => {
  resetAll(); startProblem(['t_act']);
  run(T0 + 14 * D + H); run(T0 + 15 * D); run(T0 + 18 * D); run(T0 + 21 * D);
  assert.equal(mails.length, 1);
  assert.equal(run(T0 + 21 * D + H).length, 1); assert.equal(mails.length, 2); assert.equal(mails[1].to, 'admin@example.jp'); assert.ok(mails[1].subject.includes('21日経過'));
  run(T0 + 25 * D); assert.equal(mails.length, 2);
  run(T0 + 28 * D + H); assert.equal(mails.length, 3);
  assert.deepEqual(logRows().map(r => r[3]), ['admin_week:0', 'admin_week:1', 'admin_week:2']);
});
t('ADMIN_EMAIL 未設定なら送らず記録もしない（設定後に送れる）', () => {
  resetAll(); startProblem(['t_act']); delete props.ADMIN_EMAIL;
  assert.deepEqual(run(T0 + 15 * D), []); assert.equal(mails.length, 0); assert.equal(logRows().length, 0);
  props.ADMIN_EMAIL = 'admin@example.jp'; assert.equal(run(T0 + 15 * D + H).length, 1); assert.equal(mails.length, 1);
});
t('paused / disabled / setup の店舗は、14日以内・14日超とも0通・記録なし', () => {
  resetAll(); startProblem(['t_paused', 't_disabled', 't_setup']);
  [H, 2 * D, 13 * D, 14 * D, 20 * D, 30 * D].forEach(ms => assert.deepEqual(run(T0 + ms), []));
  assert.equal(mails.length, 0); assert.equal(logRows().length, 0);
});
t('ext_review トークンが失効済みの店舗は、14日以内・14日超とも0通・記録なし', () => {
  resetAll(); startProblem(['t_revoked']);
  [H, 2 * D, 13 * D, 14 * D, 20 * D, 30 * D].forEach(ms => assert.deepEqual(run(T0 + ms), []));
  assert.equal(mails.length, 0); assert.equal(logRows().length, 0);
});
t('取り込み成功（recordExtStatus_ ok）でリセットされ、再発すると新しい起点で初回から店舗へ送る', () => {
  resetAll(); startProblem(['t_act']);
  run(T0 + 15 * D); assert.equal(mails.length, 1); assert.equal(mails[0].to, 'admin@example.jp');
  assert.equal(ctx.recordExtStatus_('t_act', { status: 'ok', version: '1.1.0' }).ok, true);
  assert.equal(settingsOf('t_act').ext_problem_since, '');
  mails.length = 0;
  ctx.recordExtStatus_('t_act', { status: 'failed' });
  const since2 = settingsOf('t_act').ext_problem_since; assert.ok(since2 && since2 !== SINCE);
  const t1 = ctx.parseJstMs_(since2);
  const r = run(t1 + 0.1 * H); assert.deepEqual(r, [{ tenant_id: 't_act', stage: 'first' }]);
  assert.equal(mails.length, 1); assert.equal(mails[0].to, 't_act@shop.jp');
});

console.log('listSyncProblems_');
t('14日超の店舗も一覧に出て store_mail_stopped は true、14日以内は false', () => {
  resetAll(); startProblem(['t_act']);
  const a = plain(ctx.listSyncProblems_(T0 + 13 * D)); assert.equal(a.length, 1); assert.equal(a[0].store_mail_stopped, false);
  const b = plain(ctx.listSyncProblems_(T0 + 14 * D)); assert.equal(b[0].store_mail_stopped, false);
  const c = plain(ctx.listSyncProblems_(T0 + 14 * D + H)); assert.equal(c.length, 1); assert.equal(c[0].tenant_id, 't_act'); assert.equal(c[0].store_mail_stopped, true);
  const d = plain(ctx.listSyncProblems_(T0 + 60 * D)); assert.equal(d.length, 1); assert.equal(d[0].store_mail_stopped, true);
});
t('active 以外・失効済みトークンの店舗は一覧にも出ない（対象条件は不変）', () => {
  resetAll(); startProblem(['t_paused', 't_disabled', 't_setup', 't_revoked']);
  assert.deepEqual(plain(ctx.listSyncProblems_(T0 + 20 * D)), []);
});

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
