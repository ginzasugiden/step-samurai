// node tests/phase4_tests.js — PHASE 4: LINE連携（Webhook・連携コード・フォローLINE・クーポンLINE・設定API・規約 v1.4）。
// すべて架空データ。UrlFetchApp はモック（api.line.me を実際には呼ばない）。購入者・友だちへの実送信は一切ない。PHP はこの PC に無いので静的検査のみ。
// 最重要: settings.line_enabled が 'true' と厳密一致でないテナントでは、LINE の秘密・line_* の設定がシートにあっても、LINE 関連の処理が一切走らず、
//         メール・sends・一覧・分析が「LINE 設定なし」と完全に同じになる。
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm'), crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'gas', 'src');
const load = f => fs.readFileSync(path.join(SRC, f), 'utf8').split('\r\n').join('\n');

// ---- 架空の秘密（これらの文字列が応答・ログ・シートの平文に出ないことを検査する） ----
const TOKEN = 'FAKETOKEN' + 'x'.repeat(70);                 // 79 文字・ASCII 可視
const SECRET = 'deadbeefdeadbeefdeadbeefdeadbeef';          // 16進32
const BRIDGE = 'bridge-' + 'b'.repeat(40);
const BOT_USER = 'U' + 'f'.repeat(32);
const BASIC = '@shop123';

const toSigned = b => (b > 127 ? b - 256 : b);
let props = { TENANT_MASTER_SHEET_ID: 'MASTER', DRY_RUN: 'false', ADMIN_EMAIL: 'admin@example.jp', ADMIN_TOKEN: 'adm-' + 'x'.repeat(40), SECRETS_KEY: crypto.randomBytes(32).toString('base64'),
  BRIDGE_TOKEN: BRIDGE, LINE_WEBHOOK_BASE_URL: 'https://example.jp/step-samurai/' };
const PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; }, getProperties: () => Object.assign({}, props) }) };
const cacheStore = {};
const CacheService = { getScriptCache: () => ({ get: k => (k in cacheStore ? cacheStore[k] : null), put: (k, v) => { cacheStore[k] = String(v); }, remove: k => { delete cacheStore[k]; } }) };
const pad = n => String(n).padStart(2, '0');
const jst = d => new Date(d.getTime() + 9 * 3600e3);
const Utilities = {
  computeDigest: (a, str) => [...crypto.createHash('sha256').update(str, 'utf8').digest()].map(toSigned), DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 },
  base64Encode: x => (typeof x === 'string' ? Buffer.from(x, 'utf8') : Buffer.from(x.map(b => b & 255))).toString('base64'),
  base64Decode: b64 => [...Buffer.from(b64, 'base64')].map(toSigned),
  computeHmacSha256Signature: (data, key) => [...crypto.createHmac('sha256', Buffer.from(key.map(b => b & 255))).update(Buffer.from(data.map(b => b & 255))).digest()].map(toSigned),
  newBlob: x => typeof x === 'string' ? { getBytes: () => [...Buffer.from(x, 'utf8')].map(toSigned) } : { getDataAsString: () => Buffer.from(x.map(b => b & 255)).toString('utf8') },
  getUuid: () => crypto.randomUUID(),
  formatDate: (d, tz, fmt) => { const j = jst(d); const date = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`, time = `${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`;
    if (fmt === 'yyyy-MM-dd') return date; if (fmt === 'yyyy/MM/dd') return date.replace(/-/g, '/'); if (fmt === 'yyyy-MM-dd HH:mm') return `${date} ${time.slice(0, 5)}`; if (fmt.includes("'T'")) return `${date}T${time}+09:00`; return `${date} ${time}`; },
};
const logs = []; const Logger = { log: m => logs.push(String(m)) };
let lockOk = true;
const LockService = { getScriptLock: () => ({ tryLock: () => lockOk, releaseLock: () => {} }) };
const MailApp = { sendEmail: () => {} };
class Sheet {
  constructor(rows) { this.rows = rows.map(r => r.slice()); }
  getLastColumn() { return Math.max(1, ...this.rows.map(r => r.length)); }
  getLastRow() { return this.rows.length; }
  getDataRange() { const s = this; return { getValues: () => s.rows.map(r => { const c = r.slice(); while (c.length < s.getLastColumn()) c.push(''); return c; }) }; }
  getRange(r, c, nr = 1, nc = 1) { const s = this; return {
    getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => (s.rows[r - 1 + i] || [])[c - 1 + j] ?? '')),
    setValues: v => v.forEach((row, i) => { while (s.rows.length < r + i) s.rows.push([]); row.forEach((x, j) => { s.rows[r - 1 + i][c - 1 + j] = x; }); }),
    setValue: v => { while (s.rows.length < r) s.rows.push([]); s.rows[r - 1][c - 1] = v; } }; }
  appendRow(r) { this.rows.push(r.slice()); }
  deleteRow(i) { this.rows.splice(i - 1, 1); }
}
const touched = [];   // line_* タブへの getSheetByName / insertSheet の記録（"book:name"）
class SS {
  constructor(sheets, id) { this.sheets = sheets; this.id = id; }
  getSheetByName(n) { if (/^line_/.test(n)) touched.push(this.id + ':' + n); return this.sheets[n] || null; }
  insertSheet(n) { if (/^line_/.test(n)) touched.push(this.id + ':' + n); return (this.sheets[n] = new Sheet([])); }
  getSpreadsheetTimeZone() { return 'Asia/Tokyo'; }
}

const master = new Sheet([['tenant_id', 'shop_name', 'spreadsheet_id', 'status', 'shop_email', 'cc_email', 'plan', 'billing_provider', 'billing_status', 'trial_start', 'trial_end']]);
const books = { MASTER: new SS({ tenants: master, billing_events: new Sheet([['event_id', 'fincode_event_id', 'tenant_id', 'source', 'event_type', 'from_status', 'to_status', 'note', 'at']]),
  tenant_auth: new Sheet([['tenant_id', 'token_hash', 'issued_at', 'status', 'kind', 'expires_at', 'salt', 'last_used_at']]) }, 'MASTER') };
const SpreadsheetApp = { openById: id => { if (!books[id]) throw new Error('no book ' + id); return books[id]; } };

// ---- UrlFetchApp モック（LINE API のみ許す。呼び出しをすべて記録。実ネットワークには出ない） ----
let fetchCalls = [];
let lineApi = null;
const resetLineApi = () => { lineApi = { info: { status: 200, body: { userId: BOT_USER, basicId: BASIC, displayName: 'テスト店' } }, push: [], pushDefault: { status: 200, body: '{}' } }; };
resetLineApi();
const UrlFetchApp = { fetch: (url, o) => {
  fetchCalls.push({ url, o });
  if (url === 'https://api.line.me/v2/bot/info') return { getResponseCode: () => lineApi.info.status, getContentText: () => JSON.stringify(lineApi.info.body) };
  if (url === 'https://api.line.me/v2/bot/message/push') { const r = lineApi.push.length ? lineApi.push.shift() : lineApi.pushDefault; if (r.throw) throw new Error('network down ' + TOKEN); return { getResponseCode: () => r.status, getContentText: () => r.body }; }
  throw new Error('unexpected fetch ' + url);
} };
const lineCalls = () => fetchCalls.filter(c => /api\.line\.me/.test(c.url));
const pushes = () => fetchCalls.filter(c => c.url.endsWith('/message/push')).map(c => JSON.parse(c.o.payload));

const ctx = { PropertiesService, CacheService, Utilities, Logger, SpreadsheetApp, LockService, MailApp, UrlFetchApp, console, isDryRun_: () => false };
vm.createContext(ctx);
['crypto_store.gs', 'auth.gs', 'tenant.gs', 'config.gs', 'billing.gs', 'onboarding.gs', 'reviews_import.gs', 'tracking.gs', 'mailer.gs', 'review_thanks.gs', 'review_tiers.gs', 'line.gs',
  'order_list.gs', 'analytics_agg.gs', 'analytics_query.gs', 'coupon_engine.gs', 'rakuten_api.gs', 'coupon_issue.gs', 'sync_alerts.gs', 'license_alerts.gs', 'reviews_ext.gs', 'admin_api.gs', 'webapp.gs']
  .forEach(f => vm.runInContext(load(f), ctx, { filename: f }));
vm.runInContext(`ContentService = { createTextOutput: s => ({ _s: s, setMimeType() { return this; }, getContent() { return this._s; } }), MimeType: { JSON: 1, TEXT: 2 } };`, ctx);
const sentMails = [];
ctx.__failSend = false;
vm.runInContext(`
  function termsNowIso_() { return '2026-11-30T12:00:00+09:00'; }
  getRmsCredentials = (t) => ({ shop_name: 'ショップ', from_email: 'shop@shop.jp', from_name: 'x', reply_to: '', cc_email: '', shop_signature: '署名' });
  sendViaBridge_ = (tenantId, to, fromEmail, fromName, subject, body) => { if (__failSend) throw new Error('smtp down'); __sent.push({ to, subject, body }); return { ok: true }; };
`, ctx); ctx.__sent = sentMails;

// getTenantSecret_ のスパイ（kind 'line' の復号を数える）
const secretReads = [];
{ const orig = ctx.getTenantSecret_; ctx.getTenantSecret_ = function (tid, kind) { secretReads.push(tid + ':' + kind); return orig.apply(this, arguments); }; }

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const clear = () => Object.keys(cacheStore).forEach(k => delete cacheStore[k]);
const plain = o => JSON.parse(JSON.stringify(o));
const call = (token, action, payload) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ token, action, payload }) } }).getContent());
const post = (action, payload) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action, payload }) } }).getContent());
const reset = () => { fetchCalls = []; sentMails.length = 0; ctx.__failSend = false; lockOk = true; resetLineApi(); touched.length = 0; secretReads.length = 0; };
const agree = (tid, v) => ctx.appendBillingEvent_(tid, 'store_ui', 'terms_agreed', '', '', `terms_version=${v};terms_agreed_at=x`);
const ago = n => jst(new Date(Date.now() - n * 86400000)).toISOString().slice(0, 10);
const todayJst = () => ago(0);
const G = name => vm.runInContext(name, ctx);
const uid = n => 'U' + n.toString(16).padStart(32, '0');
const strip = rows => rows.map(r => [r[1], r[2], r[3], r[5], r[6]]);   // send_id と sent_at を除く（order_number, buyer_key, type, template_id, result）

// ---- 店舗フィクスチャ ----
const ORD_HDR = ['order_number', 'order_date', 'buyer_key', 'masked_email', 'buyer_name', 'item_code', 'item_name', 'amount', 'purchase_count', 'prefecture', 'ship_date', 'status', 'review_linked'];
const SEND_HDR = ['send_id', 'order_number', 'buyer_key', 'type', 'sent_at', 'template_id', 'result'];
const REV_HDR = ['review_id', 'order_number', 'buyer_key', 'item_code', 'rating', 'posted_at', 'body', 'deleted_at'];
const FOLLOW_SUBJECT = '件名 {{shop_name}} {{line_link_url}}';
const FOLLOW_BODY = 'こんにちは {{buyer_name}} 様\nLINEで連携: {{line_link_url}}\nレビュー: {{review_url}}\n{{shop_signature}}';
const THANKS_BODY = '{{buyer_name}} 様\nクーポン: {{coupon_url}}\n---\n{{shop_signature}}';
let shopSeq = 0;
/** o: { orders:[{n, bk, ship, pre}], settings:{...}, billing, status, line:{...}|false, tpl:{subject,body}, reviews:true, thanksUrl } */
function mkShop(o) {
  o = o || {}; const tid = 'p4shop' + (++shopSeq), sid = 'SS_' + tid;
  master.rows.push([tid, tid, sid, o.status || 'active', tid + '@shop.jp', '', 'standard', 'manual', o.billing || 'active', '', '']);
  const base = { follow_days_after_ship: '5', go_live_date: '2026-01-01', dry_run: 'false', exclude_orders: '', review_thanks_since: '2026-01-01', review_tier_count: '1',
    tier1_enabled: 'true', tier1_subject: '礼 {{shop_name}} {{line_link_url}}', tier1_body: THANKS_BODY + '\nLINE: {{line_link_url}}', tier1_coupon_url: o.thanksUrl === undefined ? 'https://coupon.rakuten.co.jp/registered?c=1' : o.thanksUrl };
  const st = Object.assign({}, base, o.settings || {});
  const settings = new Sheet([['key', 'value', 'description', 'editable_by_tenant']].concat(Object.keys(st).map(k => [k, st[k], '', 'FALSE'])));
  const tpl = o.tpl || { subject: FOLLOW_SUBJECT, body: FOLLOW_BODY };
  const templates = new Sheet([['template_id', 'subject', 'body', 'updated_at'], ['follow_v1', tpl.subject, tpl.body, ''], ['review_thanks_v1', '礼', '本文', '']]);
  const ords = (o.orders || [{ n: 'A1' }]).map(x => (typeof x === 'string' ? { n: x } : x));
  const orders = new Sheet([ORD_HDR].concat(ords.map(x => [x.n, ago(8), x.bk || 'bk-' + x.n, x.n + '@pc.fw.rakuten.ne.jp', '氏名' + x.n, 'ITEM-A', '商品', 3000, 1, '東京都', x.ship || ago(6), 'shipped', ''])));
  const sends = new Sheet([SEND_HDR].concat(ords.filter(x => x.pre).map(x => ['pre-' + x.n, x.n, x.bk || 'bk-' + x.n, 'follow', ago(3) + ' 10:00:00', 'follow_v1', 'sent'])));
  const reviews = new Sheet([REV_HDR].concat(o.reviews === false ? [] : ords.filter(x => !x.noReview).map((x, i) => ['R' + i, x.n, 'b', '', x.rating || 5, ago(1), '本文', ''])));
  books[sid] = new SS({ settings, templates, orders, sends, reviews }, sid);
  clear();
  const sh = { tid, sid, book: books[sid], sheets: books[sid].sheets, settingsSheet: settings,
    sendRows: () => sends.rows.slice(1),
    lineRows: name => { const s = books[sid].sheets[name]; return s ? s.rows.slice(1) : null; },
    lineTabs: () => Object.keys(books[sid].sheets).filter(k => /^line_/.test(k)),
    setting: (k, v) => { const r = settings.rows.find(x => x[0] === k); if (r) r[1] = v; else settings.rows.push([k, v, '', 'FALSE']); const c = CacheService.getScriptCache(); c.remove('settings__' + tid); },
    setBilling: s => { master.rows.find(r => r[0] === tid)[8] = s; } };
  if (o.line !== false && o.line) sh.lineOn(o.line);
  return sh;
}
// LINE を有効にする（秘密を登録し、設定を入れる）。opts.enabled で line_enabled の値を変えられる（既定 'true'）
function lineOnFn(sh, opts) {
  opts = opts || {};
  ctx.putTenantSecret_(sh.tid, 'line', { channel_access_token: TOKEN, channel_secret: SECRET }, { basic_id: BASIC, bot_user_id: opts.noBot ? '' : BOT_USER, updated_by: 'test' });
  const kv = Object.assign({ line_enabled: 'true', line_follow_mode: 'both', line_follow_text: 'LINE: {{buyer_name}} 様 {{shop_name}} {{ship_date}} {{review_url}} {{order_history_url}}',
    line_thanks_enabled: 'true', line_thanks_text: 'お礼 {{buyer_name}} ★{{rating}}\n{{coupon_url}}\n期限 {{coupon_valid_until}}', line_greeting_text: 'ようこそ {{shop_name}}', line_friend_coupon_url: '' },
    opts.enabled === undefined ? {} : { line_enabled: opts.enabled }, opts.kv || {});
  Object.keys(kv).forEach(k => sh.setting(k, kv[k]));
  return sh;
}
const mkLine = (o) => { const sh = mkShop(Object.assign({}, o)); sh.lineOn = opts => lineOnFn(sh, opts); lineOnFn(sh, o && o.lineOpts); return sh; };
// mkShop が sh.lineOn を参照するため、通常の店舗にも付ける
const mkPlain = o => { const sh = mkShop(Object.assign({}, o, { line: false })); sh.lineOn = opts => lineOnFn(sh, opts); return sh; };
/** 注文 on を LINE ユーザー userId に連携させる（コード発行 → 連携。実際の連携手順と同じ） */
function link(sh, on, userId) { const code = ctx.getOrCreateLineLinkCode_(sh.tid, on); assert.ok(/^[0-9a-f]{32}$/.test(code), 'コードが発行される: ' + on); const r = plain(ctx.redeemLineLinkCode_(sh.tid, userId, code)); assert.equal(r.ok, true); return code; }
const webhook = (sh, events, extra) => plain(ctx.handleLineWebhook_(Object.assign({ bridge_token: BRIDGE, tenant_id: sh.tid, destination: BOT_USER, events }, extra || {})));
let evSeq = 0;
const evFollow = u => ({ type: 'follow', webhookEventId: 'E' + (++evSeq), source: { type: 'user', userId: u } });
const evUnfollow = u => ({ type: 'unfollow', webhookEventId: 'E' + (++evSeq), source: { type: 'user', userId: u } });
const evText = (u, text) => ({ type: 'message', webhookEventId: 'E' + (++evSeq), source: { type: 'user', userId: u }, message: { type: 'text', id: '1', text } });

// =====================================================================
console.log('署名検証（PHP と同じ計算の参照実装 ＋ lolipop/line_webhook.php の静的検査）');
const lineSign = (raw, secret) => crypto.createHmac('sha256', secret).update(raw).digest('base64');   // base64( HMAC-SHA256( 生ボディ, チャネルシークレット ) )
const lineVerify = (raw, sig, secret) => { if (!sig) return false; const e = Buffer.from(lineSign(raw, secret)), s = Buffer.from(String(sig)); return e.length === s.length && crypto.timingSafeEqual(e, s); };
const RAW = Buffer.from('{"destination":"Uxxxxxxxx","events":[{"type":"message","message":{"type":"text","text":"連携コード:abc"}}]}', 'utf8');
t('正しい署名は通る（HMAC-SHA256 → Base64）。Base64 は 44 文字', () => { const s = lineSign(RAW, SECRET); assert.equal(s.length, 44); assert.equal(lineVerify(RAW, s, SECRET), true); });
t('ボディが1バイト違うと通らない', () => { const s = lineSign(RAW, SECRET); const b = Buffer.from(RAW); b[b.length - 3] ^= 1; assert.equal(lineVerify(b, s, SECRET), false); });
t('別のシークレットでは通らない', () => { assert.equal(lineVerify(RAW, lineSign(RAW, SECRET), 'cafebabecafebabecafebabecafebabe'), false); });
t('署名ヘッダが空なら通らない', () => { assert.equal(lineVerify(RAW, '', SECRET), false); assert.equal(lineVerify(RAW, undefined, SECRET), false); });
t('署名は文字列化したボディではなく生バイト列で計算する（UTF-8 の日本語を含んでも同じ）', () => { assert.equal(lineSign(RAW, SECRET), lineSign(RAW.toString('utf8'), SECRET)); });
const PHP = fs.readFileSync(path.join(ROOT, 'lolipop', 'line_webhook.php'), 'utf8');
const PHP_CODE = PHP.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(l => !/^\s*(\/\/|#)/.test(l)).join('\n');
t('PHP: hash_hmac(\'sha256\', $raw, $secret, true) → base64_encode → hash_equals で比較する', () => {
  assert.ok(/base64_encode\(hash_hmac\('sha256',\s*\$raw,\s*\$secret,\s*true\)\)/.test(PHP_CODE), '第4引数 true（バイナリ）');
  assert.ok(/hash_equals\(\$expected,\s*\$sig\)/.test(PHP_CODE)); assert.ok(!/\$expected\s*={1,3}\s*\$sig|\$sig\s*={1,3}\s*\$expected/.test(PHP_CODE), '通常の比較演算子は使わない'); });
t('PHP: 署名は php://input の生ボディと HTTP_X_LINE_SIGNATURE から取る（json_decode 前のボディで検証）', () => {
  assert.ok(/file_get_contents\('php:\/\/input'\)/.test(PHP_CODE)); assert.ok(/\$_SERVER\['HTTP_X_LINE_SIGNATURE'\]/.test(PHP_CODE));
  assert.ok(PHP_CODE.indexOf('hash_hmac') < PHP_CODE.indexOf('json_decode($raw'), '検証してからデコードする'); });
t('PHP: tenant_id の正規表現・405/400/401/503 の分岐', () => {
  assert.ok(PHP_CODE.includes("'/^[a-z0-9][a-z0-9_-]{2,29}$/'")); assert.ok(/\$_GET\['t'\]/.test(PHP_CODE));
  ['405', '400', '401', '503'].forEach(c => assert.ok(new RegExp('http_response_code\\(' + c + '\\)').test(PHP_CODE), c));
  assert.ok(/REQUEST_METHOD'\]\s*!==\s*'POST'\)\s*\{\s*http_response_code\(405\)/.test(PHP_CODE), 'POST 以外は先頭で 405');
  assert.ok(/empty\(\$config\['gas_webapp_url'\]\)[\s\S]{0,80}empty\(\$config\['gas_bridge_token'\]\)/.test(PHP_CODE), '設定不足は 503（fail-closed）'); });
t('PHP: ログ呼び出しにボディ・署名・シークレットを含めない／デバッグ出力関数を使わない', () => {
  const calls = PHP_CODE.match(/lw_log\([^;]*\);/g) || []; assert.ok(calls.length >= 6, 'ログ呼び出しがある: ' + calls.length);
  calls.forEach(c => assert.ok(!/\$raw|\$secret|\$sig\b|\$body|\$expected|\$j\['channel_secret'\]|php:\/\/input/.test(c), c));
  assert.ok(!/\b(var_dump|print_r|error_log|var_export\(\$raw|echo\s+\$)/.test(PHP_CODE.replace(/var_export\(\$data, true\)/, '')), 'var_export は キャッシュ書き出し（$data）だけ'); });
t('PHP: 不一致時にキャッシュを捨てて GAS から1回だけ取り直して再検証（bad_signature のログは tenant だけ）', () => {
  assert.ok(/lw_cache_drop\(\$cacheDir, \$tenant\);\s*\$secret = lw_fetch_secret/.test(PHP_CODE)); assert.equal((PHP_CODE.match(/lw_fetch_secret\(\$config/g) || []).length, 3, '定義＋初回＋再取得');
  assert.ok(PHP_CODE.includes("'rejected: bad_signature tenant=' . $tenant")); });
t('PHP: キャッシュは 0700 ディレクトリ・0600 ファイル・.htaccess（Deny from all / Require all denied）・有効 600 秒', () => {
  assert.ok(PHP_CODE.includes('0700') && PHP_CODE.includes('0600')); assert.ok(PHP_CODE.includes('Deny from all') && PHP_CODE.includes('Require all denied') && PHP_CODE.includes('.htaccess'));
  assert.ok(/time\(\) \+ 600/.test(PHP_CODE)); assert.ok(/'<\?php return ' \. var_export\(\$data, true\)/.test(PHP_CODE)); assert.ok(PHP_CODE.includes("'/' . $tenant . '.php'")); });
t('PHP: 署名OKなら先に 200 を返して接続を閉じ（fastcgi_finish_request）、その後で GAS へ line_webhook を転送', () => {
  const a = PHP_CODE.indexOf('fastcgi_finish_request();'), b = PHP_CODE.indexOf("lw_gas_post($config, 'line_webhook'"); assert.ok(a > 0 && b > a);
  assert.ok(/'bridge_token'\s*=>[\s\S]*'tenant_id'\s*=>[\s\S]*'destination'\s*=>[\s\S]*'events'\s*=>/.test(PHP_CODE.slice(b)));
  assert.ok(PHP_CODE.includes("'line_channel_secret'")); assert.ok(PHP_CODE.includes('CURLOPT_FOLLOWLOCATION => true')); });
t('PHP: 構文の目視補助（波括弧・括弧の対応、<?php で始まる）', () => {
  assert.ok(PHP.startsWith('<?php')); const strip2 = PHP_CODE.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
  [['{', '}'], ['(', ')'], ['[', ']']].forEach(([o, c]) => assert.equal(strip2.split(o).length, strip2.split(c).length, o + c)); });
t('config.example.php に新しいキー（gas_webapp_url / gas_bridge_token / line_log_file / line_cache_dir）がある', () => {
  const ex = fs.readFileSync(path.join(ROOT, 'bridge', 'config.example.php'), 'utf8'); ['gas_webapp_url', 'gas_bridge_token', 'line_log_file', 'line_cache_dir'].forEach(k => assert.ok(ex.includes("'" + k + "'"), k)); });

// =====================================================================
console.log('設定キー・変数の登録');
t('TENANT_SETTING_DEFS_ に line_* が入り、editable は FALSE・line_enabled の既定は false', () => {
  const defs = G('TENANT_SETTING_DEFS_'); ['line_enabled', 'line_follow_mode', 'line_follow_text', 'line_thanks_enabled', 'line_thanks_text', 'line_greeting_text', 'line_friend_coupon_url'].forEach(k => {
    const d = defs.find(x => x.key === k); assert.ok(d, k); assert.equal(d.editable, 'FALSE', k); });
  assert.equal(defs.find(x => x.key === 'line_enabled').value, 'false'); assert.equal(defs.find(x => x.key === 'line_thanks_enabled').value, 'false'); assert.equal(defs.find(x => x.key === 'line_follow_mode').value, ''); });
t('line_link_url は KNOWN_TEMPLATE_PLACEHOLDERS_ と TIER_MAIL_VARIABLES_ にある', () => { assert.ok(G('KNOWN_TEMPLATE_PLACEHOLDERS_').includes('line_link_url')); assert.ok(G('TIER_MAIL_VARIABLES_').includes('line_link_url')); });

// =====================================================================
console.log('最重要: line_enabled が \'true\' でないテナントは LINE 関連の処理が一切走らない（LINE 設定なしと完全に同じ）');
const flowOrders = [{ n: 'A1' }, { n: 'A2', bk: 'bk-A1' }, { n: 'B1', ship: ago(10), pre: true, noReview: true }, { n: 'C1', noReview: true }];
const flowSettings = { follow_step2_enabled: 'true', follow_step2_days: '7', follow_step2_subject: '2通目 {{line_link_url}}', follow_step2_body: '2通目 {{buyer_name}}\nLINE {{line_link_url}}', follow_steps_since: '2026-01-01' };
function runFlow(sh) {
  reset(); sh.setting('follow_days_after_ship', '5');
  ctx.sendPendingMails(sh.tid); ctx.sendPendingReviewThanks(sh.tid);
  const mails = sentMails.splice(0);
  const list = plain(ctx.listOrdersReviews_(sh.tid, { from: ago(30), to: todayJst() }));
  const an = plain(ctx.getAnalytics_(sh.tid, { from: ago(60), to: todayJst(), nocache: true })); delete an.generated_at;
  return { mails, sends: strip(sh.sendRows()), list, an, fetches: fetchCalls.length, lineTouched: touched.slice(), secretReads: secretReads.filter(x => x.endsWith(':line')) };
}
const baseline = mkPlain({ orders: flowOrders, settings: flowSettings });
const base = runFlow(baseline);
t('（前提）LINE 設定なしの店舗でも、メール・お礼・フォロー2通目が送られる（比較の基準が空でない）', () => {
  assert.ok(base.mails.length >= 4, 'フォロー1通目×3 以上＋2通目＋お礼: ' + base.mails.length); assert.ok(base.sends.some(r => r[2] === 'follow2'), '2通目'); assert.ok(base.sends.some(r => r[2] === 'review_thanks'), 'お礼');
  assert.ok(base.mails.every(m => !m.body.includes('{{line_link_url}}') && !m.body.includes('LINEで連携') && !m.body.includes('LINE:') && !m.subject.includes('{{')), 'LINE 変数の行は削除・件名は除去'); });
[['未設定（キー無し）', undefined], ['false', 'false'], ['TRUE（厳密一致でない）', 'TRUE'], [' true（空白付き）', ' true'], ['空', ''], ['1', '1']].forEach(([label, val]) => {
  t(`line_enabled=${label}: 秘密と line_* 設定がシートにあっても、メール/sends/一覧/分析が LINE 設定なしと完全一致・LINE への通信 0・line_* タブ作らず触れず・'line' を復号しない`, () => {
    const s = mkPlain({ orders: flowOrders, settings: flowSettings });
    s.lineOn({ enabled: val === undefined ? 'false' : val });
    if (val === undefined) { const r = s.settingsSheet.rows.findIndex(x => x[0] === 'line_enabled'); s.settingsSheet.rows.splice(r, 1); }
    const settingsBefore = JSON.stringify(s.settingsSheet.rows);
    const r = runFlow(s);
    assert.equal(lineCalls().length, 0, 'api.line.me への fetch は 0'); assert.equal(r.fetches, 0);
    assert.deepEqual(s.lineTabs(), [], 'line_* タブは作られない'); assert.deepEqual(r.lineTouched, [], 'line_* タブに触れてもいない'); assert.deepEqual(r.secretReads.filter(x => x.startsWith(s.tid)), [], "kind 'line' を復号しない");
    assert.deepEqual(r.mails, base.mails, 'メールの宛先・件名・本文'); assert.deepEqual(r.sends, base.sends, 'sends の記録（order/buyer/type/template/result）');
    const normList = l => JSON.parse(JSON.stringify(l, (k, v) => (/_sent_at$/.test(k) && v ? '(sent)' : v)));   // 送信日時は実行した秒で変わるので有無だけ比べる
    assert.deepEqual(normList(r.list), normList(base.list), '受注一覧（line_linked は false）'); assert.ok(r.list.rows.every(x => x.line_linked === false)); assert.deepEqual(r.an, base.an, '分析（line: enabled:false）'); assert.deepEqual(r.an.line, { enabled: false, linked_users: 0, monthly: [] });
    assert.equal(JSON.stringify(s.settingsSheet.rows), settingsBefore, 'settings は書き換えない');
    assert.equal(ctx.isLineEnabled_(s.tid), false); assert.equal(ctx.getLineConfig_(s.tid), null);
    assert.equal(secretReads.filter(x => x === s.tid + ':line').length, 0, 'getLineConfig_ も復号しない');
    // 内部関数も何もしない
    assert.equal(ctx.getOrCreateLineLinkCode_(s.tid, 'A1'), ''); assert.deepEqual(plain(ctx.getLineMonthlyStats_(s.tid)), { month_sent: 0, linked_users: 0 }); assert.equal(ctx.buildLineRunCtx_(s.tid), null);
    assert.deepEqual(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), 'a'.repeat(32))), { ok: false, error: 'line_disabled' });
    assert.deepEqual(plain(ctx.sendLinePush_(s.tid, { token: TOKEN }, uid(1), 'x', 'follow', 'A1')), { sent: false, reason: 'line_disabled' });
    assert.equal(lineCalls().length, 0); assert.deepEqual(s.lineTabs(), []);
    // Webhook・シークレット取得は line_disabled（何も読まない・書かない）
    const w = webhook(s, [evFollow(uid(1)), evText(uid(1), '連携コード:' + 'a'.repeat(32))]); assert.deepEqual(w, { ok: false, error: 'line_disabled' });
    assert.deepEqual(plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: s.tid })), { ok: false, error: 'line_disabled' });
    assert.deepEqual(s.lineTabs(), []); assert.equal(lineCalls().length, 0); assert.deepEqual(secretReads.filter(x => x === s.tid + ':line'), []);
  });
});
t('課金NG・停止中の店舗でも LINE が無効なら従来と同じ（line_disabled）', () => {
  reset(); const s = mkPlain({ billing: 'canceled' }); s.lineOn({ enabled: 'false' }); assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: s.tid })).error, 'line_disabled'); });
t('LINE 無効店舗の保存済み line_* 設定は get_store_settings などの既存応答に影響しない', () => {
  const s = mkPlain({}); s.lineOn({ enabled: 'false' }); const tok = ctx.issueTenantToken_(s.tid); const r = call(tok, 'get_store_settings', {}); assert.equal(r.ok, true); assert.ok(!('line' in r)); });

// =====================================================================
console.log('Webhook / シークレット取得の認証（BRIDGE_TOKEN）');
const authShop = mkLine({ orders: ['A1'] });
t('BRIDGE_TOKEN 未設定は not_configured（fail-closed）', () => { reset(); const keep = props.BRIDGE_TOKEN; delete props.BRIDGE_TOKEN;
  try { assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: '', tenant_id: authShop.tid })).error, 'not_configured'); assert.equal(plain(ctx.handleLineWebhook_({ bridge_token: undefined, tenant_id: authShop.tid, events: [] })).error, 'not_configured'); } finally { props.BRIDGE_TOKEN = keep; } });
t('不一致は unauthorized（本文も読まない）。tenant_id 形式不正は invalid_tenant。存在しない・停止中の店舗は line_disabled', () => {
  reset(); clear(); assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: 'nope', tenant_id: authShop.tid })).error, 'unauthorized'); assert.equal(plain(ctx.handleLineWebhook_({ bridge_token: 'nope', tenant_id: authShop.tid, events: [evFollow(uid(1))] })).error, 'unauthorized');
  ['', 'AB', '../x', 'a b c', 'X'.repeat(5), 'a'.repeat(31)].forEach(v => assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: v })).error, 'invalid_tenant', JSON.stringify(v)));
  assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: 'nosuchshop' })).error, 'line_disabled');
  const d = mkLine({ status: 'disabled' }); assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: d.tid })).error, 'line_disabled'); assert.equal(webhook(d, []).error, 'line_disabled'); assert.equal(lineCalls().length, 0); });
t('秘密が登録されていない店舗は line_disabled（secret を返さない）', () => { reset(); const s = mkPlain({}); s.setting('line_enabled', 'true'); assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: s.tid })).error, 'line_disabled'); assert.equal(webhook(s, [evFollow(uid(1))]).error, 'line_disabled'); });
t('有効な店舗はシークレットを返す（この応答だけがシークレットを返す）', () => { reset(); const r = plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: authShop.tid })); assert.deepEqual(r, { ok: true, channel_secret: SECRET }); });
t('doPost 経由でも同じ（line_channel_secret / line_webhook）', () => { reset(); clear();
  assert.equal(post('line_channel_secret', { bridge_token: BRIDGE, tenant_id: authShop.tid }).channel_secret, SECRET); assert.equal(post('line_webhook', { bridge_token: BRIDGE, tenant_id: authShop.tid, destination: BOT_USER, events: [] }).ok, true);
  assert.equal(post('line_webhook', { bridge_token: 'x', tenant_id: authShop.tid, events: [] }).error, 'unauthorized'); });
t('BRIDGE_TOKEN の照合失敗が 600 秒で 10 回 → 600 秒拒否。正しい BRIDGE_TOKEN は制限中でも通る。制限中の不一致は数え増さない', () => {
  reset(); clear();
  for (let i = 0; i < 10; i++) assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: 'bad' + i, tenant_id: authShop.tid })).error, 'unauthorized');
  assert.ok(cacheStore.line_bridge_fail_block, '10 回でブロック'); assert.equal(cacheStore.line_bridge_fail_count, undefined);
  for (let i = 0; i < 5; i++) assert.equal(plain(ctx.handleLineWebhook_({ bridge_token: 'bad', tenant_id: authShop.tid, events: [] })).error, 'unauthorized');
  assert.equal(cacheStore.line_bridge_fail_count, undefined, '制限中の不一致は数え増さない');
  assert.equal(plain(ctx.handleLineChannelSecret_({ bridge_token: BRIDGE, tenant_id: authShop.tid })).ok, true, '正しいトークンは制限中でも通る'); assert.equal(webhook(authShop, []).ok, true);
  clear(); });

// =====================================================================
console.log('Webhook イベント処理');
t('destination が登録済みの bot_user_id と一致しなければ destination_mismatch（何も処理しない）。bot_user_id 未登録ならスキップ', () => {
  reset(); const s = mkLine({}); const w = webhook(s, [evFollow(uid(1))], { destination: 'Uother' + 'a'.repeat(27) }); assert.deepEqual(w, { ok: false, error: 'destination_mismatch' }); assert.equal(s.lineRows('line_users'), null); assert.equal(lineCalls().length, 0);
  const n = mkLine({ lineOpts: { noBot: true } }); assert.equal(webhook(n, [], { destination: 'Uanything' + 'a'.repeat(23) }).ok, true); });
t('follow → line_users に follow で追加。あいさつ（クーポンURLなし）を1回 push', () => {
  reset(); const s = mkLine({ lineOpts: { kv: { line_greeting_text: 'ようこそ {{shop_name}}', line_friend_coupon_url: '' } } });
  const w = webhook(s, [evFollow(uid(1))]); assert.deepEqual(w, { ok: true, processed: 1, duplicate: 0 });
  const p = pushes(); assert.equal(p.length, 1); assert.equal(p[0].to, uid(1)); assert.deepEqual(p[0].messages, [{ type: 'text', text: 'ようこそ ショップ' }]);
  const u = s.lineRows('line_users'); assert.equal(u.length, 1); assert.equal(u[0][0], uid(1)); assert.equal(u[0][1], 'follow'); assert.ok(u[0][2] && !u[0][3] && u[0][4], 'followed_at と greeted_at が入る');
  const sd = s.lineRows('line_sends'); assert.equal(sd.length, 1); assert.equal(sd[0][3], 'greeting'); assert.equal(sd[0][5], 'sent'); assert.equal(sd[0][2], '');
  assert.equal(fetchCalls[0].o.headers.Authorization, 'Bearer ' + TOKEN, 'Bearer 認証（値は検査のみ）'); });
t('あいさつは同じユーザーに1回だけ（再度 follow しても送らない）。友だち追加クーポンURLが登録済みなら末尾に改行して付く', () => {
  reset(); const url = 'https://coupon.rakuten.co.jp/friend?c=1'; const s = mkLine({ lineOpts: { kv: { line_friend_coupon_url: url } } });
  webhook(s, [evFollow(uid(1))]); assert.equal(pushes()[0].messages[0].text, 'ようこそ ショップ\n' + url);
  webhook(s, [evFollow(uid(1))]); assert.equal(pushes().length, 1, '2回目は送らない'); webhook(s, [evFollow(uid(2))]); assert.equal(pushes().length, 2, '別のユーザーには送る'); });
t('あいさつ文が空なら送らない（line_users には記録する）。不正なクーポンURLは付けない', () => {
  reset(); const s = mkLine({ lineOpts: { kv: { line_greeting_text: '' } } }); webhook(s, [evFollow(uid(1))]); assert.equal(pushes().length, 0); assert.equal(s.lineRows('line_users').length, 1);
  const s2 = mkLine({ lineOpts: { kv: { line_friend_coupon_url: 'https://evil.example.com/x' } } }); webhook(s2, [evFollow(uid(1))]); assert.equal(pushes().length, 1); assert.ok(!pushes()[0].messages[0].text.includes('evil')); });
t('unfollow → blocked・blocked_at。以後そのユーザーには（あいさつも）送らない。再フォロー（ブロック解除）で follow に戻る', () => {
  reset(); const s = mkLine({}); webhook(s, [evFollow(uid(1)), evUnfollow(uid(1))]);
  let u = s.lineRows('line_users'); assert.equal(u.length, 1); assert.equal(u[0][1], 'blocked'); assert.ok(u[0][3]); fetchCalls.length = 0;
  const r = plain(ctx.sendLinePush_(s.tid, ctx.getLineConfig_(s.tid), uid(1), '本文', 'follow', 'A1')); assert.deepEqual(r, { sent: false, reason: 'blocked' }); assert.equal(lineCalls().length, 0);
  webhook(s, [evFollow(uid(1))]); u = s.lineRows('line_users'); assert.equal(u[0][1], 'follow'); assert.equal(u[0][3], ''); assert.equal(pushes().length, 0, 'あいさつは1回だけ（最初の follow で送信済み）');
  const r2 = plain(ctx.sendLinePush_(s.tid, ctx.getLineConfig_(s.tid), uid(1), '本文', 'follow', 'A1')); assert.equal(r2.sent, true); });
t('一度も follow していないユーザーの unfollow も blocked で記録する', () => { reset(); const s = mkLine({}); webhook(s, [evUnfollow(uid(9))]); assert.equal(s.lineRows('line_users')[0][1], 'blocked'); assert.equal(lineCalls().length, 0); });
t('webhookEventId で重複排除（同じ ID は1回だけ処理。600秒）', () => {
  reset(); clear(); const s = mkLine({}); const ev = evFollow(uid(1)); const w1 = webhook(s, [ev]); const w2 = webhook(s, [ev, ev]);
  assert.deepEqual(w1, { ok: true, processed: 1, duplicate: 0 }); assert.deepEqual(w2, { ok: true, processed: 0, duplicate: 2 }); assert.equal(pushes().length, 1); assert.ok(Object.keys(cacheStore).some(k => k.startsWith('LINE_EVT__' + s.tid))); });
t('連携コードを含まないメッセージには何も返さない（push 0・シート変更なし）', () => {
  reset(); const s = mkLine({}); const w = webhook(s, [evText(uid(1), 'こんにちは'), evText(uid(1), 'コード: ' + 'a'.repeat(32)), { type: 'message', webhookEventId: 'Ex1', source: { type: 'user', userId: uid(1) }, message: { type: 'image', id: '9' } }]);
  assert.equal(w.ok, true); assert.equal(lineCalls().length, 0); assert.equal(s.lineRows('line_users'), null); assert.equal(s.lineRows('line_links'), null); });
t('連携コード付きメッセージ → 連携成功・完了メッセージを push・line_links に1行・line_codes に used_at/used_by', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'] }); const code = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); fetchCalls.length = 0;
  webhook(s, [evText(uid(1), '連携コード:' + code)]);
  const p = pushes(); assert.equal(p.length, 1); assert.equal(p[0].to, uid(1)); assert.equal(p[0].messages[0].text, 'ご注文とLINEの連携が完了しました。');
  const l = s.lineRows('line_links'); assert.equal(l.length, 1); assert.equal(l[0][0], uid(1)); assert.equal(l[0][1], 'A1'); assert.ok(l[0][2]);
  const c = s.lineRows('line_codes'); assert.equal(c.length, 1); assert.ok(c[0][4] && c[0][5] === uid(1), 'used_at / used_by');
  assert.equal(s.lineRows('line_sends')[0][3], 'link_result'); assert.equal(s.lineRows('line_sends')[0][2], 'A1'); });
t('全角コロン・前後の文字列があっても抽出できる。失敗は理由を区別せず同じ文面', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const code = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); fetchCalls.length = 0;
  webhook(s, [evText(uid(1), 'お願いします\n連携コード：  ' + code + ' です')]); assert.equal(pushes()[0].messages[0].text, 'ご注文とLINEの連携が完了しました。');
  fetchCalls.length = 0; webhook(s, [evText(uid(2), '連携コード:' + code)]); assert.equal(pushes()[0].messages[0].text, '連携コードを確認できませんでした。メールのリンクからもう一度お試しください。', '使用済み');
  fetchCalls.length = 0; webhook(s, [evText(uid(2), '連携コード:' + 'e'.repeat(32))]); assert.equal(pushes()[0].messages[0].text, '連携コードを確認できませんでした。メールのリンクからもう一度お試しください。', '存在しない');
  fetchCalls.length = 0; webhook(s, [evText(uid(2), '連携コード:zzz')]); assert.equal(pushes()[0].messages[0].text, '連携コードを確認できませんでした。メールのリンクからもう一度お試しください。', '形式不正'); });
t('1件のイベントの失敗で他のイベントを止めない・userId の無い／グループのイベントは無視する', () => {
  reset(); const s = mkLine({}); const orig = ctx.lineOnFollow_; ctx.lineOnFollow_ = function (tid, cfg, u) { if (u === uid(1)) throw new Error('boom'); return orig.apply(this, arguments); };
  try { const w = webhook(s, [evFollow(uid(1)), null, { type: 'follow', webhookEventId: 'Ez1', source: { type: 'group', groupId: 'G1', userId: uid(5) } }, { type: 'follow', webhookEventId: 'Ez2', source: {} }, evFollow(uid(2))]);
    assert.equal(w.ok, true); assert.equal(w.processed, 3, '例外・グループ・userId 無しも処理済みとして数える'); } finally { ctx.lineOnFollow_ = orig; }
  const u = s.lineRows('line_users'); assert.ok(u.some(r => r[0] === uid(2)), '後ろのイベントは処理される'); assert.ok(!u.some(r => r[0] === uid(5))); assert.equal(pushes().length, 1); });
t('push が失敗（HTTP 429・5xx・例外）しても Webhook は ok・あいさつは未送信のまま（greeted_at 空）で次回に再試行できる', () => {
  reset(); const s = mkLine({}); lineApi.push = [{ status: 429, body: '{"message":"rate"}' }]; const w = webhook(s, [evFollow(uid(1))]); assert.equal(w.ok, true);
  assert.equal(s.lineRows('line_users')[0][4], ''); assert.ok(/^error: HTTP 429/.test(s.lineRows('line_sends')[0][5]));
  webhook(s, [evFollow(uid(1))]); assert.equal(s.lineRows('line_users')[0][4] !== '', true, '次の follow で送れた'); });
t('dry_run の店舗は push しない（あいさつ・連携完了メッセージも）が、連携の記録は行う', () => {
  reset(); const s = mkLine({ orders: ['A1'], settings: { dry_run: 'true' } }); const code = ctx.getOrCreateLineLinkCode_(s.tid, 'A1');
  webhook(s, [evFollow(uid(1)), evText(uid(1), '連携コード:' + code)]); assert.equal(lineCalls().length, 0); assert.equal(s.lineRows('line_links').length, 1); assert.equal(s.lineRows('line_users')[0][4], '', 'greeted_at は付けない');
  assert.ok(logs.some(l => l.includes('[DRY_RUN] would push LINE'))); });
t('課金NGの店舗は push しない', () => { reset(); const s = mkLine({ billing: 'canceled' }); webhook(s, [evFollow(uid(1))]); assert.equal(lineCalls().length, 0); assert.equal(s.lineRows('line_users').length, 1); });

// =====================================================================
console.log('連携コード（redeemLineLinkCode_ / getOrCreateLineLinkCode_）');
t('コードは32文字の小文字16進・先頭は a〜f・注文ごとに1つ（再取得で同じコード）・有効期限は30日後', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'] }); const c1 = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'), c1b = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'), c2 = ctx.getOrCreateLineLinkCode_(s.tid, 'A2');
  assert.match(c1, /^[a-f][0-9a-f]{31}$/); assert.equal(c1, c1b); assert.notEqual(c1, c2); const rows = s.lineRows('line_codes'); assert.equal(rows.length, 2);
  const exp = Date.parse(rows[0][3].replace(' ', 'T') + '+09:00'), cre = Date.parse(rows[0][2].replace(' ', 'T') + '+09:00'); assert.ok(Math.abs((exp - cre) - 30 * 86400e3) < 5000);
  const many = new Set(); for (let i = 0; i < 200; i++) many.add(ctx.lineNewCode_()); assert.equal(many.size, 200); });
t('期限切れを拒否（used_at は付かない）。未使用で期限切れのときだけ新しいコードを発行する', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const c = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); s.sheets.line_codes.rows[1][3] = '2020-01-01 00:00:00';
  assert.deepEqual(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)), { ok: false, error: 'invalid_code' }); assert.equal(s.lineRows('line_codes')[0][4], ''); assert.equal(s.lineRows('line_links'), null);
  const c2 = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); assert.notEqual(c2, c); assert.equal(s.lineRows('line_codes').length, 2); assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c2)).ok, true); });
t('使用済みを拒否（再利用不可）。使用済みの注文には新しいコードを出さない＝空', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const c = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)).ok, true);
  assert.deepEqual(plain(ctx.redeemLineLinkCode_(s.tid, uid(2), c)), { ok: false, error: 'invalid_code' }); assert.deepEqual(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)), { ok: false, error: 'invalid_code' });
  assert.equal(ctx.getOrCreateLineLinkCode_(s.tid, 'A1'), ''); assert.equal(s.lineRows('line_codes').length, 1); assert.equal(s.lineRows('line_links').length, 1); });
t('形式不正を拒否（短い・長い・大文字・16進以外・空・非文字列）', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); ['', 'abc', 'a'.repeat(31), 'a'.repeat(33), 'A'.repeat(32), 'g'.repeat(32), ' ' + 'a'.repeat(31), null, undefined, 12345].forEach((v, i) => {
    assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(100 + i), v)).error, 'invalid_code', JSON.stringify(v)); });
  assert.equal(s.lineRows('line_links'), null); assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, 'bad user id', 'a'.repeat(32))).error, 'invalid_code'); });
t('他テナントのコードを拒否: テナントAで発行したコードをテナントBの Webhook で送っても連携されず、Aのコードも使用済みにならない', () => {
  reset(); const a = mkLine({ orders: ['A1'] }), b = mkLine({ orders: ['A1'] }); const codeA = ctx.getOrCreateLineLinkCode_(a.tid, 'A1'); fetchCalls.length = 0;
  const w = webhook(b, [evText(uid(1), '連携コード:' + codeA)]); assert.equal(w.ok, true);
  assert.equal(pushes()[0].messages[0].text, '連携コードを確認できませんでした。メールのリンクからもう一度お試しください。'); assert.equal(b.lineRows('line_links'), null, 'B に連携は作られない');
  assert.equal(a.lineRows('line_codes')[0][4], '', 'A のコードは使用済みにならない'); assert.equal(a.lineRows('line_links'), null);
  assert.equal(plain(ctx.redeemLineLinkCode_(a.tid, uid(1), codeA)).ok, true, 'A では今も使える'); });
t('同じコードの二重処理で成功は1回（同時に別ユーザーが送っても1人だけ）', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const c = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); const r = [plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)), plain(ctx.redeemLineLinkCode_(s.tid, uid(2), c)), plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c))];
  assert.equal(r.filter(x => x.ok).length, 1); assert.equal(s.lineRows('line_links').length, 1); });
t('ロックが取れないときは処理せず busy（コードは使用済みにならない）', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const c = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); lockOk = false; try { assert.deepEqual(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)), { ok: false, error: 'busy' }); assert.equal(ctx.getOrCreateLineLinkCode_(s.tid, 'A2'), '', 'コード発行もロックが要る'); } finally { lockOk = true; }
  assert.equal(s.lineRows('line_codes')[0][4], ''); assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)).ok, true); });
t('無効試行の回数制限: ユーザーごとに 600 秒で 10 回まで。超えたら有効なコードでも処理せず失敗（別ユーザーは影響なし）', () => {
  reset(); clear(); const s = mkLine({ orders: ['A1'] }); const c = ctx.getOrCreateLineLinkCode_(s.tid, 'A1');
  for (let i = 0; i < 10; i++) assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), 'e'.repeat(31) + i.toString(16))).error, 'invalid_code');
  assert.deepEqual(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)), { ok: false, error: 'rate_limited' }); assert.equal(s.lineRows('line_links'), null); assert.equal(s.lineRows('line_codes')[0][4], '');
  assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(2), c)).ok, true, '別ユーザーは通る'); clear(); });
t('成功時 line_links に1行。同じ user×order が既にあれば追記しない（別コードでも）', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const c = ctx.getOrCreateLineLinkCode_(s.tid, 'A1'); assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), c)).ok, true); assert.equal(s.lineRows('line_links').length, 1);
  s.sheets.line_codes.appendRow(['b'.repeat(32), 'A1', '2026-11-30 00:00:00', '2099-01-01 00:00:00', '', '']); assert.equal(plain(ctx.redeemLineLinkCode_(s.tid, uid(1), 'b'.repeat(32))).ok, true); assert.equal(s.lineRows('line_links').length, 1); assert.deepEqual(s.sheets.line_links.rows[0], ['line_user_id', 'order_number', 'linked_at']); });
t('タブの列は仕様どおり・buyer_key などの個人情報列を持たない', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); link(s, 'A1', uid(1)); webhook(s, [evFollow(uid(1))]);
  assert.deepEqual(s.sheets.line_codes.rows[0], ['code', 'order_number', 'created_at', 'expires_at', 'used_at', 'used_by']); assert.deepEqual(s.sheets.line_users.rows[0], ['line_user_id', 'status', 'followed_at', 'blocked_at', 'greeted_at']);
  assert.deepEqual(s.sheets.line_sends.rows[0], ['send_id', 'line_user_id', 'order_number', 'type', 'sent_at', 'result']);
  assert.ok(!JSON.stringify(['line_codes', 'line_links', 'line_users', 'line_sends'].map(n => s.sheets[n].rows)).includes('bk-A1'), 'buyer_key を line_* に保存しない'); });

// =====================================================================
console.log('フォローLINE（mailer.gs）');
const followRows = sh => strip(sh.sendRows()).filter(r => r[2] === 'follow');
t('both: メールを送った後に LINE。メールは従来どおり sent・LINE は連携済みの購入者にだけ。未連携はメールのみ', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'] }); link(s, 'A1', uid(1)); fetchCalls.length = 0; sentMails.length = 0;
  ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 2, '2通ともメール'); assert.deepEqual(followRows(s).map(r => [r[0], r[3], r[4]]), [['A1', 'follow_v1', 'sent'], ['A2', 'follow_v1', 'sent']]);
  const p = pushes(); assert.equal(p.length, 1, '連携済みの A1 だけ'); assert.equal(p[0].to, uid(1)); assert.ok(p[0].messages[0].text.startsWith('LINE: 氏名A1 様 ショップ '), p[0].messages[0].text);
  assert.ok(p[0].messages[0].text.includes('https://manager.review.rakuten.co.jp/?menu=write') && p[0].messages[0].text.includes('order.my.rakuten.co.jp'), '変数が展開される');
  const ls = s.lineRows('line_sends').filter(r => r[3] === 'follow'); assert.equal(ls.length, 1); assert.equal(ls[0][5], 'sent'); assert.equal(ls[0][2], 'A1'); });
t('both: LINE が失敗（429・500・例外）してもメールは sent・例外にならない・line_sends に error', () => {
  [[{ status: 429, body: '{"message":"too many"}' }, 'error: HTTP 429'], [{ status: 500, body: 'oops' }, 'error: HTTP 500'], [{ throw: true }, 'error: exception']].forEach(([resp, want]) => {
    reset(); const s = mkLine({ orders: ['A1'] }); link(s, 'A1', uid(1)); lineApi.push = [resp]; sentMails.length = 0; assert.doesNotThrow(() => ctx.sendPendingMails(s.tid));
    assert.equal(sentMails.length, 1); assert.deepEqual(followRows(s).map(r => r[4]), ['sent']); const ls = s.lineRows('line_sends').filter(r => r[3] === 'follow'); assert.equal(ls.length, 1); assert.ok(ls[0][5].startsWith(want), ls[0][5]); assert.ok(ls[0][5].length <= 'error: HTTP 500 '.length + 100); assert.ok(!ls[0][5].includes(TOKEN), '応答本文にトークンが混ざっても記録しない'); });
});
t('both: メール送信が失敗したら LINE は送らない', () => { reset(); const s = mkLine({ orders: ['A1'] }); link(s, 'A1', uid(1)); fetchCalls.length = 0; ctx.__failSend = true; ctx.sendPendingMails(s.tid); assert.equal(pushes().length, 0); assert.ok(followRows(s)[0][4].startsWith('error: smtp down')); });
t('line_only: 連携済みの購入者には LINE だけ（メールなし）・sends に follow / line_follow / sent・再実行しても送らない', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'], lineOpts: { kv: { line_follow_mode: 'line_only' } } }); link(s, 'A1', uid(1)); fetchCalls.length = 0; sentMails.length = 0;
  ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 1, '未連携の A2 だけメール'); assert.ok(sentMails[0].body.includes('氏名A2'));
  assert.deepEqual(followRows(s).map(r => [r[0], r[3], r[4]]), [['A1', 'line_follow', 'sent'], ['A2', 'follow_v1', 'sent']]); assert.equal(pushes().length, 1);
  ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 1); assert.equal(pushes().length, 1, '二重送信しない'); });
t('line_only: LINE が失敗したら従来どおりメールを送る（sends は follow_v1）', () => {
  reset(); const s = mkLine({ orders: ['A1'], lineOpts: { kv: { line_follow_mode: 'line_only' } } }); link(s, 'A1', uid(1)); lineApi.push = [{ status: 500, body: 'x' }]; sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.equal(sentMails.length, 1); assert.deepEqual(followRows(s).map(r => [r[3], r[4]]), [['follow_v1', 'sent']]); assert.ok(s.lineRows('line_sends').some(r => r[3] === 'follow' && r[5].startsWith('error'))); });
t('line_only の送信は max_sends_per_run の件数に数える（LINE だけの送信も attempted）', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2', 'A3'].map((n, i) => ({ n, bk: 'bk' + i })), settings: { max_sends_per_run: '2' }, lineOpts: { kv: { line_follow_mode: 'line_only' } } }); ['A1', 'A2', 'A3'].forEach((n, i) => link(s, n, uid(i + 1)));
  fetchCalls.length = 0; sentMails.length = 0; ctx.sendPendingMails(s.tid); assert.equal(pushes().length, 2, '上限2件'); assert.equal(sentMails.length, 0); ctx.sendPendingMails(s.tid); assert.equal(pushes().length, 3, '次回に残り'); });
t('同じ購入者（buyer_key）の別の注文も連携済みとみなす。複数ユーザーなら最も新しい連携の1人にだけ送る。blocked は除く', () => {
  reset(); const s = mkLine({ orders: [{ n: 'A1', bk: 'same' }, { n: 'A2', bk: 'same' }, { n: 'A3', bk: 'same' }, { n: 'A4', bk: 'other' }], lineOpts: { kv: { line_follow_mode: 'line_only' } } });
  link(s, 'A1', uid(1)); s.sheets.line_links.rows[1][2] = '2026-01-01 00:00:00'; link(s, 'A2', uid(2));   // uid(2) の連携のほうが新しい
  fetchCalls.length = 0; sentMails.length = 0; ctx.sendPendingMails(s.tid);
  const p = pushes(); assert.equal(p.length, 3, 'A1〜A3 は連携済みの購入者'); assert.ok(p.every(x => x.to === uid(2)), '最も新しい連携のユーザー1人'); assert.equal(sentMails.length, 1); assert.ok(sentMails[0].body.includes('氏名A4'));
  // uid(2) がブロック → 残りの連携ユーザー uid(1) に送る
  const s2 = mkLine({ orders: [{ n: 'A1', bk: 'same' }, { n: 'A2', bk: 'same' }, { n: 'A3', bk: 'same' }], lineOpts: { kv: { line_follow_mode: 'line_only' } } });
  link(s2, 'A1', uid(1)); s2.sheets.line_links.rows[1][2] = '2026-01-01 00:00:00'; link(s2, 'A2', uid(2)); webhook(s2, [evUnfollow(uid(2))]); fetchCalls.length = 0; ctx.sendPendingMails(s2.tid);
  assert.ok(pushes().length === 3 && pushes().every(x => x.to === uid(1))); });
t('blocked のユーザーしかいない購入者・未連携の購入者にはメールだけ（both / line_only とも）', () => {
  ['both', 'line_only'].forEach(mode => {
    reset(); const s = mkLine({ orders: ['A1', 'A2'], lineOpts: { kv: { line_follow_mode: mode } } }); link(s, 'A1', uid(1)); webhook(s, [evUnfollow(uid(1))]); fetchCalls.length = 0; sentMails.length = 0;
    ctx.sendPendingMails(s.tid); assert.equal(lineCalls().length, 0, mode); assert.equal(sentMails.length, 2, mode); assert.ok(followRows(s).every(r => r[3] === 'follow_v1')); }); });
t('follow_mode が空・文面が空なら LINE は送らない（連携済みでも）', () => {
  [{ line_follow_mode: '' }, { line_follow_text: '  ' }].forEach(kv => { reset(); const s = mkLine({ orders: ['A1'], lineOpts: { kv: Object.assign({ line_thanks_enabled: 'false' }, kv) } }); link(s, 'A1', uid(1)); fetchCalls.length = 0; sentMails.length = 0;
    ctx.sendPendingMails(s.tid); assert.equal(lineCalls().length, 0); assert.equal(sentMails.length, 1); }); });
t('dry_run では push しない（メールもログのみ）・課金NGでは push しない', () => {
  reset(); const s = mkLine({ orders: ['A1'], settings: {} }); link(s, 'A1', uid(1)); s.setting('dry_run', 'true'); fetchCalls.length = 0; sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.equal(lineCalls().length, 0); assert.equal(sentMails.length, 0); assert.equal(s.lineRows('line_sends'), null, 'line_sends も作らない');
  s.setting('dry_run', 'false'); s.setBilling('canceled'); ctx.sendPendingMails(s.tid); assert.equal(lineCalls().length, 0, '課金NGでは LINE を送らない');
  assert.deepEqual(plain(ctx.sendLinePush_(s.tid, ctx.getLineConfig_(s.tid), uid(1), 'x', 'follow', 'A1')), { sent: false, reason: 'billing_not_allowed' });
  s.setBilling('active'); assert.deepEqual(plain(ctx.sendLinePush_(s.tid, { token: '' }, uid(1), 'x', 'follow', 'A1')), { sent: false, reason: 'not_configured' });
  assert.deepEqual(plain(ctx.sendLinePush_(s.tid, ctx.getLineConfig_(s.tid), uid(1), '  \n', 'follow', 'A1')), { sent: false, reason: 'empty_text' }); assert.equal(lineCalls().length, 0); });
t('push の本文は 5000 文字までに切る・Bearer 認証・to は連携ユーザー・type は text', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); fetchCalls.length = 0; const r = plain(ctx.sendLinePush_(s.tid, ctx.getLineConfig_(s.tid), uid(1), 'あ'.repeat(6000), 'follow', 'A1')); assert.equal(r.sent, true);
  const c = fetchCalls[0]; assert.equal(c.url, 'https://api.line.me/v2/bot/message/push'); assert.equal(c.o.method, 'post'); const b = JSON.parse(c.o.payload); assert.equal(b.messages[0].text.length, 5000); assert.equal(b.messages[0].type, 'text'); assert.equal(b.to, uid(1)); });
t('2通目・3通目: line_only なら LINE だけ（type follow2・template_id line_follow_step2）。both はメールの後に LINE', () => {
  reset(); const ords = [{ n: 'B1', ship: ago(10), pre: true, noReview: true }]; const s = mkLine({ orders: ords, settings: flowSettings, lineOpts: { kv: { line_follow_mode: 'line_only' } } }); link(s, 'B1', uid(1)); fetchCalls.length = 0; sentMails.length = 0;
  ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 0); const r = strip(s.sendRows()).filter(x => x[2] === 'follow2'); assert.deepEqual(r.map(x => [x[3], x[4]]), [['line_follow_step2', 'sent']]); assert.equal(pushes().length, 1);
  reset(); const s2 = mkLine({ orders: ords, settings: flowSettings, lineOpts: { kv: { line_follow_mode: 'both' } } }); link(s2, 'B1', uid(1)); fetchCalls.length = 0; sentMails.length = 0; ctx.sendPendingMails(s2.tid);
  assert.equal(sentMails.length, 1); assert.equal(pushes().length, 1); assert.deepEqual(strip(s2.sendRows()).filter(x => x[2] === 'follow2').map(x => x[3]), ['follow_step2']); assert.ok(s2.lineRows('line_sends').some(x => x[3] === 'follow2' && x[5] === 'sent')); });

// =====================================================================
console.log('{{line_link_url}}（フォローメールの連携リンク）');
const urlOf = body => { const m = /https:\/\/line\.me\/R\/oaMessage\/[^\s]+/.exec(body); return m ? m[0] : ''; };
t('有効時: 本文・件名に連携URL（oaMessage/{ベーシックID}/?{連携コード:コード}）が入り、コードは注文ごとに1つ・line_codes に記録', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'], lineOpts: { kv: { line_follow_mode: '' , line_thanks_enabled: 'false' } } }); sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.equal(sentMails.length, 2); const codes = s.lineRows('line_codes'); assert.equal(codes.length, 2);
  sentMails.forEach((m, i) => { const u = urlOf(m.body); assert.ok(u, m.body); const want = 'https://line.me/R/oaMessage/' + encodeURIComponent(BASIC) + '/?' + encodeURIComponent('連携コード:' + codes[i][0]); assert.equal(u, want); assert.ok(u.startsWith('https://line.me/R/oaMessage/%40shop123/?'));
    assert.equal(decodeURIComponent(u.split('?')[1]), '連携コード:' + codes[i][0]); assert.ok(m.subject.includes('https://line.me/R/oaMessage/'), '件名にも入る'); assert.ok(m.body.includes('LINEで連携: https://line.me'), '行は残る'); }); });
t('再送（メール失敗 → 再実行）でも同じコード・コードは増えない', () => {
  reset(); const s = mkLine({ orders: ['A1'], lineOpts: { kv: { line_follow_mode: '', line_thanks_enabled: 'false' } } }); ctx.__failSend = true; ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 0); const c1 = s.lineRows('line_codes')[0][0];
  ctx.__failSend = false; ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 1); assert.equal(s.lineRows('line_codes').length, 1); assert.ok(urlOf(sentMails[0].body).includes(c1)); });
t('連携済み（使用済み）の注文のフォローには新しいコードを出さない＝その行は削除される', () => {
  reset(); const s = mkLine({ orders: ['A1'], lineOpts: { kv: { line_follow_mode: '', line_thanks_enabled: 'false' } } }); link(s, 'A1', uid(1)); sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.equal(sentMails.length, 1); assert.ok(!sentMails[0].body.includes('LINEで連携') && !sentMails[0].body.includes('line.me') && !sentMails[0].body.includes('{{'), sentMails[0].body); assert.equal(s.lineRows('line_codes').length, 1); });
t('LINE が有効でも秘密（ベーシックID）が未登録なら空＝行ごと削除。コードも発行しない', () => {
  reset(); const s = mkPlain({ orders: ['A1'] }); s.setting('line_enabled', 'true'); sentMails.length = 0; ctx.sendPendingMails(s.tid);
  assert.equal(sentMails.length, 1); assert.ok(!sentMails[0].body.includes('LINEで連携') && !sentMails[0].subject.includes('{{') && sentMails[0].subject === '件名 ショップ', sentMails[0].subject); assert.equal(s.lineRows('line_codes'), null); assert.equal(lineCalls().length, 0); });
t('件名はトークンだけ除去（末尾の空白も落とす）・本文は含む行ごと削除（他の行は残す）', () => {
  assert.equal(ctx.lineLinkApplyText_('件名 {{line_link_url}}', '', true), '件名'); assert.equal(ctx.lineLinkApplyText_('a\nb {{ line_link_url }} c\nd', '', false), 'a\nd');
  assert.equal(ctx.lineLinkApplyText_('a\r\nX{{line_link_url}}\r\nd', '', false), 'a\nd'); assert.equal(ctx.lineLinkApplyText_('{{line_link_url}} と {{line_link_url}}', 'https://u/$&', true), 'https://u/$& と https://u/$&', '$ を解釈しない');
  assert.equal(ctx.lineLinkApplyText_('トークン無し', '', false), 'トークン無し'); });
t('プレビュー・テスト送信ではサンプルURLを入れ、コードを発行しない（line_codes に何も増えない）', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const tok = ctx.issueTenantToken_(s.tid);
  const pv = call(tok, 'preview_store_mail', { type: 'follow', draft: { subject: FOLLOW_SUBJECT, body: FOLLOW_BODY } }); assert.equal(pv.ok, true); assert.ok(pv.body.includes('https://line.me/R/oaMessage/%40shop123/?' + encodeURIComponent('連携コード:' + '0'.repeat(32))), pv.body);
  const pv2 = call(tok, 'preview_store_mail', { type: 'follow2', draft: { subject: 's {{line_link_url}}', body: 'b\n{{line_link_url}}' } }); assert.ok(pv2.body.includes('line.me'));
  const tm = call(tok, 'send_test_mail', {}); assert.equal(tm.ok, true);
  assert.equal(s.lineRows('line_codes'), null, 'コードは発行されない'); assert.equal(lineCalls().length, 0);
  const rv = call(tok, 'preview_store_mail', { type: 'review', tier_no: 1 }); assert.equal(rv.ok, true); assert.ok(!rv.body.includes('LINE:') && !rv.body.includes('{{') && !rv.subject.includes('{{'), 'お礼メールでは常に空＝行削除'); });
t('LINE 無効店舗のプレビューは行ごと削除（サンプルURLは出ない）', () => {
  reset(); const s = mkPlain({}); s.lineOn({ enabled: 'false' }); const tok = ctx.issueTenantToken_(s.tid); const pv = call(tok, 'preview_store_mail', { type: 'follow', draft: { subject: FOLLOW_SUBJECT, body: FOLLOW_BODY } });
  assert.ok(!pv.body.includes('line.me') && !pv.body.includes('LINEで連携') && !pv.body.includes('{{')); assert.equal(s.lineRows('line_codes'), null); });
t('dry_run の実行ではコードを発行しない', () => { reset(); const s = mkLine({ orders: ['A1'], settings: { dry_run: 'true' } }); ctx.sendPendingMails(s.tid); assert.equal(sentMails.length, 0); assert.equal(s.lineRows('line_codes'), null); });
t('レビューお礼メールでは {{line_link_url}} は常に空（行ごと削除）・コードは発行しない', () => {
  reset(); const s = mkLine({ orders: ['A1'], lineOpts: { kv: { line_thanks_enabled: 'false' } } }); sentMails.length = 0; ctx.sendPendingReviewThanks(s.tid); assert.equal(sentMails.length, 1);
  assert.ok(!sentMails[0].body.includes('LINE:') && !sentMails[0].body.includes('line.me') && sentMails[0].subject === '礼 ショップ', sentMails[0].subject + sentMails[0].body); assert.equal(s.lineRows('line_codes'), null); });

// =====================================================================
console.log('クーポンLINE（review_thanks.gs）');
const thanksRows = sh => strip(sh.sendRows()).filter(r => r[2] === 'review_thanks');
t('お礼メール成功の後に1回だけ LINE（連携済みのみ）。クーポンURL・★が入る。2回目の実行では送らない', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'] }); link(s, 'A1', uid(1)); fetchCalls.length = 0; sentMails.length = 0; ctx.sendPendingReviewThanks(s.tid);
  assert.equal(sentMails.length, 2); assert.deepEqual(thanksRows(s).map(r => r[4]), ['sent', 'sent']); const p = pushes(); assert.equal(p.length, 1); assert.equal(p[0].to, uid(1));
  assert.equal(p[0].messages[0].text, 'お礼 氏名A1 ★5\nhttps://coupon.rakuten.co.jp/registered?c=1\n期限 '); assert.equal(s.lineRows('line_sends').filter(r => r[3] === 'thanks').length, 1);
  ctx.sendPendingReviewThanks(s.tid); assert.equal(pushes().length, 1); assert.equal(sentMails.length, 2); });
t('同じ注文に2回送らない（line_sends に thanks の sent があれば送らない。メールが再送扱いになっても）', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); link(s, 'A1', uid(1)); ctx.sendPendingReviewThanks(s.tid); assert.equal(pushes().length, 1);
  const o = plain(ctx.collectPendingReviewThanks_(s.tid).targets[0] || { order_number: 'A1', buyer_key: 'bk-A1', masked_email: 'a@b', tier_no: 1, review_rating: 5, order_date: '2026-03-15', ship_date: ago(6) });
  s.sheets.sends.rows = s.sheets.sends.rows.filter(r => r[3] !== 'review_thanks'); ctx.sendReviewThanksMail(s.tid, o); assert.equal(sentMails.length, 2, 'メールは再送された'); assert.equal(pushes().length, 1, 'LINE は送らない'); });
t('coupon_url が空ならその行を削除（URL 登録なし）', () => {
  reset(); const s = mkLine({ orders: ['A1'], thanksUrl: '' }); link(s, 'A1', uid(1)); fetchCalls.length = 0; ctx.sendPendingReviewThanks(s.tid); const p = pushes(); assert.equal(p.length, 1); assert.equal(p[0].messages[0].text, 'お礼 氏名A1 ★5\n期限 '); });
t('メール送信が失敗したら LINE は送らない／LINE が失敗してもメールは sent', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); link(s, 'A1', uid(1)); fetchCalls.length = 0; ctx.__failSend = true; ctx.sendPendingReviewThanks(s.tid); assert.equal(pushes().length, 0); assert.ok(thanksRows(s)[0][4].startsWith('error'));
  ctx.__failSend = false; lineApi.push = [{ status: 500, body: 'x' }]; assert.doesNotThrow(() => ctx.sendPendingReviewThanks(s.tid)); assert.equal(thanksRows(s)[1][4], 'sent'); assert.ok(s.lineRows('line_sends').some(r => r[3] === 'thanks' && r[5].startsWith('error: HTTP 500'))); });
t('line_thanks_enabled が false・未連携・blocked・dry_run・課金NG では LINE を送らない', () => {
  reset(); let s = mkLine({ orders: ['A1'], lineOpts: { kv: { line_thanks_enabled: 'false' } } }); link(s, 'A1', uid(1)); fetchCalls.length = 0; ctx.sendPendingReviewThanks(s.tid); assert.equal(pushes().length, 0); assert.equal(sentMails.length, 1);
  reset(); s = mkLine({ orders: ['A1'] }); fetchCalls.length = 0; ctx.sendPendingReviewThanks(s.tid); assert.equal(pushes().length, 0, '未連携');
  reset(); s = mkLine({ orders: ['A1'] }); link(s, 'A1', uid(1)); webhook(s, [evUnfollow(uid(1))]); fetchCalls.length = 0; ctx.sendPendingReviewThanks(s.tid); assert.equal(pushes().length, 0, 'blocked'); assert.equal(sentMails.length, 1);
  reset(); s = mkLine({ orders: ['A1'], settings: { dry_run: 'true' } }); link(s, 'A1', uid(1)); fetchCalls.length = 0; ctx.sendPendingReviewThanks(s.tid); assert.equal(lineCalls().length, 0); assert.equal(sentMails.length, 0);
  reset(); s = mkLine({ orders: ['A1'], billing: 'canceled' }); link(s, 'A1', uid(1)); fetchCalls.length = 0; ctx.sendPendingReviewThanks(s.tid); assert.equal(lineCalls().length, 0); });
t('検証用の recordType（review_thanks_test）ではお礼LINEを送らない', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); link(s, 'A1', uid(1)); fetchCalls.length = 0; const o = plain(ctx.collectPendingReviewThanks_(s.tid).targets[0]); const r = plain(ctx.sendReviewThanksMail(s.tid, o, { recordType: 'review_thanks_test' }));
  assert.equal(r.sent, true); assert.equal(lineCalls().length, 0); assert.ok(!('line' in r)); });

// =====================================================================
console.log('設定 API（get_line_settings / save_line_credentials / test_line_connection / save_line_settings）');
const tokOf = sh => ctx.issueTenantToken_(sh.tid);
t('get_line_settings: トークン・シークレットは返さず「登録済みか」だけ。webhook_url は LINE_WEBHOOK_BASE_URL から作る', () => {
  reset(); const s = mkLine({ orders: ['A1'] }); const r = call(tokOf(s), 'get_line_settings', {}); assert.equal(r.ok, true); assert.equal(r.enabled, true); assert.equal(r.configured, true); assert.equal(r.basic_id, BASIC);
  assert.equal(r.webhook_url, `https://example.jp/step-samurai/line_webhook.php?t=${s.tid}`); assert.equal(r.follow_mode, 'both'); assert.equal(r.thanks_enabled, true); assert.equal(r.terms_ok, false); assert.equal(r.month_sent, 0); assert.equal(r.linked_users, 0);
  assert.deepEqual(r.variables, ['buyer_name', 'shop_name', 'ship_date', 'review_url', 'order_history_url']); assert.ok(r.thanks_variables.includes('coupon_url'));
  const j = JSON.stringify(r); assert.ok(!j.includes(TOKEN) && !j.includes(SECRET) && !/channel_access_token|channel_secret/.test(j.replace(/"channel_[a-z_]+"/g, '')) , '秘密は含まれない'); assert.equal(secretReads.filter(x => x === s.tid + ':line').length, 0, '復号もしない');
  const p = mkPlain({}); const r2 = call(tokOf(p), 'get_line_settings', {}); assert.equal(r2.enabled, false); assert.equal(r2.configured, false); assert.equal(r2.basic_id, ''); assert.equal(r2.month_sent, 0); assert.deepEqual(p.lineTabs(), []);
  delete props.LINE_WEBHOOK_BASE_URL; try { assert.equal(call(tokOf(p), 'get_line_settings', {}).webhook_url, ''); } finally { props.LINE_WEBHOOK_BASE_URL = 'https://example.jp/step-samurai/'; } });
t('テナント用アクションは tenant_id を payload から受け取らない（トークンの店舗だけ）。トークン無し・不正は unauthorized', () => {
  reset(); const a = mkLine({}), b = mkLine({}); b.setting('line_greeting_text', 'B の文面'); const r = call(tokOf(a), 'get_line_settings', { tenant_id: b.tid }); assert.notEqual(r.greeting_text, 'B の文面');
  ['get_line_settings', 'save_line_credentials', 'test_line_connection', 'save_line_settings'].forEach(act => assert.equal(call('bogus', act, {}).error, 'unauthorized', act)); assert.equal(lineCalls().length, 0); });
t('save_line_credentials: 形式検証（basic_id / token / secret）。通信は行わない', () => {
  reset(); const s = mkPlain({}); const tk = tokOf(s); const ok = { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET };
  [['basic_id', 'shop123', 'bad_basic_id'], ['basic_id', '@ab', 'bad_basic_id'], ['basic_id', '@' + 'a'.repeat(31), 'bad_basic_id'], ['basic_id', '@sh op', 'bad_basic_id'], ['basic_id', '', 'bad_basic_id'],
    ['channel_access_token', 'short', 'bad_channel_access_token'], ['channel_access_token', 'x'.repeat(401), 'bad_channel_access_token'], ['channel_access_token', 'あ'.repeat(60), 'bad_channel_access_token'], ['channel_access_token', 'x'.repeat(49) + ' ', 'bad_channel_access_token_NOT'],
    ['channel_secret', 'deadbeef', 'bad_channel_secret'], ['channel_secret', 'z'.repeat(32), 'bad_channel_secret'], ['channel_secret', 'a'.repeat(33), 'bad_channel_secret']].forEach(([k, v, e]) => {
    if (e.endsWith('_NOT')) return; const r = call(tk, 'save_line_credentials', Object.assign({}, ok, { [k]: v })); assert.equal(r.error, e, k + '=' + v); });
  assert.equal(lineCalls().length, 0, '形式エラーでは bot info も呼ばない'); assert.equal(ctx.getTenantSecretMeta_(s.tid, 'line'), null); });
t('save_line_credentials: 保存前に bot info を1回だけ呼ぶ（push はしない）。200 でなければ line_auth_failed・応答の basicId が違えば basic_id_mismatch（保存しない）', () => {
  reset(); const s = mkPlain({}); const tk = tokOf(s); const body = { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET };
  lineApi.info = { status: 401, body: { message: 'Authentication failed' } }; assert.deepEqual(call(tk, 'save_line_credentials', body), { ok: false, error: 'line_auth_failed' }); assert.equal(ctx.getTenantSecretMeta_(s.tid, 'line'), null);
  lineApi.info = { status: 500, body: {} }; assert.equal(call(tk, 'save_line_credentials', body).error, 'line_auth_failed');
  lineApi.info = { status: 200, body: { userId: BOT_USER, basicId: '@other999', displayName: 'x' } }; assert.deepEqual(call(tk, 'save_line_credentials', body), { ok: false, error: 'basic_id_mismatch' }); assert.equal(ctx.getTenantSecretMeta_(s.tid, 'line'), null);
  assert.ok(lineCalls().every(c => c.url === 'https://api.line.me/v2/bot/info' && c.o.method === 'get'), 'bot info の GET だけ'); assert.equal(pushes().length, 0); assert.equal(lineCalls().length, 3); });
t('save_line_credentials 成功: 応答は { ok, basic_id, display_name } だけ。display_name は保存しない。大文字小文字は無視して照合。暗号化保存（シートに平文なし）', () => {
  reset(); const s = mkPlain({}); const tk = tokOf(s); fetchCalls.length = 0;
  const r = call(tk, 'save_line_credentials', { basic_id: BASIC.toUpperCase(), channel_access_token: TOKEN, channel_secret: SECRET.toUpperCase() }); assert.deepEqual(r, { ok: true, basic_id: BASIC, display_name: 'テスト店' });
  assert.equal(fetchCalls.length, 1); assert.equal(fetchCalls[0].o.headers.Authorization, 'Bearer ' + TOKEN);
  const g = ctx.getTenantSecret_(s.tid, 'line'); assert.equal(g.secret.channel_access_token, TOKEN); assert.equal(g.secret.channel_secret, SECRET, 'シークレットは小文字に正規化して保存'); assert.deepEqual(plain(g.meta), { basic_id: BASIC, bot_user_id: BOT_USER, updated_by: 'store:' + s.tid });
  assert.ok(!JSON.stringify(g.meta).includes('テスト店'), 'display_name は保存しない'); const raw = JSON.stringify(books.MASTER.sheets.tenant_secrets.rows); assert.ok(!raw.includes(TOKEN) && !raw.includes(SECRET), '暗号文'); assert.ok(raw.includes('"line"') || raw.includes(',line') || raw.includes('line')); });
t('test_line_connection: 取得のみ（送信しない）。有効化前でも登録済みなら使える。秘密が無ければ not_configured', () => {
  reset(); const s = mkLine({ lineOpts: { enabled: 'false' } }); fetchCalls.length = 0; const r = call(tokOf(s), 'test_line_connection', {}); assert.deepEqual(r, { ok: true, basic_id: BASIC, display_name: 'テスト店' }); assert.equal(fetchCalls.length, 1); assert.equal(pushes().length, 0);
  lineApi.info = { status: 401, body: {} }; assert.equal(call(tokOf(s), 'test_line_connection', {}).error, 'line_auth_failed');
  const p = mkPlain({}); fetchCalls.length = 0; assert.deepEqual(call(tokOf(p), 'test_line_connection', {}), { ok: false, error: 'not_configured' }); assert.equal(fetchCalls.length, 0); });
t('save_line_settings: 秘密なしで有効化できない（not_configured）。規約 v1.3 だけでは有効化できない（terms_required）。v1.4 に同意すれば有効化できる', () => {
  reset(); const s = mkPlain({}); const tk = tokOf(s); const body = { enabled: true, follow_mode: '', follow_text: '', thanks_enabled: false, thanks_text: '', greeting_text: '', friend_coupon_url: '' };
  agree(s.tid, '1.4'); assert.equal(call(tk, 'save_line_settings', body).error, 'not_configured', '秘密なし'); assert.equal(s.settingsSheet.rows.find(r => r[0] === 'line_enabled'), undefined, '何も書かない');
  const s2 = mkPlain({}); const tk2 = tokOf(s2); call(tk2, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET }); agree(s2.tid, '1.3');
  assert.equal(call(tk2, 'save_line_settings', body).error, 'terms_required', 'v1.3 では不可'); assert.equal(ctx.isLineEnabled_(s2.tid), false);
  const ag = call(tk2, 'agree_terms', { agree: true }); assert.equal(ag.terms_version, '1.4'); assert.equal(ctx.hasAgreedLineTerms_(s2.tid), true);
  const ok = call(tk2, 'save_line_settings', body); assert.equal(ok.ok, true); assert.equal(ctx.isLineEnabled_(s2.tid), true); assert.equal(call(tk2, 'save_line_settings', Object.assign({}, body, { enabled: false })).ok, true); assert.equal(ctx.isLineEnabled_(s2.tid), false);
  const s3 = mkPlain({}); const tk3 = tokOf(s3); call(tk3, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET }); assert.equal(call(tk3, 'save_line_settings', Object.assign({}, body, { enabled: false })).ok, true, '無効のまま保存するなら規約は不要'); });
t('save_line_settings: 文面は有効にする機能のものが必須・各 1000 字まで・follow_mode・クーポンURLの検証', () => {
  reset(); const s = mkPlain({}); const tk = tokOf(s); call(tk, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET }); agree(s.tid, '1.4');
  const b = (o) => Object.assign({ enabled: true, follow_mode: 'both', follow_text: 'f', thanks_enabled: true, thanks_text: 't', greeting_text: 'g', friend_coupon_url: '' }, o);
  assert.equal(call(tk, 'save_line_settings', b({ follow_text: '' })).error, 'follow_text_required'); assert.equal(call(tk, 'save_line_settings', b({ follow_mode: 'line_only', follow_text: '   ' })).error, 'follow_text_required');
  assert.equal(call(tk, 'save_line_settings', b({ thanks_text: '' })).error, 'thanks_text_required'); assert.equal(call(tk, 'save_line_settings', b({ follow_mode: 'x' })).error, 'bad_follow_mode');
  assert.deepEqual(call(tk, 'save_line_settings', b({ follow_text: 'あ'.repeat(1001) })), { ok: false, error: 'text_too_long', field: 'follow_text' }); assert.equal(call(tk, 'save_line_settings', b({ thanks_text: 'あ'.repeat(1001) })).field, 'thanks_text'); assert.equal(call(tk, 'save_line_settings', b({ greeting_text: 'あ'.repeat(1001) })).field, 'greeting_text');
  assert.equal(call(tk, 'save_line_settings', b({ follow_text: 'あ'.repeat(1000) })).ok, true, '1000字は可');
  ['http://coupon.rakuten.co.jp/x', 'https://evil.example.com/x', 'https://rakuten.co.jp.evil.com/'].forEach(u => assert.equal(call(tk, 'save_line_settings', b({ friend_coupon_url: u })).error, 'bad_coupon_url', u));
  assert.equal(call(tk, 'save_line_settings', b({ follow_mode: '', follow_text: '', thanks_enabled: false, thanks_text: '', greeting_text: '' })).ok, true, '使わない機能の文面は空でよい（あいさつ文も任意）'); });
t('save_line_settings: settings に書かれ（setTenantSettingValueAdmin_）、履歴 settings_history に kind=line で残る（秘密は入らない）', () => {
  reset(); const s = mkPlain({}); const tk = tokOf(s); call(tk, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET }); agree(s.tid, '1.4');
  const r = call(tk, 'save_line_settings', { enabled: true, follow_mode: 'line_only', follow_text: '= 数式っぽい', thanks_enabled: true, thanks_text: 'お礼', greeting_text: 'ようこそ', friend_coupon_url: 'https://coupon.rakuten.co.jp/x' }); assert.equal(r.ok, true); assert.ok(r.history_id);
  const val = k => s.settingsSheet.rows.find(x => x[0] === k)[1]; assert.equal(val('line_enabled'), 'true'); assert.equal(val('line_follow_mode'), 'line_only'); assert.equal(val('line_follow_text'), "'= 数式っぽい", 'sheetSafeText_'); assert.equal(val('line_thanks_enabled'), 'true'); assert.equal(val('line_friend_coupon_url'), 'https://coupon.rakuten.co.jp/x');
  const h = s.sheets.settings_history.rows.slice(1); assert.equal(h.length, 1); assert.equal(h[0][3], 'line'); assert.equal(h[0][2], 'store:' + s.tid); assert.ok(h[0][5].includes('line_enabled') && !h[0][5].includes(TOKEN) && !h[0][4].includes(SECRET));
  assert.equal(call(tk, 'save_line_settings', { enabled: true }).ok, true, '省略した項目は現在値のまま'); assert.equal(val('line_follow_mode'), 'line_only'); assert.equal(s.sheets.settings_history.rows.length, 2, '変更なしなら履歴を増やさない');
  const g = call(tk, 'get_line_settings', {}); assert.equal(g.enabled, true); assert.equal(g.follow_mode, 'line_only'); assert.equal(g.terms_ok, true); });
t('tokyoflower の settings には触らない（このテストは tokyoflower を作らない・LINE の保存は店舗のトークンの店舗だけ）', () => {
  reset(); const tf = mkPlain({}); master.rows.find(r => r[0] === tf.tid)[0] = 'tokyoflower'; const before = JSON.stringify(tf.settingsSheet.rows); const o = mkPlain({}); const tk = tokOf(o);
  call(tk, 'save_line_settings', { enabled: false, follow_mode: 'both', follow_text: 'x' }); assert.equal(JSON.stringify(tf.settingsSheet.rows), before); master.rows.find(r => r[0] === 'tokyoflower')[0] = tf.tid; });

// =====================================================================
console.log('秘密が応答・ログ・履歴・シートの平文に出ない');
t('全アクションの応答 JSON にトークン・シークレットの文字列が含まれない（エラー応答も）', () => {
  reset(); const s = mkPlain({}); const tk = tokOf(s); const outs = [];
  outs.push(call(tk, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET })); agree(s.tid, '1.4');
  lineApi.info = { status: 401, body: { message: 'bad token ' + TOKEN } }; outs.push(call(tk, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN + 'z', channel_secret: SECRET })); lineApi.info = { status: 200, body: { userId: BOT_USER, basicId: BASIC, displayName: 'テスト店' } };
  lineApi.info = { status: 200, body: { userId: BOT_USER, basicId: '@mismatch', displayName: TOKEN } }; outs.push(call(tk, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET })); resetLineApi();
  outs.push(call(tk, 'save_line_credentials', { basic_id: BASIC, channel_access_token: TOKEN, channel_secret: SECRET }));
  outs.push(call(tk, 'get_line_settings', {})); outs.push(call(tk, 'test_line_connection', {}));
  outs.push(call(tk, 'save_line_settings', { enabled: true, follow_mode: 'both', follow_text: 'a', thanks_enabled: true, thanks_text: 'b', greeting_text: 'c', friend_coupon_url: '' })); outs.push(call(tk, 'save_line_settings', { enabled: true, follow_text: 'あ'.repeat(2000) }));
  outs.push(call(tk, 'get_line_settings', {})); outs.push(call(tk, 'get_store_settings', {})); outs.push(call(tk, 'get_settings', {})); outs.push(call(tk, 'get_history', {})); outs.push(call(tk, 'list_orders_reviews', {}));
  webhook(s, [evFollow(uid(1))]); outs.push(webhook(s, [evText(uid(1), '連携コード:' + 'a'.repeat(32))]));
  lineApi.push = [{ status: 400, body: 'invalid ' + TOKEN }]; webhook(s, [evFollow(uid(3))]);
  outs.forEach(o => { const j = JSON.stringify(o); assert.ok(!j.includes(TOKEN) && !j.includes(SECRET), j.slice(0, 120)); });
  // シート（テナント・マスター）の全セルにも平文は無い（tenant_secrets は暗号文）
  [books[s.sid], books.MASTER].forEach(b => Object.keys(b.sheets).forEach(n => { const j = JSON.stringify(b.sheets[n].rows); assert.ok(!j.includes(TOKEN) && !j.includes(SECRET), n); }));
  assert.ok(s.sheets.settings_history.rows.length >= 2); });
t('handleLineChannelSecret_ 以外の経路でシークレットは返らない（Webhook 応答・設定API・ログ）', () => {
  reset(); const s = mkLine({}); const w = webhook(s, [evFollow(uid(1))]); assert.ok(!JSON.stringify(w).includes(SECRET)); assert.ok(!JSON.stringify(plain(ctx.getLineSettings_(s.tid))).includes(SECRET)); });

// =====================================================================
console.log('送信数・連携数・受注一覧・分析');
t('getLineMonthlyStats_: 今月（JST）の sent 件数と連携ユーザー数（blocked を除く）。error と別の月は数えない', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2', 'A3'] }); ['A1', 'A2', 'A3'].forEach((n, i) => link(s, n, uid(i + 1))); webhook(s, [evFollow(uid(1)), evFollow(uid(2))]); webhook(s, [evUnfollow(uid(3))]);
  const lsh = ctx.getLineSheet_(s.tid, 'line_sends', true); lsh.appendRow(['x1', uid(1), 'A1', 'follow', '2020-01-01 00:00:00', 'sent']); lsh.appendRow(['x2', uid(1), 'A1', 'follow', todayJst() + ' 09:00:00', 'error: HTTP 500']);
  const st = plain(ctx.getLineMonthlyStats_(s.tid)); assert.equal(st.linked_users, 2, 'uid(3) は blocked'); assert.equal(st.month_sent, s.lineRows('line_sends').filter(r => r[5] === 'sent' && r[4].slice(0, 7) === todayJst().slice(0, 7)).length); assert.ok(st.month_sent >= 2);
  const g = call(tokOf(s), 'get_line_settings', {}); assert.equal(g.month_sent, st.month_sent); assert.equal(g.linked_users, 2); });
t('list_orders_reviews の line_linked: 連携済みの購入者（同じ buyer_key の別注文も）は true・未連携・blocked は false。buyer_key は応答に出ない', () => {
  reset(); const s = mkLine({ orders: [{ n: 'A1', bk: 'k1' }, { n: 'A2', bk: 'k1' }, { n: 'A3', bk: 'k2' }, { n: 'A4', bk: 'k3' }] }); link(s, 'A1', uid(1)); link(s, 'A4', uid(4)); webhook(s, [evUnfollow(uid(4))]);
  const r = plain(ctx.listOrdersReviews_(s.tid, { from: ago(60), to: todayJst() })); const m = {}; r.rows.forEach(x => { m[x.order_number] = x.line_linked; }); assert.deepEqual(m, { A1: true, A2: true, A3: false, A4: false });
  assert.ok(!JSON.stringify(r).includes('k1') && !JSON.stringify(r).includes('bk-')); assert.deepEqual(Object.keys(r.rows[0]).sort(), ['follow_sent_at', 'has_review', 'line_linked', 'order_date', 'order_number', 'rating', 'review_posted_at', 'ship_date', 'status', 'thanks_sent_at', 'tier_no']); });
t('buyer_key が無い注文は注文番号でひも付く', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'] }); s.sheets.orders.rows.forEach((r, i) => { if (i) r[2] = ''; }); link(s, 'A1', uid(1)); const r = plain(ctx.listOrdersReviews_(s.tid, { from: ago(60), to: todayJst() })); assert.deepEqual(r.rows.map(x => [x.order_number, x.line_linked]).sort(), [['A1', true], ['A2', false]]); });
t('analytics.line: 期間内の月別 linked / sent・累計の連携ユーザー数。既存キーの値は変わらない', () => {
  reset(); const s = mkLine({ orders: ['A1', 'A2'] }); link(s, 'A1', uid(1)); link(s, 'A2', uid(2)); s.sheets.line_links.rows[1][2] = ago(70) + ' 10:00:00';
  const ls = ctx.getLineSheet_(s.tid, 'line_sends', true); ls.appendRow(['x1', uid(1), 'A1', 'follow', ago(70) + ' 11:00:00', 'sent']); ls.appendRow(['x2', uid(1), 'A1', 'follow', todayJst() + ' 11:00:00', 'sent']); ls.appendRow(['x3', uid(1), 'A1', 'follow', todayJst() + ' 12:00:00', 'error: HTTP 500']);
  const a = plain(ctx.getAnalytics_(s.tid, { from: ago(100), to: todayJst(), nocache: true })); assert.equal(a.ok, true); assert.equal(a.line.enabled, true); assert.equal(a.line.linked_users, 2);
  const sum = (k) => a.line.monthly.reduce((n, x) => n + x[k], 0); assert.equal(sum('linked'), 2); assert.equal(sum('sent'), 2); assert.ok(a.line.monthly.every(x => /^\d{4}-\d{2}$/.test(x.ym) && 'linked' in x && 'sent' in x));
  const cur = a.line.monthly.find(x => x.ym === todayJst().slice(0, 7)); assert.ok(cur && cur.sent >= 1 && cur.linked >= 1);
  const plainShop = mkPlain({ orders: ['A1', 'A2'] }); const b = plain(ctx.getAnalytics_(plainShop.tid, { from: ago(100), to: todayJst(), nocache: true })); assert.deepEqual(b.line, { enabled: false, linked_users: 0, monthly: [] });
  assert.deepEqual(Object.keys(b).filter(k => k !== 'line'), ['period', 'summary', 'hourly_orders', 'hourly_sales', 'weekday_orders', 'daily', 'monthly', 'star_dist', 'review_lead', 'hourly_reviews', 'review_time_rate', 'top_items', 'top_prefectures', 'warnings', 'review_program', 'ok', 'generated_at']); });
t('computeLineAnalytics_（純粋関数）: 入力が無ければ無効・期間外は数えない・error は数えない', () => {
  assert.deepEqual(plain(ctx.computeLineAnalytics_(null, '2026-01-01', '2026-03-31')), { enabled: false, linked_users: 0, monthly: [] });
  const r = plain(ctx.computeLineAnalytics_({ linked_users: 3, links: [{ linked_at: '2026-01-05 10:00:00' }, { linked_at: '2025-12-31 23:00:00' }, { linked_at: '2026-03-31 23:59:59' }], sends: [{ sent_at: '2026-02-01 00:00:00', result: 'sent' }, { sent_at: '2026-02-02 00:00:00', result: 'error: x' }, { sent_at: '2026-04-01 00:00:00', result: 'sent' }] }, '2026-01-01', '2026-03-31'));
  assert.deepEqual(r, { enabled: true, linked_users: 3, monthly: [{ ym: '2026-01', linked: 1, sent: 0 }, { ym: '2026-02', linked: 0, sent: 1 }, { ym: '2026-03', linked: 1, sent: 0 }] }); });

// =====================================================================
console.log('解約時の削除（purge）');
t('deleteTenantSecrets_ は kind を問わず消す＝LINE の秘密（暗号文・meta）も消える。他テナントは残る', () => {
  reset(); const a = mkLine({}), b = mkLine({}); ctx.putTenantSecret_(a.tid, 'smtp', { smtp_user: 'u', smtp_pass: 'p' }, {}); assert.ok(ctx.getTenantSecret_(a.tid, 'line')); const n = ctx.deleteTenantSecrets_(a.tid); assert.equal(n, 2);
  assert.equal(ctx.getTenantSecret_(a.tid, 'line'), null); assert.equal(ctx.getTenantSecretMeta_(a.tid, 'line'), null); assert.ok(ctx.getTenantSecret_(b.tid, 'line'), '他テナントは残る'); });
t('purge.gs は秘密の削除に deleteTenantSecrets_ を使い、シートは PURGED_ に改名して残す（line_* タブは同じシートの中）', () => { const p = load('purge.gs'); assert.ok(p.includes('deleteTenantSecrets_(tenantId)') && p.includes('PURGED_')); });

// =====================================================================
console.log('規約 v1.4');
const TERMS = fs.readFileSync(path.join(ROOT, 'terms.html'), 'utf8'), ONB_JS = fs.readFileSync(path.join(ROOT, 'webui', 'onboard.js'), 'utf8'), SC_JS = fs.readFileSync(path.join(ROOT, 'webui', 'storecommon.js'), 'utf8');
t('TERMS_VERSION が onboarding.gs・onboard.js・storecommon.js で一致して 1.4', () => {
  const gas = /const TERMS_VERSION = '([\d.]+)'/.exec(load('onboarding.gs'))[1], onb = /const TERMS_VERSION = '([\d.]+)'/.exec(ONB_JS)[1], sc = /var TERMS_VERSION = '([\d.]+)'/.exec(SC_JS)[1];
  assert.equal(gas, '1.4'); assert.equal(onb, '1.4'); assert.equal(sc, '1.4'); assert.equal(G('TERMS_VERSION'), '1.4'); assert.ok(fs.readFileSync(path.join(ROOT, 'webui', 'onboard.html'), 'utf8').includes('利用規約（v1.4）')); });
t('terms.html: 版 1.4・施行日 2026年11月30日・meta description・改定履歴の 1.4 の行', () => {
  assert.ok(TERMS.includes('版 1.4 ／ 施行日 2026年11月30日')); assert.ok(TERMS.includes('版1.4・2026年11月30日施行')); assert.ok(!/版 1\.3 ／/.test(TERMS));
  const h = TERMS.slice(TERMS.indexOf('id="history"')); assert.ok(h.indexOf('<th>1.4（2026年11月30日）</th>') > 0 && h.indexOf('<th>1.4（2026年11月30日）</th>') < h.indexOf('<th>1.3（2026年11月8日）</th>'), '1.4 が先頭'); });
t('terms.html: LINE連携・クーポンの自動発行・配送状況の記述（店舗の LINE公式アカウント・暗号化保存・ユーザーID・料金は店舗負担・規約遵守は店舗の責任・連携コード送信）', () => {
  const art = id => { const i = TERMS.indexOf(`<section id="${id}">`); return TERMS.slice(i, TERMS.indexOf('</section>', i)); };
  const l = art('art5-3'); ['LINE公式アカウント', '暗号化', 'ユーザーID', '注文番号', '無料メッセージ数', '店舗の負担', '店舗の責任', '連携コード'].forEach(w => assert.ok(l.includes(w), 'LINE: ' + w));
  const c = art('art5-4'); ['RMS', '店舗が責任', '楽天市場の規約・ガイドライン', 'メール（お礼メール）は送りません', '保証しません'].forEach(w => assert.ok(c.includes(w), 'クーポン: ' + w));
  const d = art('art5-5'); ['配送会社', '送り状番号', '問い合わせ', '目安'].forEach(w => assert.ok(d.includes(w), '配送: ' + w));
  assert.ok(/id="art5-2"/.test(TERMS) && /id="art6"/.test(TERMS), '既存の条の番号は変えない'); assert.ok(TERMS.indexOf('id="art5-2"') < TERMS.indexOf('id="art5-3"') && TERMS.indexOf('id="art5-5"') < TERMS.indexOf('id="art6"'));
  assert.ok(TERMS.includes('LINE のユーザーID・注文番号とのひも付け') || TERMS.includes('LINE のユーザーID')); });
t('storecommon.js: 説明文は v1.4 の改定内容。モーダルを出す条件は今のまま（coupon_ok＝v1.3 以上に同意済みなら出さない）で、既存店舗に再同意を強制しない', () => {
  assert.ok(SC_JS.includes('LINE連携') && SC_JS.includes('クーポンの自動発行') && SC_JS.includes('配送状況')); assert.ok(/!r\.terms\.coupon_ok\)\s*termsModal/.test(SC_JS)); assert.ok(SC_JS.includes('window.ssShowTermsModal'));
  assert.ok(!/coupon_api_ok|line_ok|terms_ok/.test(SC_JS.slice(SC_JS.indexOf('window.ssStoreInit')))); });
t('settings.html / settings.js: LINE タブ・規約（v1.4）に同意するボタン（LINE とクーポン自動発行）・注記・Webhook URL・password 入力', () => {
  const h = fs.readFileSync(path.join(ROOT, 'webui', 'settings.html'), 'utf8'), j = fs.readFileSync(path.join(ROOT, 'webui', 'settings.js'), 'utf8');
  assert.ok(h.includes('data-tab="line"') && h.includes('id="tab-line"')); assert.ok(h.includes('id="line-terms-open"') && h.includes('id="terms-api-open"') && h.includes('規約（v1.4）に同意する'));
  ['LINE の送信は、店舗様の LINE公式アカウントから行われます。LINE 側の無料メッセージ数を超えた分の料金は店舗様のご負担になります。', 'メッセージは友だち追加し、連携コードを送ってくださったお客様にだけ届きます。', 'LINE のチャネルアクセストークン・チャネルシークレットは暗号化して保存し、画面には再表示しません。'].forEach(w => assert.ok(h.includes(w), w));
  assert.ok(/id="line-token" type="password"/.test(h) && /id="line-secret" type="password"/.test(h) && h.includes('id="line-webhook-url"') && h.includes('Webhookの利用') && h.includes('応答メッセージ'));
  assert.ok(/<ol class="steps">[\s\S]*LINE Developers[\s\S]*Messaging API[\s\S]*Webhook URL[\s\S]*応答メッセージ/.test(h.slice(h.indexOf('id="tab-line"'))), '番号つき手順');
  assert.ok(j.includes("$('line-token').value = ''") && j.includes("$('line-secret').value = ''")); assert.ok(!/innerHTML/.test(j), 'DOM は textContent / createElement'); assert.ok(!/localStorage|sessionStorage/.test(j)); });
t('index.html / app.js / orderlist.js / analytics: 今月のLINE送信数・LINE連携列・LINE の表（無効の店舗では非表示）', () => {
  const idx = fs.readFileSync(path.join(ROOT, 'webui', 'index.html'), 'utf8'), app = fs.readFileSync(path.join(ROOT, 'webui', 'app.js'), 'utf8'), an = fs.readFileSync(path.join(ROOT, 'webui', 'analytics.js'), 'utf8'), anh = fs.readFileSync(path.join(ROOT, 'webui', 'analytics.html'), 'utf8');
  assert.ok(idx.includes('id="line-month-note"') && idx.includes('<th>LINE連携</th>') && app.includes('今月のLINE送信数') && app.includes('line_linked'));
  assert.ok(anh.includes('id="card-line"') && /id="card-line" hidden/.test(anh) && an.includes('card.hidden = !on')); const { ssBuildCsv } = require(path.join(ROOT, 'webui', 'orderlist.js'));
  const csv = ssBuildCsv([{ order_number: 'A', line_linked: true }, { order_number: 'B', line_linked: false }]).split('\r\n'); assert.ok(csv[0].endsWith('"LINE連携"') && csv[1].endsWith('"あり"') && csv[2].endsWith('"なし"')); });

// =====================================================================
console.log('実行ログ・安全設計の最終確認');
t('全テストの実行ログ（Logger.log）にトークン・シークレット・ブリッジトークンが出ていない', () => { const all = logs.join('\n'); assert.ok(!all.includes(TOKEN), 'token'); assert.ok(!all.includes(SECRET), 'secret'); assert.ok(!all.includes(BRIDGE), 'bridge'); assert.ok(logs.length > 5); });
t('line.gs: api.line.me は固定URLの2本（bot/info と message/push）だけ・楽天への書き込み系 API は呼ばない・eval/new Function なし', () => {
  const src = load('line.gs').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); const urls = src.match(/https:\/\/[^'"`\s)]+/g) || [];
  assert.ok(urls.every(u => /^https:\/\/(api\.line\.me|line\.me\/R\/oaMessage)/.test(u) || /^https:\/\/\$\{/.test(u)), urls.join(',')); assert.ok(src.includes("'/v2/bot/info'") && src.includes("'/v2/bot/message/push'"));
  assert.equal((src.match(/UrlFetchApp\.fetch/g) || []).length, 2); assert.ok(!/\beval\(|new Function\(|rms\.rakuten/.test(src)); });
t('LINE の秘密を復号するのは line.gs の getLineConfig_ / handleLineChannelSecret_ / testLineConnection_ だけ（他のファイルは getTenantSecret_(…, \'line\') を呼ばない）', () => {
  fs.readdirSync(SRC).filter(f => f.endsWith('.gs') && f !== 'line.gs').forEach(f => assert.ok(!/getTenantSecret_\([^)]*'line'\)/.test(load(f)), f));
  const src = load('line.gs'); assert.equal((src.match(/getTenantSecret_\(/g) || []).length, 3); });
t('appsscript.json: 新しい Google サービスは使っていない（oauthScopes は変更不要）', () => { const m = JSON.parse(fs.readFileSync(path.join(SRC, 'appsscript.json'), 'utf8')); assert.ok(m.oauthScopes.includes('https://www.googleapis.com/auth/script.external_request')); assert.ok(m.webapp); });

console.log(`\n${pass} passed${process.exitCode ? ' (with failures)' : ''}`);
