/**
 * mailer.gs — メール配信（あんしんメルアドSMTPブリッジ経由）
 *
 * 店舗情報（差出人・署名・問い合わせURL）は tenant.gs の
 * getRmsCredentials() が api_key シートから全自動導出する。
 */

function sendViaBridge_(tenantId, to, fromEmail, fromName, subject, body, htmlBody, replyTo, ccEmail) {
  const props  = PropertiesService.getScriptProperties();
  const url    = props.getProperty('BRIDGE_URL');
  const secret = props.getProperty('BRIDGE_SECRET');
  if (!url || !secret) throw new Error('BRIDGE_URL/BRIDGE_SECRET未設定');

  const payload = {
    tenant_id:  tenantId,
    to:         to,
    from_email: fromEmail,
    from_name:  fromName,
    subject:    subject,
    body:       body,
    html_body:  htmlBody || '',
    reply_to:   replyTo  || fromEmail,
    cc:         ccEmail  || '',
  };
  // 店舗がセルフ登録した SMTP 認証があれば同梱する（ブリッジ側は payload 優先・無ければ config.php のテナント設定）。
  // これにより店舗追加ごとの config.php 編集・WinSCP アップロードが不要になる。通信は HTTPS＋共有シークレット。
  const smtp = getTenantSecret_(tenantId, 'smtp');
  if (smtp) { payload.smtp_user = smtp.secret.smtp_user; payload.smtp_pass = smtp.secret.smtp_pass; }

  const res = UrlFetchApp.fetch(url, {
    method:             'post',
    contentType:        'application/json',
    headers:            { 'X-Bridge-Token': secret },
    payload:            JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  const code    = res.getResponseCode();
  const bodyRes = JSON.parse(res.getContentText());
  if (code !== 200 || !bodyRes.ok) {
    throw new Error(`Bridge error ${code}: ${JSON.stringify(bodyRes)}`);
  }
  return bodyRes;
}

// =========================================================
// フォローメール（発送後N日後、Nは settings.follow_days_after_ship）
// =========================================================
// opts.lineCtx: LINE の文脈（buildLineRunCtx_。undefined ならここで作る。null なら LINE は使わない）。LINE が無効なテナントでは常に null で、従来と完全に同じ動き
function sendFollowMail(tenantId, order, opts) {
  const ss    = getTenantSpreadsheet(tenantId);
  const sends = ss.getSheetByName('sends');
  if (alreadySent_(sends, order.order_number, 'follow')) return;

  const creds = getRmsCredentials(tenantId);
  const tpl   = getTenantTemplateRaw_(tenantId, 'follow_v1');
  if (!tpl) {
    Logger.log(`[${tenantId}] sendFollowMail: templates タブ or follow_v1 が見つからないためスキップ（fail-closed） order=${order.order_number}`);
    return;
  }

  const vars    = buildFollowMailVars_(order, creds);
  let subject   = renderTemplate_(tpl.subject, vars);
  let body      = renderTemplate_(tpl.body, vars);
  const to      = resolveRecipient_(order.masked_email);

  if (isTenantDryRun_(tenantId)) {
    Logger.log(`[DRY_RUN] would send follow mail to ${to} (order=${order.order_number}) subject=${subject}`);
    return;
  }

  const lineCtx = (opts && opts.lineCtx !== undefined) ? opts.lineCtx : buildLineRunCtx_(tenantId);
  // LINE のみ（連携済みの人にはLINEだけ）: 先に LINE を送り、成功したらメールは送らず sends に記録する（以後の重複判定・2通目以降の判定が従来どおり働く）。失敗したら従来どおりメール
  if (lineCtx && lineCtx.mode === 'line_only' && lineFollowPush_(tenantId, lineCtx, order, 1, vars).sent) {
    recordSend_(sends, order.order_number, order.buyer_key, 'follow', 'line_follow', 'sent');
    return { line: true };
  }
  const lk = applyLineLinkVars_(tenantId, order.order_number, subject, body);   // {{line_link_url}} を含むときだけ。実送信のときだけ連携コードを発行する
  subject = lk.subject; body = lk.body;

  let result;
  try {
    result = sendViaBridge_(
      tenantId, to,
      creds.from_email, creds.from_name,
      subject, body, '', creds.reply_to, creds.cc_email
    );
    recordSend_(sends, order.order_number, order.buyer_key, 'follow', 'follow_v1', 'sent');
  } catch(e) {
    recordSend_(sends, order.order_number, order.buyer_key, 'follow', 'follow_v1', `error: ${e.message}`);
    throw e;
  }
  // メールとLINEの両方: メールを送った後に LINE。LINE の失敗はメールの結果に影響させない
  if (lineCtx && lineCtx.mode === 'both') lineFollowPush_(tenantId, lineCtx, order, 1, vars);
  return result;
}

function buildFollowMailVars_(order, creds) {
  return {
    buyer_name:     order.buyer_name || 'お客様',
    shop_name:      creds.shop_name,
    ship_date:      formatShipDateJa_(order.ship_date),
    shop_signature: creds.shop_signature,
    review_url:     buildReviewUrl_(order.order_number),
    order_history_url: buildOrderHistoryUrl_(order.order_date),
  };
}

/**
 * ship_date（Date型/文字列いずれも可）を「yyyy/MM/dd」の日本語向け表記に整形する。
 * 値が無い/不正な場合は「先日」を返す（文面が破綻しないためのフォールバック）。
 */
function formatShipDateJa_(value) {
  const str = toJstDateString_(value); // config.gs の既存関数（yyyy-MM-dd を返す）
  if (!str) return '先日';
  return str.replace(/-/g, '/');
}

/**
 * 対象注文のレビュー投稿画面への直リンクを生成する。
 * key=注文番号のみ指定（subkey=内部商品IDは未保持のため省略。省略時は
 * 注文単位のレビュー画面に遷移し、そこから対象商品のレビューを書ける）。
 */
function buildReviewUrl_(orderNumber) {
  return `https://manager.review.rakuten.co.jp/?menu=write&act=id&service_id=1&key=${encodeURIComponent(orderNumber)}`;
}

/** 楽天の購入履歴トップ（注文日が不明なときのフォールバック先。flyer の QR のリンク先も同じ） */
const ORDER_HISTORY_TOP_URL_ = 'https://order.my.rakuten.co.jp/';

/**
 * 購入履歴の「その注文の年月」だけを表示する一覧への URL（{{order_history_url}}）。
 * orderDate は Date / 'yyyy-MM-dd' 文字列（toJstDateString_ で正規化）。空・不正ならトップ URL。
 * ※ 楽天の公式仕様としては非公開。docs/SETTINGS.md の「購入履歴URL」を参照。
 */
function buildOrderHistoryUrl_(orderDate) {
  const d = toJstDateString_(orderDate);
  if (!d || !isValidYmdStr_(d)) return ORDER_HISTORY_TOP_URL_;
  return `https://order.my.rakuten.co.jp/purchase-history/order-list?order_year=${d.slice(0, 4)}&order_month=${d.slice(5, 7)}`;
}

// =========================================================
// クーポンメール
// =========================================================
// opts.recordType: sends に記録する type（既定 'coupon'。検証時は 'coupon_test' を渡すと本番の重複判定を汚さない）
function sendCouponMail(tenantId, order, coupon, opts) {
  const recordType = (opts && opts.recordType) || 'coupon';
  const ss    = getTenantSpreadsheet(tenantId);
  const sends = ss.getSheetByName('sends');
  if (alreadySent_(sends, order.order_number, recordType)) return;

  const creds = getRmsCredentials(tenantId);
  const tpl   = getTenantTemplateRaw_(tenantId, 'coupon_v1');
  if (!tpl) {
    Logger.log(`[${tenantId}] sendCouponMail: templates タブ or coupon_v1 が見つからないためスキップ（fail-closed） order=${order.order_number}`);
    return;
  }

  const vars    = buildCouponMailVars_(order, coupon, creds);
  const subject = renderTemplate_(tpl.subject, vars);
  const body    = renderTemplate_(tpl.body, vars);
  const to      = resolveRecipient_(order.masked_email);

  if (isTenantDryRun_(tenantId)) {
    Logger.log(`[DRY_RUN] would send coupon mail to ${to} (order=${order.order_number}, coupon=${coupon.coupon_id}) subject=${subject}`);
    return;
  }

  let result;
  try {
    result = sendViaBridge_(
      tenantId, to,
      creds.from_email, creds.from_name,
      subject, body, '', creds.reply_to, creds.cc_email
    );
    recordSend_(sends, order.order_number, order.buyer_key, recordType, 'coupon_v1', 'sent');
  } catch(e) {
    recordSend_(sends, order.order_number, order.buyer_key, recordType, 'coupon_v1', `error: ${e.message}`);
    throw e;
  }
  return result;
}

function buildCouponMailVars_(order, coupon, creds) {
  return {
    buyer_name:         order.buyer_name || 'お客様',
    shop_name:          creds.shop_name,
    discount:           (coupon.discount !== undefined && coupon.discount !== null) ? coupon.discount : '',
    coupon_valid_until: coupon.valid_until,
    coupon_get_url:     coupon.get_url || '',
    shop_signature:     creds.shop_signature,
  };
}

/**
 * 一時措置: 本番送信手前の監査で ship_date 不整合等が見つかった注文番号を、
 * 原因調査が終わるまで一時的にフォローメール対象から除外するための緊急ブレーキ。
 * Script Properties の EXCLUDE_ORDERS（カンマ区切りの order_number、未設定なら除外なし）を読む。
 * 恒久対応ではない。原因判明後は EXCLUDE_ORDERS を空にして通常運用に戻すこと。
 */
function getExcludedOrderNumbers_() {
  const raw = PropertiesService.getScriptProperties().getProperty('EXCLUDE_ORDERS');
  if (!raw) return new Set();
  return new Set(raw.split(',').map(s => s.trim()).filter(Boolean));
}

// 発送後N日経過した未送信フォローメールを全件処理（Nは settings.follow_days_after_ship）
function sendPendingMails(tenantId) {
  const ss     = getTenantSpreadsheet(tenantId);
  const orders = ss.getSheetByName('orders');
  const data   = orders.getDataRange().getValues();
  const header = data[0];
  const idx    = col => header.indexOf(col);
  const now    = new Date();

  const goLiveDate = getTenantGoLiveDate_(tenantId);
  if (!goLiveDate) {
    Logger.log(`[${tenantId}] sendPendingMails: settings.go_live_date 未設定のため全スキップ（fail-closed）`);
    return;
  }

  const followDays = getFollowDaysAfterShip_(tenantId);
  if (followDays === null) {
    Logger.log(`[${tenantId}] sendPendingMails: settings.follow_days_after_ship 未設定/不正のため全スキップ（fail-closed）`);
    return;
  }

  const excludedOrders = getTenantExcludedOrders_(tenantId);
  const followTrigger = getFollowTrigger_(tenantId);

  // 1回の実行で送る上限（settings.max_sends_per_run、既定50）。超過分は次回以降に回る。送信済みは sends で冪等
  const maxSends = getMaxSendsPerRun_(tenantId);
  let attempted = 0, deferred = 0;
  const sentSet = new Set(ss.getSheetByName('sends').getDataRange().getValues().slice(1)
    .filter(r => r[3] === 'follow' && !String(r[6]).startsWith('error')).map(r => r[1]));

  // 送信除外（settings の exclude_item_codes / follow_min_amount / follow_repeat_suppress_days）。既定（空）では何も除外しない＝従来と同じ
  const exRules = getFollowExclusionRules_(tenantId);
  const exActive = followExclusionActive_(exRules);
  const exCtx = exActive ? buildFollowExclusionCtx_(ss, exRules, now) : null;
  const exSkipped = {};
  const cellOf = (row, name) => { const i = idx(name); return i >= 0 ? row[i] : ''; };
  const lineCtx = buildLineRunCtx_(tenantId);   // LINE が無効なテナントは null（以降 LINE の処理は一切走らない）

  data.slice(1).forEach(row => {
    if (!row[idx('order_number')]) return;
    const orderNumber = row[idx('order_number')];
    if (sentSet.has(orderNumber)) return;

    if (excludedOrders.has(orderNumber)) {
      Logger.log(`[${tenantId}] sendPendingMails: EXCLUDE_ORDERS設定によりスキップ（一時措置） order=${orderNumber}`);
      return;
    }

    if (row[idx('status')] === 'cancelled') return;
    const shipDate = row[idx('ship_date')];
    if (!shipDate) return;
    if (!isOnOrAfterGoLiveDate_(shipDate, goLiveDate)) return; // GO_LIVE_DATEより前に発送された注文は対象外（当日は含む）

    // 日数の起点: follow_trigger 未設定/'ship' は ship_date そのもの（従来どおり）。'delivered' は配送完了日→到着推定日→発送日＋既定日数
    const baseDate = followBaseDate_({ ship_date: shipDate, delivered_at: cellOf(row, 'delivered_at'), est_delivery_date: cellOf(row, 'est_delivery_date') }, followTrigger);
    const diffDays = Math.floor((now - new Date(baseDate)) / (1000 * 60 * 60 * 24));
    if (diffDays < followDays) return;

    if (exActive) {
      const reason = followExclusionReason_({ order_number: orderNumber, item_code: cellOf(row, 'item_code'), amount: cellOf(row, 'amount'), buyer_key: cellOf(row, 'buyer_key') }, exRules, exCtx);
      if (reason) { exSkipped[reason] = (exSkipped[reason] || 0) + 1; return; }
    }

    if (attempted >= maxSends) { deferred++; return; }

    const order = {
      order_number: row[idx('order_number')],
      masked_email: row[idx('masked_email')],
      buyer_key:    row[idx('buyer_key')],
      buyer_name:   row[idx('buyer_name')] || '',
      ship_date:    shipDate,
      order_date:   cellOf(row, 'order_date'),
      status:       row[idx('status')],
    };

    try {
      if (sendFollowMail(tenantId, order, { lineCtx: lineCtx })) {               // 実送信できたものだけ数える（dry_run は数えない。LINE のみで送った分も数える）
        attempted++;
        if (exCtx) followCtxRecordSent_(exCtx, order.buyer_key, order.order_number);
      }
    } catch(e) {
      attempted++;                                         // 失敗も1回分に数える（同じ失敗を大量に繰り返さない）
      Logger.log(`sendFollowMail error [${order.order_number}]: ${e.message}`);
    }
  });
  if (deferred) Logger.log(`[${tenantId}] sendPendingMails: 上限 ${maxSends} 件に達したため ${deferred} 件は次回以降に送信`);
  if (Object.keys(exSkipped).length) Logger.log(`[${tenantId}] sendPendingMails: 送信除外 ${JSON.stringify(exSkipped)}`);

  // 2通目・3通目（既定オフ。follow_steps_since 未設定なら何もしない）。上限は1〜3通目の合計で共有。失敗しても後続（レビューお礼）に影響させない
  try {
    sendPendingFollowSteps_(tenantId, { remaining: Math.max(0, maxSends - attempted), lineCtx: lineCtx }, now);
  } catch(e) {
    Logger.log(`[${tenantId}] sendPendingFollowSteps_ error: ${e.message}`);
  }
}

// =========================================================
// 送信除外ルール（フォローメールにだけ効く。レビューお礼には効かない）
//   exclude_item_codes ............ 商品管理番号（カンマ区切り）。orders.item_code（注文の1つ目の商品）と完全一致（大文字小文字を区別しない）
//   follow_min_amount ............. この金額未満の注文は送らない（空・0=制限なし。amount が空・数値でない注文は判定できないので除外しない）
//   follow_repeat_suppress_days ... 同じ buyer_key へ別の注文で直近この日数以内に follow/follow2/follow3 を送信済みなら1通目を送らない
// 不正な設定値は無視する（＝除外しない）。
// =========================================================
const FOLLOW_ITEM_CODE_PATTERN_ = /^[A-Za-z0-9_-]{1,64}$/;
const FOLLOW_ITEM_CODES_MAX_ = 200;
const FOLLOW_MIN_AMOUNT_MAX_ = 9999999;
const FOLLOW_REPEAT_DAYS_MAX_ = 365;

/** 商品管理番号の入力（文字列 or 配列）を正規化。戻り値 { ok:true, codes:[...] } | { ok:false }。重複（大文字小文字無視）は除く */
function parseFollowItemCodes_(raw) {
  const parts = Array.isArray(raw) ? raw.map(String) : String(raw === null || raw === undefined ? '' : raw).split(/[,\n\r、，]/);
  const seen = {}, codes = [];
  for (let i = 0; i < parts.length; i++) {
    const c = String(parts[i]).trim();
    if (c === '') continue;
    if (!FOLLOW_ITEM_CODE_PATTERN_.test(c)) return { ok: false };
    const k = c.toLowerCase();
    if (seen[k]) continue;
    seen[k] = true; codes.push(c);
  }
  if (codes.length > FOLLOW_ITEM_CODES_MAX_) return { ok: false };
  return { ok: true, codes: codes };
}

/** 整数の範囲検証。'' / null は ok・value=0。戻り値 { ok, value } */
function parseFollowIntRange_(raw, max) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return { ok: true, value: 0 };
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return { ok: false };
  const n = Number(s);
  if (n < 0 || n > max) return { ok: false };
  return { ok: true, value: n };
}

/** テナントの送信除外ルール。{ item_codes:[小文字], min_amount:number, repeat_days:number }（0・空配列＝その除外なし） */
function getFollowExclusionRules_(tenantId) {
  const rules = { item_codes: [], min_amount: 0, repeat_days: 0 };
  const codes = parseFollowItemCodes_(getTenantSettingValue_(tenantId, 'exclude_item_codes'));
  if (codes.ok) rules.item_codes = codes.codes.map(c => c.toLowerCase());
  const amt = parseFollowIntRange_(getTenantSettingValue_(tenantId, 'follow_min_amount'), FOLLOW_MIN_AMOUNT_MAX_);
  if (amt.ok) rules.min_amount = amt.value;
  const rep = parseFollowIntRange_(getTenantSettingValue_(tenantId, 'follow_repeat_suppress_days'), FOLLOW_REPEAT_DAYS_MAX_);
  if (rep.ok) rules.repeat_days = rep.value;
  return rules;
}

function followExclusionActive_(rules) {
  return !!rules && (rules.item_codes.length > 0 || rules.min_amount > 0 || rules.repeat_days > 0);
}

/** sends の sent_at（'yyyy-MM-dd HH:mm:ss' JST 文字列、またはシートが変換した Date）をミリ秒に。解釈できなければ NaN */
function followSentAtMs_(v) {
  if (v instanceof Date) return v.getTime();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(v || ''));
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+09:00`) : NaN;
}

/** sends シートをヘッダー名基準で読む。[{ order_number, buyer_key, type, ms, result }]。シートが無ければ [] */
function readFollowSends_(ss) {
  const sheet = ss.getSheetByName('sends');
  if (!sheet) return [];
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];
  const header = data[0].map(String);
  const col = (name, dflt) => { const i = header.indexOf(name); return i >= 0 ? i : dflt; };
  const iOrder = col('order_number', 1), iBuyer = col('buyer_key', 2), iType = col('type', 3), iAt = col('sent_at', 4), iRes = col('result', 6);
  return data.slice(1).map(r => ({
    order_number: String(r[iOrder] === undefined ? '' : r[iOrder]),
    buyer_key: String(r[iBuyer] === undefined ? '' : r[iBuyer]),
    type: String(r[iType] === undefined ? '' : r[iType]),
    ms: followSentAtMs_(r[iAt]),
    result: String(r[iRes] === undefined ? '' : r[iRes]),
  }));
}

/** 除外判定の文脈。repeat_suppress が有効なときだけ sends を読む（buyer_key → [{ order_number, ms }]） */
function buildFollowExclusionCtx_(ss, rules, now) {
  const ctx = { nowMs: now.getTime(), recent: {} };
  if (rules.repeat_days > 0) {
    readFollowSends_(ss).forEach(s => {
      if ((s.type === 'follow' || s.type === 'follow2' || s.type === 'follow3') && s.result === 'sent' && s.buyer_key && !isNaN(s.ms)) {
        (ctx.recent[s.buyer_key] = ctx.recent[s.buyer_key] || []).push({ order_number: s.order_number, ms: s.ms });
      }
    });
  }
  return ctx;
}

/** 同じ実行内で送った分も抑止の対象にする */
function followCtxRecordSent_(ctx, buyerKey, orderNumber) {
  if (!ctx || !buyerKey) return;
  (ctx.recent[buyerKey] = ctx.recent[buyerKey] || []).push({ order_number: String(orderNumber), ms: ctx.nowMs });
}

/**
 * 送信除外の判定（純粋関数）。送らない理由を返す。除外なしなら ''。
 *  orderRow: { order_number, item_code, amount, buyer_key }
 *  ctx: { nowMs, recent, step }  step は 1（既定）/2/3。repeat_suppressed は1通目にだけ効く
 * 戻り値: 'excluded_item' | 'below_min_amount' | 'repeat_suppressed' | ''
 */
function followExclusionReason_(orderRow, rules, ctx) {
  if (!rules) return '';
  ctx = ctx || {};
  const o = orderRow || {};
  if (rules.item_codes && rules.item_codes.length) {
    const code = String(o.item_code === null || o.item_code === undefined ? '' : o.item_code).trim().toLowerCase();
    if (code && rules.item_codes.indexOf(code) >= 0) return 'excluded_item';
  }
  if (rules.min_amount > 0 && o.amount !== '' && o.amount !== null && o.amount !== undefined) {
    const a = Number(o.amount);
    if (!isNaN(a) && a < rules.min_amount) return 'below_min_amount';
  }
  if ((ctx.step || 1) === 1 && rules.repeat_days > 0 && o.buyer_key) {
    const list = (ctx.recent && ctx.recent[o.buyer_key]) || [];
    const span = rules.repeat_days * 86400000;
    const nowMs = ctx.nowMs === undefined ? Date.now() : ctx.nowMs;
    if (list.some(x => x.order_number !== String(o.order_number) && nowMs - x.ms <= span && nowMs - x.ms >= 0)) return 'repeat_suppressed';
  }
  return '';
}

// =========================================================
// フォローメール 2通目・3通目（既定オフ・fail-closed）
//   settings: follow_step{2,3}_enabled / _days / _subject / _body、follow_steps_since
//   N通目＝発送日から follow_stepN_days 日後。follow_steps_since（発送日の下限）が空なら2通目以降は一切送らない。
//   sends の type は 'follow2' / 'follow3'、template_id は 'follow_step2' / 'follow_step3'（1通目の 'follow' は変えない）。
// =========================================================
const FOLLOW_STEP_DAYS_MAX_ = { 2: 60, 3: 90 };
const FOLLOW_STEP_MIN_GAP_MS_ = 24 * 60 * 60 * 1000;   // 前の通を送ってから次の通までの最短間隔

/**
 * 2通目・3通目の有効な設定を読む。不正・不足は「その通は無効」として扱う（送らない）。
 * 戻り値: { since, d1, steps:{ 2: {step,days,subject,body}|null, 3: ... }, rawEnabled:boolean }
 */
function getFollowStepsConfig_(tenantId) {
  const out = { since: null, d1: getFollowDaysAfterShip_(tenantId), steps: { 2: null, 3: null }, rawEnabled: false };
  const rawSince = getTenantSettingValue_(tenantId, 'follow_steps_since');
  const since = rawSince ? toJstDateString_(rawSince) : null;
  out.since = since && isValidYmdStr_(since) ? since : null;
  const read = (n, prevDays) => {
    const get = k => getTenantSettingValue_(tenantId, `follow_step${n}_${k}`);
    if (String(get('enabled') || '').toLowerCase() !== 'true') return null;
    out.rawEnabled = true;
    if (prevDays === null) return null;
    const rd = get('days');
    const days = Number(rd);
    if (rd === null || rd === '' || !Number.isInteger(days) || days <= prevDays || days > FOLLOW_STEP_DAYS_MAX_[n]) return null;
    const subject = String(get('subject') || ''), body = String(get('body') || '');
    if (subject.trim() === '' || body.trim() === '') return null;
    return { step: n, days: days, subject: subject, body: body };
  };
  const d1 = out.d1;
  out.steps[2] = read(2, d1);
  out.steps[3] = read(3, out.steps[2] ? out.steps[2].days : null);   // 3通目は2通目が有効なときだけ
  return out;
}

/**
 * 2通目・3通目の送信対象を抽出する（送信しない）。
 * 戻り値: { targets:[{ step, type, order_number, masked_email, buyer_key, buyer_name, ship_date, order_date, status }], skipped:{reason:[order_number]}, disabled:'' }
 * 条件（すべて）: 1通目の既存条件（go_live_date・cancelled でない・ship_date あり・除外注文でない）＋ 送信除外（商品・金額）に当たらない
 *   ＋ ship_date ≧ follow_steps_since ＋ 発送から stepN_days 日経過 ＋ 前の通が送信済み(sent) ＋ 自分が未送信 ＋ レビューが無い
 */
function collectPendingFollowSteps_(tenantId, nowArg) {
  const out = { targets: [], skipped: {}, disabled: '' };
  const skip = (reason, orderNumber) => { (out.skipped[reason] = out.skipped[reason] || []).push(orderNumber); };
  const now = nowArg || new Date();

  const cfg = getFollowStepsConfig_(tenantId);
  const active = [2, 3].filter(n => cfg.steps[n]);
  if (!cfg.since) { out.disabled = cfg.rawEnabled ? 'steps_since_unset' : 'not_enabled'; return out; }   // since 未設定は一切送らない（fail-closed）
  if (!active.length) { out.disabled = cfg.rawEnabled ? 'step_invalid' : 'not_enabled'; return out; }
  const goLiveDate = getTenantGoLiveDate_(tenantId);
  if (!goLiveDate) { out.disabled = 'go_live_date_unset'; return out; }

  const ss = getTenantSpreadsheet(tenantId);
  const ordersSheet = ss.getSheetByName('orders');
  if (!ordersSheet) { out.disabled = 'orders_missing'; return out; }
  const data = ordersSheet.getDataRange().getValues();
  if (data.length < 2) return out;
  const header = data[0].map(String);
  const idx = c => header.indexOf(c);
  const cell = (row, c) => { const i = idx(c); return i >= 0 ? row[i] : ''; };

  const excludedOrders = getTenantExcludedOrders_(tenantId);
  const followTrigger = getFollowTrigger_(tenantId);
  const exRules = getFollowExclusionRules_(tenantId);
  const reviews = collectReviewsByOrder_(tenantId);   // 削除済みレビューは含まれない
  const sentOk = { follow: new Set(), follow2: new Set(), follow3: new Set() };
  const sentAny = { follow2: new Set(), follow3: new Set() };
  const sentOkMs = {};   // 'type|order_number' → 送信時刻(ms)
  readFollowSends_(ss).forEach(s => {
    if (s.result === 'sent' && sentOk[s.type]) {
      sentOk[s.type].add(s.order_number);
      const k = s.type + '|' + s.order_number;
      if (!isNaN(s.ms) && !(sentOkMs[k] >= s.ms)) sentOkMs[k] = s.ms;   // 前の通を送った時刻（最新）
    }
    if (sentAny[s.type] && !s.result.startsWith('error')) sentAny[s.type].add(s.order_number);
  });

  data.slice(1).forEach(row => {
    const orderNumber = cell(row, 'order_number');
    if (!orderNumber) return;
    const on = String(orderNumber);
    if (excludedOrders.has(orderNumber) || excludedOrders.has(on)) return skip('excluded', on);
    if (cell(row, 'status') === 'cancelled') return;
    const shipDate = cell(row, 'ship_date');
    if (!shipDate) return;
    if (!isOnOrAfterGoLiveDate_(shipDate, goLiveDate)) return;
    const shipStr = toJstDateString_(shipDate);
    if (!shipStr || shipStr < cfg.since) return;                        // 有効化より前に発送した注文へは2通目以降を送らない
    // 1通目と同じ式・同じ起点（follow_trigger 未設定/'ship' は ship_date そのもの）
    const baseDate = followBaseDate_({ ship_date: shipDate, delivered_at: cell(row, 'delivered_at'), est_delivery_date: cell(row, 'est_delivery_date') }, followTrigger);
    const diffDays = Math.floor((now - new Date(baseDate)) / (1000 * 60 * 60 * 24));
    const exReason = followExclusionActive_(exRules)
      ? followExclusionReason_({ order_number: on, item_code: cell(row, 'item_code'), amount: cell(row, 'amount'), buyer_key: cell(row, 'buyer_key') }, exRules, { step: 2 })
      : '';

    active.forEach(n => {
      const step = cfg.steps[n];
      const type = n === 2 ? 'follow2' : 'follow3';
      const prevType = n === 2 ? 'follow' : 'follow2';
      if (diffDays < step.days) return;
      if (!sentOk[prevType].has(on)) return;                            // 前の通が送信済みでなければ送らない
      const prevMs = sentOkMs[prevType + '|' + on];
      if (prevMs !== undefined && now.getTime() - prevMs < FOLLOW_STEP_MIN_GAP_MS_) return skip('too_soon_after_prev', on);   // 送信の遅れで前の通と続けて届くのを防ぐ（24時間あける）
      if (sentAny[type].has(on)) return;                                // 自分は送信済み
      if (exReason) return skip(exReason, on);
      const linked = cell(row, 'review_linked');
      if (reviews[on] || linked === true || String(linked).toLowerCase() === 'true') return skip('reviewed', on);   // レビューを書いてくださった注文には送らない
      out.targets.push({
        step: n, type: type,
        order_number: orderNumber,
        masked_email: cell(row, 'masked_email'),
        buyer_key:    cell(row, 'buyer_key'),
        buyer_name:   cell(row, 'buyer_name') || '',
        ship_date:    shipDate,
        order_date:   cell(row, 'order_date'),
        status:       cell(row, 'status'),
      });
    });
  });
  return out;
}

/** 2通目・3通目を1通送る。dry_run はログのみ（undefined を返す）。実送信できたら応答を返す */
function sendFollowStepMail_(tenantId, order, step, opts) {
  const type = step === 2 ? 'follow2' : 'follow3';
  const templateId = 'follow_step' + step;
  const ss = getTenantSpreadsheet(tenantId);
  const sends = ss.getSheetByName('sends');
  if (alreadySent_(sends, order.order_number, type)) return;
  const cfg = getFollowStepsConfig_(tenantId).steps[step];
  if (!cfg) return;                                                     // 設定が無効になっていたら送らない（fail-closed）

  const creds = getRmsCredentials(tenantId);
  const vars = buildFollowMailVars_(order, creds);
  let subject = renderTemplate_(cfg.subject, vars);
  let body = renderTemplate_(cfg.body, vars);
  const to = resolveRecipient_(order.masked_email);

  if (isTenantDryRun_(tenantId)) {
    Logger.log(`[DRY_RUN] would send ${type} mail to ${to} (order=${order.order_number}) subject=${subject}`);
    return;
  }
  const lineCtx = (opts && opts.lineCtx !== undefined) ? opts.lineCtx : buildLineRunCtx_(tenantId);
  if (lineCtx && lineCtx.mode === 'line_only' && lineFollowPush_(tenantId, lineCtx, order, step, vars).sent) {
    recordSend_(sends, order.order_number, order.buyer_key, type, 'line_follow_step' + step, 'sent');
    return { line: true };
  }
  const lk = applyLineLinkVars_(tenantId, order.order_number, subject, body);
  subject = lk.subject; body = lk.body;
  let result;
  try {
    result = sendViaBridge_(tenantId, to, creds.from_email, creds.from_name, subject, body, '', creds.reply_to, creds.cc_email);
    recordSend_(sends, order.order_number, order.buyer_key, type, templateId, 'sent');
  } catch (e) {
    recordSend_(sends, order.order_number, order.buyer_key, type, templateId, `error: ${e.message}`);
    throw e;
  }
  if (lineCtx && lineCtx.mode === 'both') lineFollowPush_(tenantId, lineCtx, order, step, vars);
  return result;
}

/** 2通目・3通目の送信。state.remaining は1通目の残り枠（1〜3通目の合計で max_sends_per_run を共有） */
function sendPendingFollowSteps_(tenantId, state, nowArg) {
  const pending = collectPendingFollowSteps_(tenantId, nowArg);
  if (!pending.targets.length && !Object.keys(pending.skipped).length) return { attempted: 0, deferred: 0 };
  const remaining = state && typeof state.remaining === 'number' ? state.remaining : getMaxSendsPerRun_(tenantId);
  let attempted = 0, deferred = 0;
  const lineCtx = state && state.lineCtx !== undefined ? state.lineCtx : buildLineRunCtx_(tenantId);
  pending.targets.forEach(t => {
    if (attempted >= remaining) { deferred++; return; }
    try {
      if (sendFollowStepMail_(tenantId, t, t.step, { lineCtx: lineCtx })) attempted++;       // 実送信できたものだけ数える（dry_run は数えない）
    } catch (e) {
      attempted++;
      Logger.log(`sendFollowStepMail_ error [${t.type} ${t.order_number}]: ${e.message}`);
    }
  });
  Logger.log(`[${tenantId}] follow_steps: 対象 ${pending.targets.length}件 / skipped=${JSON.stringify(Object.keys(pending.skipped).reduce((o, k) => { o[k] = pending.skipped[k].length; return o; }, {}))}`);
  if (deferred) Logger.log(`[${tenantId}] follow_steps: 上限に達したため ${deferred} 件は次回以降に送信`);
  return { attempted: attempted, deferred: deferred };
}

function alreadySent_(sendsSheet, orderNumber, type) {
  const data = sendsSheet.getDataRange().getValues();
  return data.slice(1).some(row =>
    row[1] === orderNumber && row[3] === type && !String(row[6]).startsWith('error')
  );
}

function recordSend_(sendsSheet, orderNumber, buyerKey, type, templateId, result) {
  const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  sendsSheet.appendRow([Utilities.getUuid(), orderNumber, buyerKey, type, now, templateId, result]);
}

// Phase 1疎通テスト（完了済み・残置）
function testSendToMaskedAddress() {
  Logger.log('Phase 1テスト完了済み');
}

/**
 * TEST_MAIL_TO が Script Properties に設定されている場合、
 * すべての送信先をそのアドレスに強制差し替えする。
 * 本番では TEST_MAIL_TO を削除するか空にすること。
 */
function resolveRecipient_(maskedEmail) {
  const testTo = PropertiesService.getScriptProperties().getProperty('TEST_MAIL_TO');
  if (testTo) {
    Logger.log(`[TEST_MAIL] redirect ${maskedEmail} -> ${testTo}`);
    return testTo;
  }
  return maskedEmail;
}
