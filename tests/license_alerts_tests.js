// node tests/license_alerts_tests.js — 楽天APIライセンスキーの期限管理・認証エラー記録・段階警告メール・店舗/管理 API・監査関数
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const SRC = path.join(__dirname, '..', 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8');

let props = {};
const PropertiesService = { getScriptProperties: () => ({
  getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; }, getProperties: () => Object.assign({}, props) }) };
const cacheStore = {};
const CacheService = { getScriptCache: () => ({ get: k => cacheStore[k] || null, put: (k, v) => { cacheStore[k] = v; }, remove: k => { delete cacheStore[k]; } }) };
const pad = n => String(n).padStart(2, '0');
const crypto = require('crypto');
const Utilities = { computeDigest: (a, str) => [...crypto.createHash('sha256').update(str, 'utf8').digest()].map(b => (b > 127 ? b - 256 : b)), DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 }, base64Encode: b => Buffer.from(b).toString('base64'), getUuid: () => 'uuid-' + Math.random().toString(36).slice(2),
  formatDate: (d, tz, fmt) => { const j = new Date(d.getTime() + 9 * 3600e3);
    const s = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`; return fmt === 'yyyy-MM-dd' ? s : `${s} ${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`; } };
const logs = []; const Logger = { log: m => logs.push(String(m)) };
const LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
const mails = []; let mailFail = null;
const MailApp = { sendEmail: (to, subject, body) => { if (mailFail && mailFail(to)) throw new Error('quota'); mails.push({ to, subject, body }); } };
class Sheet {
  constructor(rows) { this.rows = rows.map(r => r.slice()); }
  getLastColumn() { return Math.max(...this.rows.map(r => r.length)); }
  getLastRow() { return this.rows.length; }
  getDataRange() { const s = this; return { getValues: () => s.rows.map(r => { const c = r.slice(); while (c.length < s.getLastColumn()) c.push(''); return c; }) }; }
  getRange(r, c, nr = 1, nc = 1) { const s = this; return {
    getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => (s.rows[r - 1 + i] || [])[c - 1 + j] ?? '')),
    setValues: v => v.forEach((row, i) => { while (s.rows.length < r + i) s.rows.push([]); row.forEach((x, j) => { s.rows[r - 1 + i][c - 1 + j] = x; }); }),
    setValue: v => { while (s.rows.length < r) s.rows.push([]); while (s.rows[r - 1].length < c) s.rows[r - 1].push(''); s.rows[r - 1][c - 1] = v; } }; }
  appendRow(r) { this.rows.push(r.slice()); }
}
class SS { constructor(sheets) { this.sheets = sheets; } getSheetByName(n) { return this.sheets[n] || null; } insertSheet(n) { return (this.sheets[n] = new Sheet([])); } getSpreadsheetTimeZone() { return 'Asia/Tokyo'; } }

const books = {};
const mkSettings = extra => new Sheet([['key', 'value', 'description', 'editable_by_tenant']].concat(Object.keys(extra || {}).map(k => [k, extra[k], '', 'FALSE'])));
const mkSends = () => new Sheet([['send_id', 'order_number', 'buyer_key', 'type', 'sent_at', 'template_id', 'result']]);
let secretsRef = null;
function world() {
  Object.keys(props).forEach(k => delete props[k]); Object.keys(cacheStore).forEach(k => delete cacheStore[k]); logs.length = 0; mails.length = 0; mailFail = null;
  props.TENANT_MASTER_SHEET_ID = 'MASTER'; props.API_KEY_SHEET_ID = 'APIKEYS'; props.ADMIN_TOKEN = 'admin-token-xxxxxxxxxxxxxxxxxxxxxxxx';
  const master = new Sheet([['tenant_id', 'shop_name', 'spreadsheet_id', 'status', 'shop_email', 'cc_email', 'plan', 'billing_provider', 'billing_status', 'trial_start', 'trial_end'],
    ['rmsa', '店A', 'SS_RMSA', 'active', 'a@shop-a.jp', '', 'standard', 'manual', 'active', '', ''],
    ['rmsb', '店B', 'SS_RMSB', 'active', 'b@shop-b.jp', '', 'standard', 'manual', 'active', '', ''],
    ['legacy', '旧店', 'SS_LEG', 'active', 'l@shop-l.jp', '', 'standard', 'manual', 'active', '', ''],
    ['noemail', '宛先なし店', 'SS_NOM', 'active', '', '', 'standard', 'manual', 'active', '', ''],
    ['pausedx', '停止店', 'SS_PAU', 'paused', 'p@shop-p.jp', '', 'standard', 'manual', 'active', '', ''],
    ['setupx', '準備店', 'SS_SET', 'setup', 's@shop-s.jp', '', 'standard', 'manual', 'active', '', ''],
    ['gone', '無効店', 'SS_GONE', 'disabled', 'g@shop-g.jp', '', 'standard', 'manual', 'active', '', '']]);
  const secrets = new Sheet([['tenant_id', 'kind', 'ciphertext', 'updated_at', 'meta_json'],
    ['rmsa', 'rms', 'CT-A', '2026-11-01 00:00:00', JSON.stringify({ sid: '240364', expiry: '2026-12-20' })],
    ['rmsb', 'rms', 'CT-B', '2026-11-01 00:00:00', JSON.stringify({ sid: '240365', expiry: '2026-12-31', license_expires_at: '2026-12-05' })],
    ['noemail', 'rms', 'CT-N', '2026-11-01 00:00:00', JSON.stringify({ expiry: '2026-12-03' })],
    ['pausedx', 'rms', 'CT-P', '2026-11-01 00:00:00', JSON.stringify({ expiry: '2026-12-01' })],
    ['setupx', 'rms', 'CT-S', '2026-11-01 00:00:00', JSON.stringify({ expiry: '2026-12-01' })]]);
  secretsRef = secrets;
  books.MASTER = new SS({ tenants: master, tenant_secrets: secrets, billing_events: new Sheet([['event_id', 'fincode_event_id', 'tenant_id', 'source', 'event_type', 'from_status', 'to_status', 'note', 'at']]),
    tenant_auth: new Sheet([['tenant_id', 'token_hash', 'issued_at', 'status', 'kind', 'expires_at', 'salt', 'last_used_at']]) });
  books.APIKEYS = new SS({ api_key: new Sheet([['id', 'sname', 'sid', 'expiry', 'serviceSecret', 'licenseKey'], ['legacy', '旧店', '111111', '2026-12-08', 'SECRET-LEG', 'LICENSEKEY-LEG']]) });
  ['SS_RMSA', 'SS_RMSB', 'SS_LEG', 'SS_NOM', 'SS_PAU', 'SS_SET'].forEach(id => { books[id] = new SS({ settings: mkSettings({ dry_run: 'false', license_expires_at: '' }), sends: mkSends() }); });
  vm.runInContext('_masterRowsCache = null; _apiKeyRowsCache = null;', ctx);
}

const ctx = { PropertiesService, CacheService, Utilities, Logger, LockService, MailApp, console, isDryRun_: () => false, SpreadsheetApp: { openById: id => { if (!books[id]) throw new Error('no book ' + id); return books[id]; } } };
vm.createContext(ctx);
['crypto_store.gs', 'tenant.gs', 'config.gs', 'billing.gs', 'auth.gs', 'tracking.gs', 'review_tiers.gs', 'line.gs', 'sync_alerts.gs', 'reviews_ext.gs', 'onboarding.gs', 'rakuten_api.gs', 'license_alerts.gs', 'audit_readonly.gs', 'admin_api.gs', 'webapp.gs']
  .forEach(f => vm.runInContext(load(f), ctx, { filename: f }));
vm.runInContext(`ContentService = { createTextOutput: s => ({ _s: s, setMimeType() { return this; }, getContent() { return this._s; } }), MimeType: { JSON: 1, TEXT: 2 } };
  getRmsAuthHeader_ = () => ({ Authorization: 'ESA dummy' });
  getRmsCredentials = () => { throw new Error('getRmsCredentials は呼ばれないはず'); };`, ctx);
world();

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const plain = o => JSON.parse(JSON.stringify(o));
const TODAY = '2026-11-30';
const meta = id => JSON.parse(secretsRef.rows.find(r => r[0] === id && r[1] === 'rms')[4]);
const setMeta = (id, m) => { secretsRef.rows.find(r => r[0] === id && r[1] === 'rms')[4] = JSON.stringify(m); };
const settingOf = (book, key) => { const r = books[book].sheets.settings.rows.find(x => x[0] === key); return r ? r[1] : undefined; };
const alertRows = () => (books.MASTER.sheets.license_alerts ? books.MASTER.sheets.license_alerts.rows.slice(1) : []);
const authKey = id => 'RMS_AUTH_ERROR_SINCE__' + id;

console.log('期限の取得（優先順位）');
t('meta.license_expires_at が meta.expiry より優先される', () => { world(); assert.equal(ctx.getLicenseExpiresAt_('rmsb'), '2026-12-05'); });
t('license_expires_at が無ければ meta.expiry', () => assert.equal(ctx.getLicenseExpiresAt_('rmsa'), '2026-12-20'));
t('rms 行はあるが meta に期限が無い → settings.license_expires_at → api_key の順', () => {
  world(); setMeta('rmsa', { sid: '240364' });
  books.APIKEYS.sheets.api_key.rows.push(['rmsa', 'A', '240364', '2026-10-01', '', '']); vm.runInContext('_apiKeyRowsCache = null;', ctx);
  assert.equal(ctx.getLicenseExpiresAt_('rmsa'), '2026-10-01');
  books.SS_RMSA.sheets.settings.rows.find(r => r[0] === 'license_expires_at')[1] = '2026-11-20'; Object.keys(cacheStore).forEach(k => delete cacheStore[k]);
  assert.equal(ctx.getLicenseExpiresAt_('rmsa'), '2026-11-20');
});
t('rms 行が無い旧店舗: settings が空なら api_key の expiry、settings があればそちらが優先', () => {
  world(); assert.equal(ctx.getLicenseExpiresAt_('legacy'), '2026-12-08');
  books.SS_LEG.sheets.settings.rows.find(r => r[0] === 'license_expires_at')[1] = '2027-01-15'; Object.keys(cacheStore).forEach(k => delete cacheStore[k]);
  assert.equal(ctx.getLicenseExpiresAt_('legacy'), '2027-01-15');
});
t('どこにも無い・不正な値は空文字。不正な値は次の取得元へ進む。ISO 文字列は日付に正規化', () => {
  world(); assert.equal(ctx.getLicenseExpiresAt_('gone'), '');   // 行なし・api_key なし・disabled でシートも開けない → throw せず ''
  setMeta('rmsa', { license_expires_at: 'garbage', expiry: '2026-12-20T00:00:00+09:00' }); assert.equal(ctx.getLicenseExpiresAt_('rmsa'), '2026-12-20');
  setMeta('rmsa', { license_expires_at: '2026-02-30', expiry: 'x' }); assert.equal(ctx.getLicenseExpiresAt_('rmsa'), '');
});

console.log('期限の保存');
t('rms 行あり → tenant_secrets の meta に保存（他の meta は保持）。settings には書かない', () => {
  world(); const r = plain(ctx.setLicenseExpiresAt_('rmsa', '2027-01-31')); assert.deepEqual(r, { ok: true, license_expires_at: '2027-01-31' });
  assert.equal(meta('rmsa').license_expires_at, '2027-01-31'); assert.equal(meta('rmsa').sid, '240364'); assert.equal(meta('rmsa').expiry, '2026-12-20');
  assert.equal(settingOf('SS_RMSA', 'license_expires_at'), ''); assert.equal(ctx.getLicenseExpiresAt_('rmsa'), '2027-01-31');
});
t('rms 行なし（旧店舗）→ settings.license_expires_at に保存。行が無ければ追加される', () => {
  world(); assert.equal(ctx.setLicenseExpiresAt_('legacy', '2027-02-28').ok, true); assert.equal(settingOf('SS_LEG', 'license_expires_at'), '2027-02-28'); assert.equal(ctx.getLicenseExpiresAt_('legacy'), '2027-02-28');
  books.SS_LEG.sheets.settings.rows = books.SS_LEG.sheets.settings.rows.filter(r => r[0] !== 'license_expires_at'); Object.keys(cacheStore).forEach(k => delete cacheStore[k]);
  assert.equal(ctx.setLicenseExpiresAt_('legacy', '2027-03-31').ok, true); assert.equal(settingOf('SS_LEG', 'license_expires_at'), '2027-03-31');
});
t('不正な日付は invalid_date で何も書かない（実在しない日付・形式違い）', () => {
  world(); const snap = JSON.stringify(secretsRef.rows) + JSON.stringify(books.SS_LEG.sheets.settings.rows);
  ['2026-02-30', '2026/12/01', '2026-1-1', 'abc', '20261201', '2027-13-01', '2026-12-32', '2026-12-01 10:00'].forEach(v => {
    assert.deepEqual(plain(ctx.setLicenseExpiresAt_('rmsa', v)), { ok: false, error: 'invalid_date' }, v);
    assert.deepEqual(plain(ctx.setLicenseExpiresAt_('legacy', v)), { ok: false, error: 'invalid_date' }, v);
  });
  assert.equal(JSON.stringify(secretsRef.rows) + JSON.stringify(books.SS_LEG.sheets.settings.rows), snap);
});
t('空文字は削除（meta/settings の license_expires_at を空にする）。rms は meta.expiry、旧店舗は api_key に戻る', () => {
  world(); assert.equal(ctx.setLicenseExpiresAt_('rmsb', '').ok, true); assert.equal(meta('rmsb').license_expires_at, ''); assert.equal(ctx.getLicenseExpiresAt_('rmsb'), '2026-12-31');
  ctx.setLicenseExpiresAt_('legacy', '2027-02-28'); assert.deepEqual(plain(ctx.setLicenseExpiresAt_('legacy', '')), { ok: true, license_expires_at: '' }); assert.equal(ctx.getLicenseExpiresAt_('legacy'), '2026-12-08');
});

console.log('純粋関数');
t('licenseDaysLeft_: 当日=0・過ぎたら負・月またぎ・不正は null', () => {
  assert.equal(ctx.licenseDaysLeft_('2026-11-30', '2026-11-30'), 0); assert.equal(ctx.licenseDaysLeft_('2026-12-01', '2026-11-30'), 1); assert.equal(ctx.licenseDaysLeft_('2026-11-29', '2026-11-30'), -1);
  assert.equal(ctx.licenseDaysLeft_('2027-01-01', '2026-12-31'), 1); assert.equal(ctx.licenseDaysLeft_('2026-12-14', '2026-11-30'), 14);
  ['', null, undefined, 'x', '2026-02-30', '2026-1-1'].forEach(v => assert.equal(ctx.licenseDaysLeft_(v, '2026-11-30'), null, String(v)));
  assert.equal(ctx.licenseDaysLeft_('2026-12-01', ''), null);
});
t('nextLicenseStage_ の境界: 15,14,8,7,4,3,1,0,-1 と null', () => {
  const s = d => ctx.nextLicenseStage_(d, [], TODAY);
  assert.equal(s(null), null); assert.equal(s(15), null); assert.equal(s(100), null);
  assert.equal(s(14), 'd14'); assert.equal(s(8), 'd14'); assert.equal(s(7), 'd7'); assert.equal(s(4), 'd7'); assert.equal(s(3), 'd3'); assert.equal(s(1), 'd3'); assert.equal(s(0), 'd0'); assert.equal(s(-1), 'over:' + TODAY); assert.equal(s(-30), 'over:' + TODAY);
});
t('nextLicenseStage_: 送信済みの段階は抑止。超過は日ごとに1通', () => {
  assert.equal(ctx.nextLicenseStage_(14, ['d14'], TODAY), null); assert.equal(ctx.nextLicenseStage_(10, ['d14'], TODAY), null); assert.equal(ctx.nextLicenseStage_(7, ['d14'], TODAY), 'd7');
  assert.equal(ctx.nextLicenseStage_(0, ['d14', 'd7', 'd3'], TODAY), 'd0');
  assert.equal(ctx.nextLicenseStage_(-1, ['over:2026-11-30'], '2026-11-30'), null); assert.equal(ctx.nextLicenseStage_(-2, ['over:2026-11-30'], '2026-12-01'), 'over:2026-12-01');
});
t('nextLicenseStage_: 毎日回すと 14日前・7日前・3日前・当日に各1通、超過後は毎日1通（途中で1日飛んでも拾える）', () => {
  const sent = []; const got = [];
  for (let d = 20; d >= -3; d--) { if (d === 6) continue;   // 6日前は実行が飛んだ想定
    const s = ctx.nextLicenseStage_(d, sent, 'D' + d); if (s) { sent.push(s); got.push([d, s]); } }
  assert.deepEqual(got, [[14, 'd14'], [7, 'd7'], [3, 'd3'], [0, 'd0'], [-1, 'over:D-1'], [-2, 'over:D-2'], [-3, 'over:D-3']]);
  const sent2 = []; const got2 = [];
  for (let d = 20; d >= 0; d--) { if (d === 7) continue; const s = ctx.nextLicenseStage_(d, sent2, 'D' + d); if (s) { sent2.push(s); got2.push(s); } }
  assert.deepEqual(got2, ['d14', 'd7', 'd3', 'd0']);   // 7日前の実行が飛んでも 6日前に d7 が送られる
});
t('nextAuthErrorStage_: auth_first → 1日1回 auth:<日>。auth_first の日は重ねない', () => {
  assert.equal(ctx.nextAuthErrorStage_([], 'D1'), 'auth_first'); assert.equal(ctx.nextAuthErrorStage_(['auth_first'], 'D1'), 'auth:D1');
  assert.equal(ctx.nextAuthErrorStage_(['auth_first', 'auth:D1'], 'D1'), null); assert.equal(ctx.nextAuthErrorStage_(['auth_first', 'auth:D1'], 'D2'), 'auth:D2'); assert.equal(ctx.nextAuthErrorStage_(['auth:D1'], 'D2'), 'auth_first');
});

console.log('認証エラーの記録（noteRmsAuthResult_）');
t('401 / 403 で未記録なら記録、記録済みなら最初の時刻を保つ。値は JST 日時', () => {
  world(); ctx.noteRmsAuthResult_('rmsa', 401); assert.match(props[authKey('rmsa')], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  props[authKey('rmsa')] = '2026-11-01 00:00:00'; ctx.noteRmsAuthResult_('rmsa', 403); ctx.noteRmsAuthResult_('rmsa', 401); assert.equal(props[authKey('rmsa')], '2026-11-01 00:00:00');
  ctx.noteRmsAuthResult_('rmsb', 403); assert.ok(props[authKey('rmsb')]);
  assert.equal(ctx.getRmsAuthErrorSince_('rmsa'), '2026-11-01 00:00:00'); assert.equal(ctx.getRmsAuthErrorSince_('legacy'), '');
});
t('200 で解除。500・404・429 などは記録も解除もしない', () => {
  world(); props[authKey('rmsa')] = '2026-11-01 00:00:00';
  [500, 404, 429, 0, undefined, null, 'x'].forEach(c => ctx.noteRmsAuthResult_('rmsa', c)); assert.equal(props[authKey('rmsa')], '2026-11-01 00:00:00');
  ctx.noteRmsAuthResult_('legacy', 500); assert.equal(authKey('legacy') in props, false);
  ctx.noteRmsAuthResult_('rmsa', 200); assert.equal(authKey('rmsa') in props, false);
  ctx.noteRmsAuthResult_('rmsa', 200); assert.equal(Object.keys(props).filter(k => k.startsWith('RMS_AUTH_ERROR')).length, 0);   // 無くても平気
});
t('Script Properties が壊れていても throw しない', () => {
  const orig = ctx.PropertiesService.getScriptProperties;
  ctx.PropertiesService.getScriptProperties = () => { throw new Error('props down'); };
  try { [401, 403, 200, 500].forEach(c => assert.doesNotThrow(() => ctx.noteRmsAuthResult_('rmsa', c))); assert.equal(ctx.getRmsAuthErrorSince_('rmsa'), ''); } finally { ctx.PropertiesService.getScriptProperties = orig; }
});
t('テナントシートには書かない（記録は Script Properties のみ）', () => {
  world(); const snap = Object.keys(books).map(k => JSON.stringify(Object.keys(books[k].sheets).map(n => books[k].sheets[n].rows))).join('|');
  ctx.noteRmsAuthResult_('rmsa', 401); ctx.noteRmsAuthResult_('rmsa', 200);
  assert.equal(Object.keys(books).map(k => JSON.stringify(Object.keys(books[k].sheets).map(n => books[k].sheets[n].rows))).join('|'), snap);
});
t('searchOrderNumbers_ が 401 を返すと記録され、戻り値（空配列）・ログは従来どおり。200 で解除', () => {
  world(); let code = 401, body = '{"errorCode":"E"}';
  ctx.UrlFetchApp = { fetch: () => ({ getResponseCode: () => code, getContentText: () => body }) };
  const r = ctx.searchOrderNumbers_('rmsa', 1, new Date(), new Date()); assert.deepEqual(plain(r), []); assert.ok(props[authKey('rmsa')]);
  assert.ok(logs.some(l => l.includes('searchOrderNumbers_ error')));
  code = 200; body = JSON.stringify({ orderNumberList: ['A-1'] }); assert.deepEqual(plain(ctx.searchOrderNumbers_('rmsa', 1, new Date(), new Date())), ['A-1']); assert.equal(authKey('rmsa') in props, false);
  code = 500; ctx.searchOrderNumbers_('rmsa', 1, new Date(), new Date()); assert.equal(authKey('rmsa') in props, false);   // 500 では記録しない
});
t('getOrdersByNumbers_ が 403 を返しても記録され、処理は続く（エラーチャンクはスキップ）', () => {
  world(); ctx.UrlFetchApp = { fetch: () => ({ getResponseCode: () => 403, getContentText: () => '{}' }) };
  assert.deepEqual(plain(ctx.getOrdersByNumbers_('rmsb', ['A-1', 'A-2'])), []); assert.ok(props[authKey('rmsb')]);
});

console.log('状態（getLicenseStatus_）');
t('state: auth_error / expired / warn(0〜14) / ok(15〜) / unknown。banner は ok・unknown 以外', () => {
  world(); const st = (id, today) => plain(ctx.getLicenseStatus_(id, today));
  let s = st('rmsb', '2026-11-30'); assert.deepEqual(s, { expires_at: '2026-12-05', days_left: 5, auth_error_since: '', state: 'warn', banner: true });
  assert.equal(st('rmsb', '2026-12-05').state, 'warn'); assert.equal(st('rmsb', '2026-12-05').days_left, 0); assert.equal(st('rmsb', '2026-12-06').state, 'expired'); assert.equal(st('rmsb', '2026-12-06').banner, true);
  assert.equal(st('rmsb', '2026-11-21').state, 'warn'); assert.equal(st('rmsb', '2026-11-21').days_left, 14); assert.equal(st('rmsb', '2026-11-20').state, 'ok'); assert.equal(st('rmsb', '2026-11-20').banner, false);
  s = st('gone', TODAY); assert.equal(s.state, 'unknown'); assert.equal(s.days_left, null); assert.equal(s.banner, false);
  props[authKey('rmsa')] = '2026-11-29 08:00:00'; s = st('rmsa', TODAY); assert.equal(s.state, 'auth_error'); assert.equal(s.banner, true); assert.equal(s.auth_error_since, '2026-11-29 08:00:00'); assert.equal(s.days_left, 20);
  s = st('gone', TODAY); props[authKey('gone')] = 'x'; assert.equal(st('gone', TODAY).state, 'auth_error');   // 期限不明でも認証エラーなら auth_error
});

console.log('一覧（listLicenseProblems_）');
t('active のうち banner のものだけ。auth_error 先頭 → 残り日数の昇順。license_alerts タブを作らない', () => {
  world(); props[authKey('legacy')] = '2026-11-29 08:00:00';
  const r = plain(ctx.listLicenseProblems_('2026-12-02'));
  // rmsa: 12-20 → 18日 ok / rmsb: 12-05 → 3日 / legacy: auth_error(api_key 12-08 → 6日) / noemail: 12-03 → 1日 / pausedx・setupx は active でない / gone は disabled
  assert.deepEqual(r.map(x => [x.tenant_id, x.cause, x.days_left]), [['legacy', 'auth_error', 6], ['noemail', 'warn', 1], ['rmsb', 'warn', 3]]);
  assert.deepEqual(Object.keys(r[0]).sort(), ['auth_error_since', 'cause', 'days_left', 'expires_at', 'shop_name', 'tenant_id']); assert.equal(r[0].shop_name, '旧店');
  assert.equal(books.MASTER.sheets.license_alerts, undefined);
  assert.deepEqual(plain(ctx.listLicenseProblems_('2026-12-06')).map(x => [x.tenant_id, x.cause]), [['legacy', 'auth_error'], ['noemail', 'expired'], ['rmsb', 'expired'], ['rmsa', 'warn']]);   // rmsa は 12-20 → 14日前で warn
});

console.log('警告メール（processLicenseAlerts_）');
t('active のみ・期限が近い店舗に1通。同じ日に2回走らせても1通。非 active・宛先なしは送らない', () => {
  world(); const r = plain(ctx.processLicenseAlerts_('2026-11-30')).sort((a, b) => a.tenant_id.localeCompare(b.tenant_id));
  assert.deepEqual(r, [{ tenant_id: 'legacy', stage: 'd14' }, { tenant_id: 'rmsb', stage: 'd7' }]);   // rmsb 5日前・legacy 8日前。rmsa は 20日前で対象外、noemail は宛先なし
  assert.equal(mails.length, 2, JSON.stringify(mails.map(m => m.to)));
  assert.ok(!mails.some(m => ['p@shop-p.jp', 's@shop-s.jp', 'g@shop-g.jp', 'a@shop-a.jp'].includes(m.to)));
});
t('（上の続き）期限8日の legacy は d14 が送られている／宛先なしはログのみで記録も送信もしない', () => {
  world(); const r = plain(ctx.processLicenseAlerts_('2026-11-30')).sort((a, b) => a.tenant_id.localeCompare(b.tenant_id));
  assert.deepEqual(r, [{ tenant_id: 'legacy', stage: 'd14' }, { tenant_id: 'rmsb', stage: 'd7' }]);
  assert.deepEqual(mails.map(m => m.to).sort(), ['b@shop-b.jp', 'l@shop-l.jp']);
  assert.ok(logs.some(l => l.includes('宛先なし') && l.includes('noemail')));
  assert.ok(!alertRows().some(x => x[1] === 'noemail') && !alertRows().some(x => ['pausedx', 'setupx', 'gone'].includes(x[1])));
  const n = mails.length; assert.deepEqual(plain(ctx.processLicenseAlerts_('2026-11-30')), []); assert.equal(mails.length, n);   // 同じ日に2回目は送らない
  const hdr = books.MASTER.sheets.license_alerts.rows[0]; assert.deepEqual(hdr, ['id', 'tenant_id', 'episode', 'stage', 'sent_at', 'cause', 'days_left', 'to']);
  const row = alertRows().find(x => x[1] === 'rmsb'); assert.equal(row[2], '2026-12-05'); assert.equal(row[3], 'd7'); assert.equal(row[5], 'warn'); assert.equal(row[6], 5);
});
t('日ごとの進行: d7 → (4日・...) → d3 → d0 → 超過は毎日。同じ段階は二度送らない', () => {
  world(); const stages = [];
  ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'].forEach(d => {
    plain(ctx.processLicenseAlerts_(d)).filter(x => x.tenant_id === 'rmsb').forEach(x => stages.push(d.slice(5) + ':' + x.stage)); });
  assert.deepEqual(stages, ['11-30:d7', '12-02:d3', '12-05:d0', '12-06:over:2026-12-06', '12-07:over:2026-12-07']);
});
t('期限日を更新すると段階がリセットされ、新しい期限に対して最初から送る', () => {
  world(); plain(ctx.processLicenseAlerts_('2026-11-30')); const before = mails.filter(m => m.to === 'b@shop-b.jp').length;
  assert.equal(ctx.setLicenseExpiresAt_('rmsb', '2026-12-06').ok, true);   // 6日前 → d7（新しい episode）
  const r = plain(ctx.processLicenseAlerts_('2026-11-30')).filter(x => x.tenant_id === 'rmsb'); assert.deepEqual(r, [{ tenant_id: 'rmsb', stage: 'd7' }]); assert.equal(mails.filter(m => m.to === 'b@shop-b.jp').length, before + 1);
  assert.deepEqual(alertRows().filter(x => x[1] === 'rmsb').map(x => x[2]), ['2026-12-05', '2026-12-06']);
});
t('Sheets が episode を日付セルに変換していても重複送信しない', () => {
  world(); plain(ctx.processLicenseAlerts_('2026-11-30'));
  alertRows().forEach(() => {}); const sh = books.MASTER.sheets.license_alerts; sh.rows.slice(1).forEach(r => { if (/^\d{4}-\d{2}-\d{2}$/.test(r[2])) r[2] = vm.runInContext("new Date('" + r[2] + "T00:00:00+09:00')", ctx); });   // GAS では同一 realm の Date（vm では ctx 側の Date を使う）
  const n = mails.length; assert.deepEqual(plain(ctx.processLicenseAlerts_('2026-11-30')), []); assert.equal(mails.length, n);
});
t('認証エラーが優先: 初回 → 同日は重ねない → 翌日1通。同じ日に期限メールは重ねず、1店舗1実行で最大1通', () => {
  world(); props[authKey('rmsb')] = '2026-11-29 08:00:00';
  let r = plain(ctx.processLicenseAlerts_('2026-11-30')).filter(x => x.tenant_id === 'rmsb'); assert.deepEqual(r, [{ tenant_id: 'rmsb', stage: 'auth_first' }]);
  const bm = () => mails.filter(m => m.to === 'b@shop-b.jp');
  assert.equal(bm().length, 1); assert.ok(bm()[0].subject.includes('楽天APIの認証に失敗しています'));
  assert.deepEqual(plain(ctx.processLicenseAlerts_('2026-11-30')).filter(x => x.tenant_id === 'rmsb'), []); assert.equal(bm().length, 1);
  r = plain(ctx.processLicenseAlerts_('2026-12-01')).filter(x => x.tenant_id === 'rmsb'); assert.deepEqual(r, [{ tenant_id: 'rmsb', stage: 'auth:2026-12-01' }]); assert.equal(bm().length, 2);
  assert.ok(alertRows().some(x => x[1] === 'rmsb' && x[3] === 'auth:2026-11-30' && x[7] === 'covered'));
  // 復旧 → 再発すると別 episode になり auth_first からやり直す
  ctx.noteRmsAuthResult_('rmsb', 200); props[authKey('rmsb')] = '2026-12-02 09:00:00';
  assert.deepEqual(plain(ctx.processLicenseAlerts_('2026-12-02')).filter(x => x.tenant_id === 'rmsb'), [{ tenant_id: 'rmsb', stage: 'auth_first' }]);
});
t('件名は必ず【要対応】ステップ侍：で始まり、4種類の文言になる。本文に対処手順があり、秘密値・キーは含まない', () => {
  world(); const subj = {};
  const grab = (today, id) => { mails.length = 0; ctx.processLicenseAlerts_(today); return mails.find(m => m.to === id); };
  subj.near = grab('2026-11-30', 'b@shop-b.jp');   // 5日前
  world(); subj.d0 = grab('2026-12-05', 'b@shop-b.jp');
  world(); subj.over = grab('2026-12-08', 'b@shop-b.jp');
  world(); props[authKey('rmsb')] = '2026-11-29 08:00:00'; subj.auth = grab('2026-11-30', 'b@shop-b.jp');
  assert.ok(subj.near.subject.includes('楽天APIのライセンスキーの有効期限まであと5日です（店B）'));
  assert.ok(subj.d0.subject.includes('楽天APIのライセンスキーは本日が有効期限です（店B）'));
  assert.ok(subj.over.subject.includes('楽天APIのライセンスキーの有効期限が切れています（店B）'));
  assert.ok(subj.auth.subject.includes('楽天APIの認証に失敗しています（店B）'));
  Object.keys(subj).forEach(k => {
    const m = subj[k]; assert.ok(m.subject.startsWith('【要対応】ステップ侍：'), k);
    assert.ok(m.body.startsWith('店B 様'), k);
    assert.ok(m.body.includes('受注の取り込みとフォローメール・レビューお礼メールが止まります'), k);
    ['店舗様向け情報・サービス', 'WEB APIサービス', 'licenseKey を再発行', '接続テストして更新', '楽天APIキーの期限', '返信'].forEach(w => assert.ok(m.body.includes(w), k + ':' + w));
    assert.ok(!/SECRET-|LICENSEKEY-|CT-B|ESA |SS-NEW|LK-NEW/.test(m.subject + m.body), k + ' に秘密値らしき文字列');
  });
  assert.ok(subj.near.body.includes('2026-12-05') && subj.near.body.includes('あと5日')); assert.ok(subj.over.body.includes('3日経過')); assert.ok(subj.auth.body.includes('2026-11-29 08:00:00'));
});
t('送信に失敗した店舗は記録されず、他店は処理される（次回再試行）', () => {
  world(); mailFail = to => to === 'b@shop-b.jp';
  const r = plain(ctx.processLicenseAlerts_('2026-11-30')); assert.deepEqual(r, [{ tenant_id: 'legacy', stage: 'd14' }]);
  assert.ok(!alertRows().some(x => x[1] === 'rmsb')); assert.ok(logs.some(l => l.includes('processLicenseAlerts_ error [rmsb]')));
  mailFail = null; assert.deepEqual(plain(ctx.processLicenseAlerts_('2026-11-30')), [{ tenant_id: 'rmsb', stage: 'd7' }]);
});
t('runLicenseCheck: checkLicenseExpiry の後に processLicenseAlerts_ を呼び、例外でも止まらない', () => {
  const main = load('main.gs'); assert.ok(/checkLicenseExpiry\(\);\s*try \{ processLicenseAlerts_\(\); \} catch \(e\)/.test(main));
});

console.log('店舗 API / 管理 API');
const call = (token, action, payload) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token, action, payload }) } }).getContent());
t('get_license_status / set_license_expiry: tenantId はトークンから解決（payload の tenant_id は無視）', () => {
  world(); const tk = ctx.issueTenantToken_('rmsa'); const bBefore = JSON.stringify(secretsRef.rows.find(r => r[0] === 'rmsb'));
  let g = call(tk, 'get_license_status', { tenant_id: 'rmsb' }); assert.equal(g.ok, true); assert.equal(g.expires_at, '2026-12-20'); assert.ok('banner' in g && 'state' in g && 'days_left' in g && 'auth_error_since' in g);
  const s = call(tk, 'set_license_expiry', { tenant_id: 'rmsb', license_expires_at: '2027-04-30' }); assert.deepEqual(s, { ok: true, license_expires_at: '2027-04-30' });
  assert.equal(meta('rmsa').license_expires_at, '2027-04-30'); assert.equal(JSON.stringify(secretsRef.rows.find(r => r[0] === 'rmsb')), bBefore, '他店は不変');
  assert.deepEqual(call(tk, 'set_license_expiry', { license_expires_at: '2026-02-30' }), { ok: false, error: 'invalid_date' });
  assert.equal(call(tk, 'set_license_expiry', {}).ok, true); assert.equal(meta('rmsa').license_expires_at, '');   // 未指定＝削除
  assert.equal(call('bogus', 'get_license_status', {}).error, 'unauthorized'); assert.equal(call('bogus', 'set_license_expiry', { license_expires_at: '2027-01-01' }).error, 'unauthorized');
});
t('list_license_problems: 管理者トークンのみ（店舗トークンは unauthorized）', () => {
  world(); props[authKey('legacy')] = '2026-11-29 08:00:00';
  assert.equal(call('bogus', 'list_license_problems', {}).error, 'unauthorized'); assert.equal(call(ctx.issueTenantToken_('rmsa'), 'list_license_problems', {}).error, 'unauthorized');
  const r = call(props.ADMIN_TOKEN, 'list_license_problems', {}); assert.equal(r.ok, true); assert.ok(r.problems.some(p => p.tenant_id === 'legacy' && p.cause === 'auth_error'));
  assert.ok(vm.runInContext('ADMIN_ACTIONS_', ctx).includes('list_license_problems'));
});

console.log('キー更新（updateCredentials_）');
t('license_expiry を入れると meta.license_expires_at も同じ値になり、認証エラー記録が消える', () => {
  world(); let saved = null;
  vm.runInContext(`testRmsCredentials_ = () => ({ ok: true, http_code: 200, rms_message: '' }); getTenantSecret_ = () => ({ secret: { sid: '240364' }, meta: { sid: '240364' } }); putTenantSecret_ = (t, k, s, m) => { __saved = { t, k, s, m }; };`, ctx);
  ctx.__saved = null; props[authKey('rmsa')] = '2026-11-29 08:00:00'; setMeta('rmsa', { sid: '240364', expiry: '2026-12-20', license_expires_at: '2026-12-01' });
  const r = plain(ctx.updateCredentials_('rmsa', { service_secret: 'SS-NEW', license_key: 'LK-NEW', license_expiry: '2027-11-30' }));
  assert.deepEqual(r, { ok: true, expiry: '2027-11-30' }); saved = ctx.__saved;
  assert.equal(saved.m.expiry, '2027-11-30'); assert.equal(saved.m.license_expires_at, '2027-11-30'); assert.equal(authKey('rmsa') in props, false);
  assert.ok(!JSON.stringify(saved.m).includes('LK-NEW') && !JSON.stringify(saved.m).includes('SS-NEW'), 'meta に秘密値を入れない');
});
t('接続テスト失敗なら保存せず、認証エラー記録も消さない', () => {
  world(); vm.runInContext(`testRmsCredentials_ = () => ({ ok: false, http_code: 401, rms_message: 'E' }); putTenantSecret_ = () => { throw new Error('保存してはいけない'); };`, ctx);
  props[authKey('rmsa')] = '2026-11-29 08:00:00';
  const r = plain(ctx.updateCredentials_('rmsa', { service_secret: 'a', license_key: 'b', license_expiry: '2027-11-30' })); assert.equal(r.error, 'rms_auth_failed'); assert.equal(props[authKey('rmsa')], '2026-11-29 08:00:00');
});
t('license_expiry 未入力のキー更新でも認証エラー記録は消え、meta.license_expires_at は触らない', () => {
  world(); vm.runInContext(`testRmsCredentials_ = () => ({ ok: true }); getTenantSecret_ = () => ({ secret: {}, meta: { sid: '240364' } }); putTenantSecret_ = (t, k, s, m) => { __saved = { m }; };`, ctx);
  ctx.__saved = null; props[authKey('rmsa')] = 'x'; const r = ctx.updateCredentials_('rmsa', { service_secret: 'a', license_key: 'b' }); assert.equal(r.ok, true);
  assert.equal('license_expires_at' in ctx.__saved.m, false); assert.equal(authKey('rmsa') in props, false);
});

console.log('監査関数 auditParityStatus（読み取り専用）');
t('テナントごとの状況を PARITY_JSON として1回出力。disabled はシートを開かない。書き込み・メール・外部通信なし', () => {
  world(); const sh = books.SS_RMSA.sheets;
  sh.settings = mkSettings({ dry_run: 'false', go_live_date: '2026-08-22', review_thanks_since: '2026-09-07', review_tier_count: '2', review_tier_b1: '3', last_review_sync_at: '2026-11-29 21:00:00', ext_version: '1.1.0', ext_status: 'ok' });
  const sends = new Sheet([['send_id', 'order_number', 'buyer_key', 'type', 'sent_at', 'template_id', 'result']]);
  const day = n => Utilities.formatDate(new Date(Date.now() - n * 86400000), 'Asia/Tokyo', 'yyyy-MM-dd') + ' 10:00:00';
  [['follow', day(1), 'sent'], ['follow', day(2), 'sent'], ['follow', day(3), 'error: x'], ['follow', day(30), 'sent'], ['review_thanks', day(1), 'sent'], ['review_thanks', day(0), 'error: bridge'],
   ['review_thanks_test_abcd1234', day(1), 'sent'], ['follow_test_xx', day(1), 'sent'], ['coupon', day(1), 'sent']].forEach((x, i) => sends.appendRow(['s' + i, 'O' + i, '', x[0], x[1], '', x[2]]));
  sh.sends = sends;
  const snap = JSON.stringify(Object.keys(books).map(k => Object.keys(books[k].sheets).map(n => books[k].sheets[n].rows)));
  const nMails = mails.length; ctx.UrlFetchApp = { fetch: () => { throw new Error('外部通信してはいけない'); } }; logs.length = 0;
  const out = ctx.auditParityStatus();
  assert.equal(JSON.stringify(Object.keys(books).map(k => Object.keys(books[k].sheets).map(n => books[k].sheets[n].rows))), snap, '書き込みなし'); assert.equal(mails.length, nMails);
  const logged = logs.filter(l => l.startsWith('PARITY_JSON_BEGIN')); assert.equal(logged.length, 1); assert.ok(logged[0].endsWith('\nPARITY_JSON_END'));
  const parsed = JSON.parse(logged[0].split('\n')[1]); assert.deepEqual(parsed, plain(out));
  assert.equal(out.errors.length, 0, JSON.stringify(out.errors));
  const a = out.tenants.find(x => x.tenant_id === 'rmsa');
  assert.deepEqual(plain(a), { tenant_id: 'rmsa', status: 'active', billing: { plan: 'standard', billing_status: 'active', trial_end: '' }, ext_version: '1.1.0', ext_status: 'ok', last_review_sync_at: '2026-11-29 21:00:00',
    dry_run: 'false', go_live_date: '2026-08-22', review_thanks_since: '2026-09-07', review_mode: 'tiers', license_expires_at: '2026-12-20', follow_sent: 2, follow_failed: 1, review_thanks_sent: 1, review_thanks_failed: 1 });
  assert.deepEqual(plain(out.tenants.find(x => x.tenant_id === 'gone')), { tenant_id: 'gone', status: 'disabled' });
  const b = out.tenants.find(x => x.tenant_id === 'rmsb'); assert.equal(b.review_mode, 'unconfigured'); assert.equal(b.review_thanks_since, '(missing)'); assert.equal(b.license_expires_at, '2026-12-05'); assert.equal(b.follow_sent, 0);
  assert.ok(!/SECRET|LICENSEKEY|@shop|CT-/.test(logged[0]), '個人情報・秘密値を含まない');
});
t('テナント単位の失敗は errors に短く入り、他のテナントは出力される', () => {
  world(); books.SS_LEG = undefined; delete books.SS_LEG; logs.length = 0;
  const out = ctx.auditParityStatus(); assert.ok(out.errors.some(e => e.startsWith('legacy:'))); assert.ok(out.errors.every(e => e.length < 140));
  assert.ok(out.tenants.some(x => x.tenant_id === 'rmsa')); assert.ok(!out.tenants.some(x => x.tenant_id === 'legacy'));
});
t('tenant_secrets タブが無くてもタブを作らず（license_expires_at は空）、エラーにもしない', () => {
  world(); delete books.MASTER.sheets.tenant_secrets; const out = ctx.auditParityStatus();
  assert.equal(books.MASTER.sheets.tenant_secrets, undefined); assert.equal(out.tenants.find(x => x.tenant_id === 'rmsa').license_expires_at, '');
});

console.log('画面（静的チェック）');
t('storecommon.js: 帯 ss-license-banner（role=alert・ss-sync-banner と同クラス）・文言・リンク。textContent だけで組み立てる', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'webui', 'storecommon.js'), 'utf8');
  ['ss-license-banner', "get_license_status", '楽天APIの認証に失敗しています。受注の取り込みが止まっています。', '楽天APIのライセンスキーの有効期限が切れています。', 'の有効期限まであと', 'settings.html#license', '対処方法を見る', "setAttribute('role', 'alert')"].forEach(w => assert.ok(js.includes(w), w));
  assert.ok(!/innerHTML/.test(js));
});
t('settings.html / settings.js: タブ license・#license で開く・date 入力・保存で set_license_expiry', () => {
  const h = fs.readFileSync(path.join(__dirname, '..', 'webui', 'settings.html'), 'utf8'), j = fs.readFileSync(path.join(__dirname, '..', 'webui', 'settings.js'), 'utf8');
  assert.ok(h.includes('data-tab="license"') && h.includes('id="tab-license"') && h.includes('type="date"') && h.includes('RMS の「WEB APIサービス」'));
  assert.ok(j.includes("location.hash === '#license'") && j.includes('set_license_expiry') && j.includes('get_license_status')); assert.ok(!/innerHTML/.test(j));
});
t('admin.html / admin.js: list_license_problems の表（textContent で描画）', () => {
  const h = fs.readFileSync(path.join(__dirname, '..', 'webui', 'admin.html'), 'utf8'), j = fs.readFileSync(path.join(__dirname, '..', 'webui', 'admin.js'), 'utf8');
  assert.ok(h.includes('license-problems-table') && h.includes('残り日数')); assert.ok(j.includes("callApi('list_license_problems')") && /loadSyncProblems\(\); loadLicenseProblems\(\)/.test(j));
  const fn = j.slice(j.indexOf('async function loadLicenseProblems'), j.indexOf('async function reloadTenants')); assert.ok(!/innerHTML/.test(fn));
});

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
