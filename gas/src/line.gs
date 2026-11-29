/**
 * line.gs — LINE連携（店舗自身の LINE公式アカウント・Messaging API）
 *
 * 位置づけ（安全設計）:
 *  - settings.line_enabled が文字列 'true' と厳密一致するテナントだけが対象。それ以外（未設定・'false'・'TRUE'・空）では、
 *    秘密の復号、line_* タブの作成・読み書き、api.line.me への通信、連携コードの発行を一切行わない（isLineEnabled_ が全入口の門）。
 *    例外は店舗の明示操作である save_line_credentials / test_line_connection（疎通確認のため bot info を1回呼ぶ）だけ。
 *  - チャネルアクセストークン・チャネルシークレットは tenant_secrets（kind='line'）に暗号化保存。画面・応答・ログ・履歴には出さない。
 *    シークレットを返すのは handleLineChannelSecret_（BRIDGE_TOKEN 認証・lolipop/line_webhook.php 用）だけ。
 *  - LINE の送信はすべて sendLinePush_ に集約（有効・秘密あり・課金OK・dry_run でない・blocked でない・本文あり）。失敗しても throw しない。
 *  - 保存する個人に関する情報は LINE のユーザーID と注文番号のひも付けだけ（表示名・アイコンは取得も保存もしない。住所・電話番号も保存しない）。
 *  - 購入者の「連携済み」判定は line_links の注文番号 → orders の buyer_key で都度引く（buyer_key を line_* タブに保存しない）。
 *
 * タブ（LINE が有効なテナントで必要になったときだけ作る）:
 *   line_codes (code, order_number, created_at, expires_at, used_at, used_by)
 *   line_links (line_user_id, order_number, linked_at)
 *   line_users (line_user_id, status[follow|blocked], followed_at, blocked_at, greeted_at)
 *   line_sends (send_id, line_user_id, order_number, type[greeting|follow|follow2|follow3|thanks|link_result], sent_at, result)
 */

const TOS_LINE_VERSION_ = '1.4';                       // LINE の有効化に必要な規約バージョン
const LINE_API_BASE_ = 'https://api.line.me';
const LINE_BASIC_ID_PATTERN_ = /^@[a-z0-9._-]{3,30}$/i;
const LINE_TOKEN_PATTERN_ = /^[\x21-\x7E]{50,400}$/;   // ASCII 可視文字 50〜400 文字
const LINE_SECRET_PATTERN_ = /^[0-9a-f]{32}$/i;        // チャネルシークレット（16進32文字）
const LINE_USER_ID_PATTERN_ = /^[A-Za-z0-9_-]{10,64}$/;
const LINE_TENANT_ID_PATTERN_ = /^[a-z0-9][a-z0-9_-]{2,29}$/;
const LINE_TEXT_MAX_ = 1000;                           // 店舗が設定する文面の上限
const LINE_PUSH_MAX_ = 5000;                           // LINE の text の上限
const LINE_CODE_TTL_DAYS_ = 30;
const LINE_CODE_PATTERN_ = /^[0-9a-f]{32}$/;
const LINE_CODE_IN_TEXT_ = /連携コード[:：]\s*([0-9a-f]{32})/;
const LINE_LINK_TOKEN_ = /\{\{\s*line_link_url\s*\}\}/;
const LINE_LINK_TOKEN_G_ = /\{\{\s*line_link_url\s*\}\}/g;
const LINE_EVENT_DEDUP_SEC_ = 600;
const LINE_EVENTS_MAX_ = 100;
const LINE_BRIDGE_FAIL_LIMIT_ = 10;
const LINE_BRIDGE_FAIL_WINDOW_SEC_ = 600;
const LINE_BAD_CODE_LIMIT_ = 10;
const LINE_BAD_CODE_WINDOW_SEC_ = 600;

const LINE_REPLY_LINK_OK_ = 'ご注文とLINEの連携が完了しました。';
const LINE_REPLY_LINK_NG_ = '連携コードを確認できませんでした。メールのリンクからもう一度お試しください。';

const LINE_FOLLOW_VARIABLES_ = ['buyer_name', 'shop_name', 'ship_date', 'review_url', 'order_history_url'];
const LINE_THANKS_VARIABLES_ = ['buyer_name', 'shop_name', 'ship_date', 'review_url', 'order_history_url', 'rating', 'coupon_url', 'coupon_valid_until'];
const LINE_SETTING_KEYS_ = ['line_enabled', 'line_follow_mode', 'line_follow_text', 'line_thanks_enabled', 'line_thanks_text', 'line_greeting_text', 'line_friend_coupon_url'];

// 画面の初期表示用の文面（settings に値が無いときだけ画面が使う。保存されるまで送られない）
const LINE_TEXT_DEFAULTS_ = {
  follow_text: '{{buyer_name}} 様\n{{shop_name}}です。{{ship_date}}に発送した商品はお手元に届きましたでしょうか。\nご感想をお聞かせいただけると励みになります。\n{{review_url}}',
  thanks_text: '{{buyer_name}} 様\nご投稿ありがとうございます。\n{{coupon_url}}',
  greeting_text: '友だち追加ありがとうございます。{{shop_name}}です。',
};

const LINE_SHEET_HEADERS_ = {
  line_codes: ['code', 'order_number', 'created_at', 'expires_at', 'used_at', 'used_by'],
  line_links: ['line_user_id', 'order_number', 'linked_at'],
  line_users: ['line_user_id', 'status', 'followed_at', 'blocked_at', 'greeted_at'],
  line_sends: ['send_id', 'line_user_id', 'order_number', 'type', 'sent_at', 'result'],
};

// ===== 有効判定・設定 =====

/** settings.line_enabled が 'true' と厳密一致のときだけ true（'TRUE'・' true'・'1'・未設定・タブ無しは false＝fail-closed）。課金は送信時に sendLinePush_ が確認する */
function isLineEnabled_(tenantId) {
  return getTenantSettingValue_(tenantId, 'line_enabled') === 'true';
}

/** 有効かつ秘密が登録済みのときだけ { token, secret, basic_id, bot_user_id }。それ以外は null（有効でなければ復号しない） */
function getLineConfig_(tenantId) {
  if (!isLineEnabled_(tenantId)) return null;
  let s = null;
  try { s = getTenantSecret_(tenantId, 'line'); } catch (e) { Logger.log(`[${tenantId}] LINE の秘密を読めません（SECRETS_KEY 未設定または破損）`); return null; }
  if (!s || !s.secret || !s.secret.channel_access_token) return null;
  const meta = s.meta || {};
  return { token: String(s.secret.channel_access_token), secret: String(s.secret.channel_secret || ''), basic_id: String(meta.basic_id || ''), bot_user_id: String(meta.bot_user_id || '') };
}

/** 連携URL用のベーシックID（meta のみ読む＝復号しない）。有効でない・未登録なら '' */
function lineBasicId_(tenantId) {
  if (!isLineEnabled_(tenantId)) return '';
  let m = null;
  try { m = getTenantSecretMeta_(tenantId, 'line'); } catch (e) { return ''; }
  const b = m && m.meta ? String(m.meta.basic_id || '') : '';
  return LINE_BASIC_ID_PATTERN_.test(b) ? b : '';
}

/** 規約 v1.4 以降に同意済みか（LINE の有効化の条件） */
function hasAgreedLineTerms_(tenantId) {
  const v = latestTermsVersionFor_(tenantId);
  return !!v && compareTermsVersion_(v, TOS_LINE_VERSION_) >= 0;
}

// ===== シート操作（LINE が有効なテナントだけ。無効なら null を返し、タブを作らない・読まない） =====

function getLineSheet_(tenantId, name, create) {
  if (!isLineEnabled_(tenantId)) return null;
  const hdr = LINE_SHEET_HEADERS_[name];
  if (!hdr) return null;
  const ss = getTenantSpreadsheet(tenantId);
  let sh = ss.getSheetByName(name);
  if (!sh && create) { sh = ss.insertSheet(name); sh.appendRow(hdr); }
  return sh || null;
}

function lineNow_() { return Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss'); }

function lineStr_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  return String(v === undefined || v === null ? '' : v);
}

/** シートをヘッダー名基準のオブジェクト配列にする（_row = シート上の行番号）。sh が null なら [] */
function lineReadRows_(sh) {
  if (!sh) return [];
  const data = sh.getDataRange().getValues();
  if (data.length < 2) return [];
  const hdr = data[0].map(String);
  return data.slice(1).map((r, i) => { const o = { _row: i + 2 }; hdr.forEach((h, j) => { if (h) o[h] = r[j]; }); return o; });
}

function lineHeader_(sh) { return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String); }

function lineAppend_(sh, obj) {
  const hdr = lineHeader_(sh);
  const row = Array(hdr.length).fill('');
  hdr.forEach((h, i) => { if (Object.prototype.hasOwnProperty.call(obj, h)) row[i] = sheetSafeText_(obj[h]); });
  sh.appendRow(row);
}

function lineSetCell_(sh, rowNo, colName, value) {
  const i = lineHeader_(sh).indexOf(colName);
  if (i >= 0) sh.getRange(rowNo, i + 1).setValue(sheetSafeText_(value));
}

function lineCacheGet_(key) { try { return CacheService.getScriptCache().get(key); } catch (e) { return null; } }
function linePut_(key, value, sec) { try { CacheService.getScriptCache().put(key, value, sec); } catch (e) { /* キャッシュ失敗で処理は止めない */ } }

// ===== LINE API =====

/** GET /v2/bot/info。戻り値 { ok, code, info }。トークンはログに出さない */
function lineFetchBotInfo_(token) {
  try {
    const res = UrlFetchApp.fetch(LINE_API_BASE_ + '/v2/bot/info', { method: 'get', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code !== 200) return { ok: false, code: code };
    let info = null;
    try { info = JSON.parse(res.getContentText()); } catch (e) { return { ok: false, code: code }; }
    return (info && typeof info === 'object') ? { ok: true, code: code, info: info } : { ok: false, code: code };
  } catch (e) { return { ok: false, code: 0 }; }
}

function lineRecordSend_(tenantId, userId, orderNumber, type, result) {
  const sh = getLineSheet_(tenantId, 'line_sends', true);
  if (!sh) return;
  lineAppend_(sh, { send_id: Utilities.getUuid(), line_user_id: userId, order_number: String(orderNumber || ''), type: type, sent_at: lineNow_(), result: result });
}

function lineUserIsBlocked_(tenantId, userId) {
  const u = lineReadRows_(getLineSheet_(tenantId, 'line_users', false)).find(r => String(r.line_user_id) === userId);
  return !!u && String(u.status) === 'blocked';
}

function lineHasSent_(tenantId, orderNumber, type) {
  return lineReadRows_(getLineSheet_(tenantId, 'line_sends', false)).some(r => String(r.order_number) === String(orderNumber) && String(r.type) === type && lineStr_(r.result) === 'sent');
}

/**
 * LINE へ push する唯一の入口。
 * 戻り値 { sent:boolean, reason }。reason: line_disabled / not_configured / empty_text / billing_not_allowed / dry_run / blocked / http_error / exception / sent
 * 共通ゲート（1つでも満たさなければ送らない）: 有効・秘密あり・本文あり・課金OK・dry_run でない・blocked でない。失敗しても throw しない（line_sends に error を記録）。
 */
function sendLinePush_(tenantId, cfg, lineUserId, text, type, orderNumber) {
  if (!cfg || !isLineEnabled_(tenantId)) return { sent: false, reason: 'line_disabled' };
  if (!cfg.token) return { sent: false, reason: 'not_configured' };
  const userId = String(lineUserId || '');
  if (!LINE_USER_ID_PATTERN_.test(userId)) return { sent: false, reason: 'no_user' };
  let body = String(text === undefined || text === null ? '' : text);
  if (body.trim() === '') return { sent: false, reason: 'empty_text' };
  if (!billingAllows_(tenantId)) return { sent: false, reason: 'billing_not_allowed' };
  if (isTenantDryRun_(tenantId)) {
    Logger.log(`[DRY_RUN] would push LINE (type=${type} order=${orderNumber || '-'}) tenant=${tenantId}`);
    return { sent: false, reason: 'dry_run' };
  }
  try { if (lineUserIsBlocked_(tenantId, userId)) return { sent: false, reason: 'blocked' }; } catch (e) { return { sent: false, reason: 'exception' }; }
  if (body.length > LINE_PUSH_MAX_) body = body.substring(0, LINE_PUSH_MAX_);
  let code = 0, resText = '', failed = false;
  try {
    const res = UrlFetchApp.fetch(LINE_API_BASE_ + '/v2/bot/message/push', {
      method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + cfg.token },
      payload: JSON.stringify({ to: userId, messages: [{ type: 'text', text: body }] }), muteHttpExceptions: true,
    });
    code = res.getResponseCode();
    resText = String(res.getContentText() || '');
  } catch (e) { failed = true; }
  const ok = !failed && code === 200;
  let result = 'sent';
  if (!ok) {
    const snippet = resText.split(cfg.token).join('').replace(/[\r\n]+/g, ' ').substring(0, 100);
    result = failed ? 'error: exception' : `error: HTTP ${code}${snippet ? ' ' + snippet : ''}`;
  }
  try { lineRecordSend_(tenantId, userId, orderNumber, type, result); } catch (e) { Logger.log(`[${tenantId}] line_sends 記録失敗`); }
  if (!ok) Logger.log(`[${tenantId}] LINE push 失敗 type=${type} order=${orderNumber || '-'} ${failed ? 'exception' : 'HTTP ' + code}`);
  return { sent: ok, reason: ok ? 'sent' : (failed ? 'exception' : 'http_error') };
}

// ===== 連携済みの判定（buyer_key は都度 orders から引く。line_* タブには保存しない） =====

/**
 * 連携の状態を読む。{ buyerUser:{key→line_user_id}, keyOf:{order_number→buyer_key}, linkedUsers:number }
 * key = buyer_key があれば 'b:'+buyer_key、無ければ 'o:'+order_number。blocked のユーザーは除き、同じ key に複数いれば最も新しい連携の1人。
 */
function loadLineLinkState_(tenantId) {
  const st = { buyerUser: {}, keyOf: {}, linkedUsers: 0 };
  if (!isLineEnabled_(tenantId)) return st;
  const links = lineReadRows_(getLineSheet_(tenantId, 'line_links', false));
  if (!links.length) return st;
  const blocked = {};
  lineReadRows_(getLineSheet_(tenantId, 'line_users', false)).forEach(u => { if (String(u.status) === 'blocked') blocked[String(u.line_user_id)] = true; });
  const osh = getTenantSpreadsheet(tenantId).getSheetByName('orders');
  lineReadRows_(osh).forEach(o => { const on = String(o.order_number || ''); if (on && o.buyer_key) st.keyOf[on] = String(o.buyer_key); });
  const sorted = links.map((l, i) => ({ l: l, i: i, at: lineStr_(l.linked_at) })).sort((a, b) => (a.at < b.at ? -1 : (a.at > b.at ? 1 : a.i - b.i)));
  const users = {};
  sorted.forEach(x => {
    const uid = String(x.l.line_user_id || '');
    if (!uid || blocked[uid]) return;
    const on = String(x.l.order_number || '');
    st.buyerUser[lineKeyFor_(st, on, '')] = uid;
    users[uid] = true;
  });
  st.linkedUsers = Object.keys(users).length;
  return st;
}

function lineKeyFor_(st, orderNumber, buyerKey) {
  const bk = buyerKey || st.keyOf[orderNumber] || '';
  return bk ? 'b:' + bk : 'o:' + orderNumber;
}

/** その注文の購入者が連携済みなら LINE ユーザーID、そうでなければ '' */
function lineUserForOrder_(st, orderNumber, buyerKey) {
  return st.buyerUser[lineKeyFor_(st, String(orderNumber || ''), String(buyerKey || ''))] || '';
}

// ===== 連携コード =====

/** 32 文字の小文字16進（UUIDv4 を2つ使う。約116bit）。先頭は必ず a〜f にして、シートが数値として解釈しない（桁落ち・指数表記を避ける）ようにする */
function lineNewCode_() {
  const h = u => String(u).replace(/-/g, '').toLowerCase();
  const a = h(Utilities.getUuid()), b = h(Utilities.getUuid());
  const first = 'abcdef'.charAt(parseInt(a.charAt(0), 16) % 6);
  return first + a.substring(1, 16) + b.substring(0, 16);
}

/**
 * 注文の連携コードを返す（無ければ発行）。注文ごとに1つ。未使用で有効なものがあれば再利用、未使用で期限切れのときだけ新しく発行、
 * 使用済みの注文には新しいコードを出さない（'' を返す）。LINE が有効でなければ何もしない（'' ）。
 */
function getOrCreateLineLinkCode_(tenantId, orderNumber) {
  if (!isLineEnabled_(tenantId)) return '';
  const on = String(orderNumber || '');
  if (!on) return '';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return '';
  try {
    const sh = getLineSheet_(tenantId, 'line_codes', true);
    const now = lineNow_();
    const mine = lineReadRows_(sh).filter(r => String(r.order_number) === on);
    if (mine.some(r => lineStr_(r.used_at) !== '')) return '';
    const live = mine.filter(r => lineStr_(r.expires_at) > now).pop();
    if (live) return String(live.code);
    const code = lineNewCode_();
    lineAppend_(sh, { code: code, order_number: on, created_at: now, expires_at: Utilities.formatDate(new Date(Date.now() + LINE_CODE_TTL_DAYS_ * 86400000), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss'), used_at: '', used_by: '' });
    return code;
  } catch (e) {
    Logger.log(`[${tenantId}] 連携コードの発行に失敗`);
    return '';
  } finally { lock.releaseLock(); }
}

function buildLineLinkUrl_(basicId, code) {
  return `https://line.me/R/oaMessage/${encodeURIComponent(basicId)}/?${encodeURIComponent('連携コード:' + code)}`;
}

/** 実送信用の連携URL。LINE が無効・未設定・発行できないとき '' */
function resolveLineLinkUrl_(tenantId, orderNumber) {
  const basic = lineBasicId_(tenantId);
  if (!basic) return '';
  const code = getOrCreateLineLinkCode_(tenantId, orderNumber);
  return code ? buildLineLinkUrl_(basic, code) : '';
}

/** プレビュー・テスト送信用のサンプル連携URL（コードは発行しない）。LINE が無効・未設定なら '' */
function lineLinkSampleUrl_(tenantId) {
  const basic = lineBasicId_(tenantId);
  return basic ? buildLineLinkUrl_(basic, '0'.repeat(32)) : '';
}

/** 文字列中の {{line_link_url}} を url で置換。url が空なら、本文は含む行を丸ごと削除、件名はトークンだけ除去（applyCouponLine_ と同じ考え方） */
function lineLinkApplyText_(text, url, isSubject) {
  const t = String(text);
  if (!LINE_LINK_TOKEN_.test(t)) return t;
  if (url) return t.replace(LINE_LINK_TOKEN_G_, () => url);
  if (isSubject) return t.replace(LINE_LINK_TOKEN_G_, '').replace(/\s+$/g, '');
  return t.split(/\r?\n/).filter(line => !LINE_LINK_TOKEN_.test(line)).join('\n');
}

/**
 * フォローメールの実送信直前に呼ぶ。件名・本文に {{line_link_url}} が無ければ何もしない（LINE の設定・シートには一切触れない）。
 * あれば、LINE が有効なテナントだけ連携コードを発行（または再利用）して URL を入れ、無効なテナントは行ごと削除する。
 */
function applyLineLinkVars_(tenantId, orderNumber, subject, body) {
  if (!LINE_LINK_TOKEN_.test(subject) && !LINE_LINK_TOKEN_.test(body)) return { subject: subject, body: body };
  const url = resolveLineLinkUrl_(tenantId, orderNumber);
  return { subject: lineLinkApplyText_(subject, url, true), body: lineLinkApplyText_(body, url, false) };
}

// ===== 自動送信（フォロー・お礼）の文脈 =====

/**
 * 1回の実行で使う LINE の文脈。LINE が無効、またはフォロー・お礼のどちらも LINE で送らない設定なら null（何も読まない・何もしない）。
 * 秘密の復号とシートの読み込みは、実際に必要になったときだけ（lineCtxCfg_ / lineCtxUser_）。
 */
function buildLineRunCtx_(tenantId) {
  if (!isLineEnabled_(tenantId)) return null;
  const mode = String(getTenantSettingValue_(tenantId, 'line_follow_mode') || '');
  const followText = String(getTenantSettingValue_(tenantId, 'line_follow_text') || '');
  const thanksText = String(getTenantSettingValue_(tenantId, 'line_thanks_text') || '');
  const followOn = (mode === 'both' || mode === 'line_only') && followText.trim() !== '';
  const thanksOn = getTenantSettingValue_(tenantId, 'line_thanks_enabled') === 'true' && thanksText.trim() !== '';
  if (!followOn && !thanksOn) return null;
  return { tenantId: tenantId, mode: followOn ? mode : '', followText: followText, thanksOn: thanksOn, thanksText: thanksText, _cfg: undefined, _state: null };
}

function lineCtxCfg_(ctx) {
  if (ctx._cfg === undefined) ctx._cfg = getLineConfig_(ctx.tenantId);
  return ctx._cfg;
}

function lineCtxUser_(ctx, orderNumber, buyerKey) {
  if (!ctx._state) ctx._state = loadLineLinkState_(ctx.tenantId);
  return lineUserForOrder_(ctx._state, orderNumber, buyerKey);
}

/** フォローLINEの変数（buyer_name shop_name ship_date review_url order_history_url のみ） */
function lineFollowVars_(mailVars) {
  const v = {};
  LINE_FOLLOW_VARIABLES_.forEach(k => { v[k] = mailVars[k]; });
  return v;
}

function lineRenderText_(text, vars) {
  return renderTemplate_(lineLinkApplyText_(text, '', false), vars);
}

/**
 * フォローLINE（1通目=step 1 / 2・3通目）を、連携済みの購入者へ push する。対象外なら { sent:false, reason }。
 * 文面は line_follow_text。LINE の失敗でも throw しない。
 */
function lineFollowPush_(tenantId, ctx, order, step, mailVars) {
  if (!ctx || !ctx.mode) return { sent: false, reason: 'off' };
  try {
    const cfg = lineCtxCfg_(ctx);
    if (!cfg) return { sent: false, reason: 'not_configured' };
    const userId = lineCtxUser_(ctx, order.order_number, order.buyer_key);
    if (!userId) return { sent: false, reason: 'not_linked' };
    const text = lineRenderText_(ctx.followText, lineFollowVars_(mailVars));
    return sendLinePush_(tenantId, cfg, userId, text, step === 1 ? 'follow' : 'follow' + step, order.order_number);
  } catch (e) {
    Logger.log(`[${tenantId}] lineFollowPush_ error: ${String(e && e.message).substring(0, 100)}`);
    return { sent: false, reason: 'exception' };
  }
}

/** お礼LINE。お礼メールの送信が成功した後にだけ呼ぶ。同じ注文には2回送らない。対象外なら null */
function lineThanksPush_(tenantId, ctx, order, mailVars, couponUrl, couponValidUntil) {
  if (!ctx || !ctx.thanksOn) return null;
  try {
    const cfg = lineCtxCfg_(ctx);
    if (!cfg) return null;
    const userId = lineCtxUser_(ctx, order.order_number, order.buyer_key);
    if (!userId) return null;
    if (lineHasSent_(tenantId, order.order_number, 'thanks')) return null;
    const v = lineFollowVars_(mailVars);
    v.rating = order.review_rating === undefined || order.review_rating === null ? '' : String(order.review_rating);
    v.coupon_url = couponUrl || '';
    v.coupon_valid_until = couponValidUntil || '';
    const text = lineRenderText_(applyCouponLine_(ctx.thanksText, v.coupon_url, false), v);
    return sendLinePush_(tenantId, cfg, userId, text, 'thanks', order.order_number);
  } catch (e) {
    Logger.log(`[${tenantId}] lineThanksPush_ error: ${String(e && e.message).substring(0, 100)}`);
    return null;
  }
}

// ===== Webhook（lolipop/line_webhook.php 経由。BRIDGE_TOKEN 認証） =====

function isLineBridgeThrottled_() { return !!lineCacheGet_('line_bridge_fail_block'); }

function recordLineBridgeFailure_() {
  try {
    const cache = CacheService.getScriptCache();
    const n = (Number(cache.get('line_bridge_fail_count')) || 0) + 1;
    cache.put('line_bridge_fail_count', String(n), LINE_BRIDGE_FAIL_WINDOW_SEC_);
    if (n >= LINE_BRIDGE_FAIL_LIMIT_) {
      cache.put('line_bridge_fail_block', '1', LINE_BRIDGE_FAIL_WINDOW_SEC_);
      cache.remove('line_bridge_fail_count');
      Logger.log(`LINE Webhook の認証失敗が ${LINE_BRIDGE_FAIL_LIMIT_} 回に達したため ${LINE_BRIDGE_FAIL_WINDOW_SEC_} 秒間、不一致を拒否します`);
    }
  } catch (e) { /* 制限の失敗で認証自体は止めない */ }
}

/** BRIDGE_TOKEN の照合。戻り値は '' なら認証OK、それ以外はエラー文字列。正しいトークンは制限中でも通る */
function lineBridgeAuth_(payload) {
  const bridge = PropertiesService.getScriptProperties().getProperty('BRIDGE_TOKEN');
  if (!bridge) return 'not_configured';                                  // fail-closed
  const throttled = isLineBridgeThrottled_();
  if (payload && hash_equals_(String(payload.bridge_token || ''), bridge)) return '';
  if (!throttled) recordLineBridgeFailure_();                            // 数えるのは照合に失敗したものだけ。制限中の不一致は数え増さない
  return 'unauthorized';
}

/** 認証後の共通確認。戻り値 { error } か { tenantId } */
function lineBridgeResolveTenant_(payload) {
  const authErr = lineBridgeAuth_(payload);
  if (authErr) return { error: authErr };
  const tenantId = String(payload.tenant_id || '');
  if (!LINE_TENANT_ID_PATTERN_.test(tenantId)) return { error: 'invalid_tenant' };
  const t = listAllTenants_().find(x => x.tenant_id === tenantId);
  if (!t || (t.status !== 'active' && t.status !== 'setup')) return { error: 'line_disabled' };
  if (!isLineEnabled_(tenantId)) return { error: 'line_disabled' };
  return { tenantId: tenantId };
}

/** チャネルシークレットを返す唯一の経路（lolipop/line_webhook.php の署名検証用）。応答はログに出さない */
function handleLineChannelSecret_(payload) {
  try {
    const r = lineBridgeResolveTenant_(payload || {});
    if (r.error) return { ok: false, error: r.error };
    let s = null;
    try { s = getTenantSecret_(r.tenantId, 'line'); } catch (e) { return { ok: false, error: 'line_disabled' }; }
    if (!s || !s.secret || !s.secret.channel_secret) return { ok: false, error: 'line_disabled' };
    return { ok: true, channel_secret: String(s.secret.channel_secret) };
  } catch (e) { return { ok: false, error: 'internal_error' }; }
}

function lineEventSeen_(tenantId, eventId) {
  const id = String(eventId || '');
  if (!id || id.length > 100) return false;
  const key = `LINE_EVT__${tenantId}__${id}`;
  if (lineCacheGet_(key)) return true;
  linePut_(key, '1', LINE_EVENT_DEDUP_SEC_);
  return false;
}

function handleLineWebhook_(payload) {
  try {
    payload = payload || {};
    const r = lineBridgeResolveTenant_(payload);
    if (r.error) return { ok: false, error: r.error };
    const tenantId = r.tenantId;
    const cfg = getLineConfig_(tenantId);
    if (!cfg) return { ok: false, error: 'line_disabled' };
    if (cfg.bot_user_id && String(payload.destination || '') !== cfg.bot_user_id) return { ok: false, error: 'destination_mismatch' };
    const events = Array.isArray(payload.events) ? payload.events.slice(0, LINE_EVENTS_MAX_) : [];
    let processed = 0, duplicate = 0;
    events.forEach(ev => {
      try {
        if (!ev || typeof ev !== 'object') return;
        if (lineEventSeen_(tenantId, ev.webhookEventId)) { duplicate++; return; }
        lineHandleEvent_(tenantId, cfg, ev);
        processed++;
      } catch (e) { Logger.log(`[${tenantId}] LINE イベント処理エラー type=${ev && ev.type}`); }   // 1件の失敗で他を止めない
    });
    return { ok: true, processed: processed, duplicate: duplicate };
  } catch (e) { return { ok: false, error: 'internal_error' }; }
}

function lineHandleEvent_(tenantId, cfg, ev) {
  const src = ev.source || {};
  const userId = String(src.userId || '');
  if (!LINE_USER_ID_PATTERN_.test(userId)) return;
  if (src.type && src.type !== 'user') return;                          // 1:1 トークだけ（グループ等は無視）
  if (ev.type === 'follow') return lineOnFollow_(tenantId, cfg, userId);
  if (ev.type === 'unfollow') return lineOnUnfollow_(tenantId, userId);
  if (ev.type === 'message' && ev.message && ev.message.type === 'text') return lineOnMessage_(tenantId, cfg, userId, String(ev.message.text || ''));
}

/** line_users の1行を作る／更新する。戻り値は更新後の行（greeted_at を含む） */
function lineUpsertUser_(tenantId, userId, patch) {
  const sh = getLineSheet_(tenantId, 'line_users', true);
  const row = lineReadRows_(sh).find(r => String(r.line_user_id) === userId);
  if (row) {
    Object.keys(patch).forEach(k => lineSetCell_(sh, row._row, k, patch[k]));
    return Object.assign({}, row, patch);
  }
  const rec = Object.assign({ line_user_id: userId, status: 'follow', followed_at: '', blocked_at: '', greeted_at: '' }, patch);
  lineAppend_(sh, rec);
  return rec;
}

function lineGreetingText_(tenantId) {
  const base = String(getTenantSettingValue_(tenantId, 'line_greeting_text') || '').trim();
  if (!base) return '';
  const cu = validateCouponUrl_(getTenantSettingValue_(tenantId, 'line_friend_coupon_url'));
  return cu.ok && cu.value ? base + '\n' + cu.value : base;
}

function lineOnFollow_(tenantId, cfg, userId) {
  const now = lineNow_();
  const u = lineUpsertUser_(tenantId, userId, { status: 'follow', followed_at: now, blocked_at: '' });   // 再フォロー（ブロック解除）でも follow に戻す
  if (lineStr_(u.greeted_at) !== '') return;                                                              // あいさつは1ユーザーに1回だけ
  let text = lineGreetingText_(tenantId);
  if (!text) return;
  text = lineRenderText_(text, { shop_name: lineShopName_(tenantId) });
  const r = sendLinePush_(tenantId, cfg, userId, text, 'greeting', '');
  if (r.sent) lineUpsertUser_(tenantId, userId, { greeted_at: lineNow_() });
}

function lineShopName_(tenantId) {
  try { return getRmsCredentials(tenantId).shop_name || ''; } catch (e) { return ''; }
}

function lineOnUnfollow_(tenantId, userId) {
  lineUpsertUser_(tenantId, userId, { status: 'blocked', blocked_at: lineNow_() });                      // 以後このユーザーには送らない
}

function lineOnMessage_(tenantId, cfg, userId, text) {
  if (text.indexOf('連携コード') < 0) return;                                                             // コードが無いメッセージには何も返さない
  const u = lineReadRows_(getLineSheet_(tenantId, 'line_users', false)).find(r => String(r.line_user_id) === userId);
  if (!u || String(u.status) === 'blocked') lineUpsertUser_(tenantId, userId, { status: 'follow', followed_at: u ? lineStr_(u.followed_at) : lineNow_(), blocked_at: '' });   // メッセージが届く＝ブロックしていない
  const m = LINE_CODE_IN_TEXT_.exec(text);
  const res = m ? redeemLineLinkCode_(tenantId, userId, m[1]) : redeemLineLinkCode_(tenantId, userId, '');   // 「連携コード」とあるのに形式が不正なら失敗として数える
  sendLinePush_(tenantId, cfg, userId, res.ok ? LINE_REPLY_LINK_OK_ : LINE_REPLY_LINK_NG_, 'link_result', res.ok ? res.order_number : '');
}

function lineBadCodeKey_(tenantId, userId) { return `LINE_BAD__${tenantId}__${userId}`; }

function lineBadCodeThrottled_(tenantId, userId) { return (Number(lineCacheGet_(lineBadCodeKey_(tenantId, userId))) || 0) >= LINE_BAD_CODE_LIMIT_; }

function lineBadCodeRecord_(tenantId, userId) {
  const key = lineBadCodeKey_(tenantId, userId);
  linePut_(key, String((Number(lineCacheGet_(key)) || 0) + 1), LINE_BAD_CODE_WINDOW_SEC_);
}

/**
 * 連携コードを使う。そのテナントの line_codes だけを見る（他テナントのコードは見つからない＝拒否）。
 * 戻り値 { ok:true, order_number } | { ok:false, error }。error: line_disabled / rate_limited / invalid_code / busy
 * 無効コードの試行はユーザーごとに 600 秒で 10 回まで（超えたら 600 秒は処理せず失敗を返す）。LockService で同時利用を防ぐ。
 */
function redeemLineLinkCode_(tenantId, lineUserId, code) {
  if (!isLineEnabled_(tenantId)) return { ok: false, error: 'line_disabled' };
  const userId = String(lineUserId || '');
  if (!LINE_USER_ID_PATTERN_.test(userId)) return { ok: false, error: 'invalid_code' };
  if (lineBadCodeThrottled_(tenantId, userId)) return { ok: false, error: 'rate_limited' };
  const c = String(code || '');
  if (!LINE_CODE_PATTERN_.test(c)) { lineBadCodeRecord_(tenantId, userId); return { ok: false, error: 'invalid_code' }; }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: 'busy' };
  try {
    const codes = getLineSheet_(tenantId, 'line_codes', true);
    const row = lineReadRows_(codes).find(r => String(r.code) === c);
    const now = lineNow_();
    if (!row || lineStr_(row.used_at) !== '' || lineStr_(row.expires_at) <= now) { lineBadCodeRecord_(tenantId, userId); return { ok: false, error: 'invalid_code' }; }
    lineSetCell_(codes, row._row, 'used_at', now);
    lineSetCell_(codes, row._row, 'used_by', userId);
    const links = getLineSheet_(tenantId, 'line_links', true);
    const on = String(row.order_number);
    const exists = lineReadRows_(links).some(l => String(l.line_user_id) === userId && String(l.order_number) === on);
    if (!exists) lineAppend_(links, { line_user_id: userId, order_number: on, linked_at: now });
    return { ok: true, order_number: on };
  } catch (e) {
    return { ok: false, error: 'invalid_code' };
  } finally { lock.releaseLock(); }
}

// ===== 送信数・連携数 =====

/** 今月（JST）の LINE 送信数（line_sends の sent）と連携ユーザー数（blocked を除く）。LINE が無効なら 0（タブを読まない） */
function getLineMonthlyStats_(tenantId) {
  const out = { month_sent: 0, linked_users: 0 };
  if (!isLineEnabled_(tenantId)) return out;
  const ym = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd').slice(0, 7);
  lineReadRows_(getLineSheet_(tenantId, 'line_sends', false)).forEach(r => {
    if (lineStr_(r.result) === 'sent' && lineStr_(r.sent_at).slice(0, 7) === ym) out.month_sent++;
  });
  out.linked_users = loadLineLinkState_(tenantId).linkedUsers;
  return out;
}

/** 受注一覧用: 連携済みの購入者の注文番号の集合。LINE が無効なら空（タブを読まない）。buyer_key はサーバー内でのみ使い、応答には含めない */
function lineLinkedOrderSet_(tenantId) {
  const set = new Set();
  if (!isLineEnabled_(tenantId)) return set;
  const st = loadLineLinkState_(tenantId);
  if (!Object.keys(st.buyerUser).length) return set;
  const osh = getTenantSpreadsheet(tenantId).getSheetByName('orders');
  lineReadRows_(osh).forEach(o => {
    const on = String(o.order_number || '');
    if (on && lineUserForOrder_(st, on, String(o.buyer_key || ''))) set.add(on);
  });
  return set;
}

/** 分析用: LINE が有効なときだけ line_links / line_sends を読む。無効なら null */
function readLineAnalyticsData_(tenantId) {
  if (!isLineEnabled_(tenantId)) return null;
  const st = loadLineLinkState_(tenantId);
  return {
    linked_users: st.linkedUsers,
    links: lineReadRows_(getLineSheet_(tenantId, 'line_links', false)).map(l => ({ linked_at: lineStr_(l.linked_at) })),
    sends: lineReadRows_(getLineSheet_(tenantId, 'line_sends', false)).map(s => ({ sent_at: lineStr_(s.sent_at), result: lineStr_(s.result) })),
  };
}

// ===== 店舗画面 API（webapp.gs の handleTenantAction_ から。tenantId はトークンから解決したものだけ） =====

function lineWebhookUrl_(tenantId) {
  const base = String(PropertiesService.getScriptProperties().getProperty('LINE_WEBHOOK_BASE_URL') || '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^\s]+$/.test(base) ? `${base}/line_webhook.php?t=${encodeURIComponent(tenantId)}` : '';
}

/** 設定の取得。トークン・シークレットは返さない（登録済みかどうかだけ） */
function getLineSettings_(tenantId) {
  const m = settingMap_(tenantId);
  const meta = getTenantSecretMeta_(tenantId, 'line');
  const stats = getLineMonthlyStats_(tenantId);
  return {
    ok: true,
    enabled: m.line_enabled === 'true',
    configured: !!meta,
    basic_id: meta && meta.meta ? String(meta.meta.basic_id || '') : '',
    follow_mode: m.line_follow_mode === 'both' || m.line_follow_mode === 'line_only' ? m.line_follow_mode : '',
    follow_text: m.line_follow_text || '',
    thanks_enabled: m.line_thanks_enabled === 'true',
    thanks_text: m.line_thanks_text || '',
    greeting_text: m.line_greeting_text || '',
    friend_coupon_url: m.line_friend_coupon_url || '',
    webhook_url: lineWebhookUrl_(tenantId),
    month_sent: stats.month_sent,
    linked_users: stats.linked_users,
    terms_ok: hasAgreedLineTerms_(tenantId),
    terms: { current: TERMS_VERSION, required: TOS_LINE_VERSION_, agreed: latestTermsVersionFor_(tenantId) },
    variables: LINE_FOLLOW_VARIABLES_,
    thanks_variables: LINE_THANKS_VARIABLES_,
    defaults: LINE_TEXT_DEFAULTS_,
  };
}

/** チャネルアクセストークン・チャネルシークレットの登録。保存前に bot info を1回呼んで疎通確認する。応答に秘密は含めない */
function saveLineCredentials_(tenantId, payload) {
  payload = payload || {};
  const basic = String(payload.basic_id === undefined || payload.basic_id === null ? '' : payload.basic_id).trim();
  const token = String(payload.channel_access_token === undefined || payload.channel_access_token === null ? '' : payload.channel_access_token).trim();
  const secret = String(payload.channel_secret === undefined || payload.channel_secret === null ? '' : payload.channel_secret).trim();
  if (!LINE_BASIC_ID_PATTERN_.test(basic)) return { ok: false, error: 'bad_basic_id' };
  if (!LINE_TOKEN_PATTERN_.test(token)) return { ok: false, error: 'bad_channel_access_token' };
  if (!LINE_SECRET_PATTERN_.test(secret)) return { ok: false, error: 'bad_channel_secret' };
  const r = lineFetchBotInfo_(token);                              // 保存前の疎通確認（店舗の明示操作）
  if (!r.ok) return { ok: false, error: 'line_auth_failed' };
  let remote = String(r.info.basicId || '');
  if (remote && remote.charAt(0) !== '@') remote = '@' + remote;
  if (remote.toLowerCase() !== basic.toLowerCase()) return { ok: false, error: 'basic_id_mismatch' };
  putTenantSecret_(tenantId, 'line', { channel_access_token: token, channel_secret: secret.toLowerCase() }, { basic_id: remote, bot_user_id: String(r.info.userId || ''), updated_by: 'store:' + tenantId });
  return { ok: true, basic_id: remote, display_name: String(r.info.displayName || '') };
}

/** 登録済みのトークンで bot info を取得する（取得のみ・送信しない）。有効化前でも店舗が疎通確認できる（店舗の明示操作） */
function testLineConnection_(tenantId) {
  let s = null;
  try { s = getTenantSecret_(tenantId, 'line'); } catch (e) { return { ok: false, error: 'not_configured' }; }
  if (!s || !s.secret || !s.secret.channel_access_token) return { ok: false, error: 'not_configured' };
  const r = lineFetchBotInfo_(String(s.secret.channel_access_token));
  if (!r.ok) return { ok: false, error: 'line_auth_failed' };
  return { ok: true, basic_id: String(r.info.basicId || ''), display_name: String(r.info.displayName || '') };
}

function lineSettingSnapshot_(tenantId) {
  const m = settingMap_(tenantId);
  const out = {};
  LINE_SETTING_KEYS_.forEach(k => { out[k] = m[k] === undefined ? '' : m[k]; });
  return out;
}

/** LINE 設定の保存。有効化には秘密の登録と規約 v1.4 以上への同意が必要。履歴（kind 'line'）に秘密は入れない */
function saveLineSettings_(tenantId, payload) {
  payload = payload || {};
  const cur = settingMap_(tenantId);
  const bool = (v, curV) => v === undefined ? curV === 'true' : (v === true || v === 'true');
  const str = (v, curV) => v === undefined || v === null ? String(curV || '') : v;
  const enabled = bool(payload.enabled, cur.line_enabled);
  const thanksOn = bool(payload.thanks_enabled, cur.line_thanks_enabled);
  const mode = str(payload.follow_mode, cur.line_follow_mode);
  if (typeof mode !== 'string' || ['', 'both', 'line_only'].indexOf(mode) < 0) return { ok: false, error: 'bad_follow_mode' };
  const texts = { follow_text: str(payload.follow_text, cur.line_follow_text), thanks_text: str(payload.thanks_text, cur.line_thanks_text), greeting_text: str(payload.greeting_text, cur.line_greeting_text) };
  for (const k of Object.keys(texts)) {
    if (typeof texts[k] !== 'string') return { ok: false, error: 'bad_text', field: k };
    if (texts[k].length > LINE_TEXT_MAX_) return { ok: false, error: 'text_too_long', field: k };
  }
  if (mode !== '' && texts.follow_text.trim() === '') return { ok: false, error: 'follow_text_required' };
  if (thanksOn && texts.thanks_text.trim() === '') return { ok: false, error: 'thanks_text_required' };
  const cu = validateCouponUrl_(str(payload.friend_coupon_url, cur.line_friend_coupon_url));
  if (!cu.ok) return { ok: false, error: cu.error };
  if (enabled) {
    if (!getTenantSecretMeta_(tenantId, 'line')) return { ok: false, error: 'not_configured' };
    if (!hasAgreedLineTerms_(tenantId)) return { ok: false, error: 'terms_required' };
  }
  const writes = {
    line_enabled: enabled ? 'true' : 'false', line_follow_mode: mode, line_follow_text: texts.follow_text,
    line_thanks_enabled: thanksOn ? 'true' : 'false', line_thanks_text: texts.thanks_text, line_greeting_text: texts.greeting_text, line_friend_coupon_url: cu.value,
  };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: 'busy' };
  try {
    const before = lineSettingSnapshot_(tenantId);
    Object.keys(writes).forEach(k => {
      const r = setTenantSettingValueAdmin_(tenantId, k, writes[k]);
      if (!r.ok) throw new Error('write_failed:' + k);
    });
    invalidateTenantConfigCache_(tenantId);
    const after = lineSettingSnapshot_(tenantId);
    const b = {}, a = {};
    Object.keys(after).forEach(k => { if (String(after[k]) !== String(before[k])) { b[k] = before[k]; a[k] = after[k]; } });
    const historyId = Object.keys(a).length ? appendSettingsHistory_(tenantId, 'store:' + tenantId, 'line', b, a) : '';
    return { ok: true, history_id: historyId };
  } catch (e) {
    return { ok: false, error: 'internal_error' };
  } finally { lock.releaseLock(); }
}
