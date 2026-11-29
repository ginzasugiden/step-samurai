/**
 * coupon_issue.gs — ★段階ごとの「クーポン自動発行」（レビューお礼メール用）
 *
 * 位置づけ:
 *  - 段階の coupon.mode が 'api' かつ settings.coupon_api_enabled が 'true' の店舗だけが対象。
 *    それ以外は review_thanks.gs が従来どおり登録済みのクーポンURL（tier{N}_coupon_url）を使う（ここには到達しない）。
 *  - 旧経路（runPipeline / evaluateCoupons / issueCoupon のルール方式）には触れない。
 *
 * 安全設計:
 *  - 冪等キー issue_key = `${tenantId}|${orderNumber}|${tierNo}`。coupon_issues に 'issued' 行があれば API を呼ばず再利用する。
 *  - 同時実行の二重発行を避けるため ScriptLock（20秒）。取れなければ記録せず 'busy'（次回に回る）。
 *  - 失敗は 'failed' を記録して { ok:false, error:'coupon_issue_failed' }（throw しない）。再試行は運営が要対応一覧から行う（偽陰性による二重発行を避ける）。
 *  - 楽天への書き込みはクーポン発行 API の1本のみ。送信はメール送信側（review_thanks.gs）のゲート（dry_run など）を通ってからここへ来る。
 */

const COUPON_ISSUES_SHEET_ = 'coupon_issues';
const COUPON_ISSUES_HEADER_ = ['issue_key', 'order_number', 'tier_no', 'status', 'coupon_code', 'get_url', 'valid_until', 'detail', 'at'];
const COUPON_ISSUE_NAME_ = 'レビューお礼クーポン';
const COUPON_ISSUE_CAPTION_ = 'レビューご投稿のお礼';
const COUPON_PROBLEMS_MAX_ = 200;

// isCouponApiActive_(tenantId)（settings.coupon_api_enabled === 'true' の厳密一致）は config.gs にある
// （coupon_issue.gs を読み込まない既存のテスト・画面 API からも安全に参照できるようにするため）。

function couponIssueCellStr_(v, fmt) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, 'Asia/Tokyo', fmt || 'yyyy-MM-dd HH:mm:ss');
  return String(v === undefined || v === null ? '' : v);
}

/** coupon_issues タブ。create=false でタブが無ければ null（読み取り専用の呼び出し用） */
function getCouponIssuesSheet_(tenantId, create) {
  const ss = getTenantSpreadsheet(tenantId);
  let sh = ss.getSheetByName(COUPON_ISSUES_SHEET_);
  if (!sh && create) { sh = ss.insertSheet(COUPON_ISSUES_SHEET_); sh.appendRow(COUPON_ISSUES_HEADER_); }
  return sh || null;
}

function couponIssueKey_(tenantId, orderNumber, tierNo) { return `${tenantId}|${orderNumber}|${tierNo}`; }

function appendCouponIssueRow_(sheet, key, orderNumber, tierNo, status, code, url, validUntil, detail) {
  const at = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  sheet.appendRow([sheetSafeText_(key), sheetSafeText_(String(orderNumber)), tierNo, status, sheetSafeText_(code || ''), sheetSafeText_(url || ''),
    sheetSafeText_(validUntil || ''), sheetSafeText_(String(detail || '').substring(0, 300)), at]);
}

function couponIntOrNaN_(v) {
  if (v === null || v === undefined || v === '') return NaN;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}

/**
 * 1注文・1段階ぶんのクーポンを発行する（または発行済みを再利用する）。
 * tierCoupon: { discount_type, discount_value, valid_days, min_amount, once }（getReviewTierConfig_ の tiers[N].coupon）
 * 戻り値: { ok:true, coupon_url, coupon_code, valid_until('yyyy/MM/dd'), reused } | { ok:false, error }
 *  error: coupon_api_not_enabled / billing_not_allowed / busy / coupon_issue_failed
 */
function issueReviewCoupon_(tenantId, order, tierNo, tierCoupon) {
  if (!isCouponApiActive_(tenantId)) return { ok: false, error: 'coupon_api_not_enabled' };
  if (!billingAllows_(tenantId)) return { ok: false, error: 'billing_not_allowed' };
  const orderNumber = String((order && order.order_number) || '');
  const key = couponIssueKey_(tenantId, orderNumber, tierNo);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, error: 'busy' };
  let sheet = null;
  try {
    sheet = getCouponIssuesSheet_(tenantId, true);
    const rows = sheet.getDataRange().getValues().slice(1);
    for (let i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][0]) === key && String(rows[i][3]) === 'issued') {
        return { ok: true, coupon_url: String(rows[i][5]), coupon_code: String(rows[i][4]), valid_until: couponIssueCellStr_(rows[i][6], 'yyyy/MM/dd'), reused: true };
      }
    }
    return issueReviewCouponLocked_(tenantId, sheet, key, orderNumber, tierNo, tierCoupon || {});
  } catch (e) {
    try { if (sheet) appendCouponIssueRow_(sheet, key, orderNumber, tierNo, 'failed', '', '', '', 'exception: ' + String(e && e.message)); } catch (e2) { /* 記録失敗でも throw しない */ }
    Logger.log(`issueReviewCoupon_ error [${tenantId}] ${orderNumber}: ${e && e.message}`);
    return { ok: false, error: 'coupon_issue_failed' };
  } finally { lock.releaseLock(); }
}

function issueReviewCouponLocked_(tenantId, sheet, key, orderNumber, tierNo, tc) {
  const fail = detail => {
    appendCouponIssueRow_(sheet, key, orderNumber, tierNo, 'failed', '', '', '', detail);
    Logger.log(`issueReviewCoupon_ FAILED [${tenantId}] ${orderNumber} tier${tierNo}: ${String(detail).substring(0, 200)}`);
    return { ok: false, error: 'coupon_issue_failed' };
  };
  const validDays = couponIntOrNaN_(tc.valid_days);
  if (!(validDays >= 1 && validDays <= 90)) return fail('validation: valid_days');
  const minAmount = (tc.min_amount === undefined || tc.min_amount === null || tc.min_amount === '') ? 0 : couponIntOrNaN_(tc.min_amount);
  const start = new Date(Date.now() + 65 * 60 * 1000);                              // 現在+65分（楽天の仕様: 1時間以上先）
  const end   = new Date(start.getTime() + validDays * 24 * 60 * 60 * 1000);
  const built = buildCouponIssueXml_({
    name: COUPON_ISSUE_NAME_, caption: COUPON_ISSUE_CAPTION_, start: start, end: end, issueCount: 1,
    discountType: couponIntOrNaN_(tc.discount_type), discountFactor: couponIntOrNaN_(tc.discount_value),
    memberAvailMaxCount: tc.once === false || tc.once === 'false' ? 0 : 1, minAmount: minAmount, variant: 'standard',
  });
  if (!built.ok) return fail('validation: ' + built.errors.join(' / '));
  const r = postCouponIssue_(tenantId, built.xml);
  const url = String(r.pcGetUrl || '');
  if (!r.ok) return fail(`systemStatus=${r.systemStatus} ${String(r.body || '').substring(0, 200)}`);
  if (!url || !validateCouponUrl_(url).ok || validateCouponUrl_(url).value === '') return fail(`bad_get_url systemStatus=${r.systemStatus} ${String(r.body || '').substring(0, 150)}`);
  const validUntil = Utilities.formatDate(end, 'Asia/Tokyo', 'yyyy/MM/dd');
  appendCouponIssueRow_(sheet, key, orderNumber, tierNo, 'issued', r.couponCode, url, validUntil, 'OK');
  Logger.log(`issueReviewCoupon_ OK [${tenantId}] ${orderNumber} tier${tierNo} coupon=${r.couponCode}`);
  return { ok: true, coupon_url: url, coupon_code: r.couponCode, valid_until: validUntil, reused: false };
}

/**
 * 運営の要対応: active 店舗のうち、coupon_issues の issue_key ごとの最新行が 'failed' のもの（新しい順・最大200件）。
 * 読み取りのみ（coupon_issues タブは作らない）。
 */
function listCouponProblems_() {
  const out = [];
  listAllTenants_().forEach(t => {
    if (t.status !== 'active') return;
    let rows;
    try {
      const sh = getCouponIssuesSheet_(t.tenant_id, false);
      if (!sh) return;
      rows = sh.getDataRange().getValues().slice(1);
    } catch (e) { return; }
    const latest = {};
    rows.forEach(r => { if (String(r[0])) latest[String(r[0])] = r; });
    Object.keys(latest).forEach(k => {
      const r = latest[k];
      if (String(r[3]) !== 'failed') return;
      out.push({ tenant_id: t.tenant_id, shop_name: t.shop_name, order_number: String(r[1]), tier_no: Number(r[2]) || r[2], at: couponIssueCellStr_(r[8]), detail: String(r[7] || '') });
    });
  });
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out.slice(0, COUPON_PROBLEMS_MAX_);
}

/**
 * 運営の再試行: sends の review_thanks で result が `send_failed: coupon_issue_failed` の行を
 * `error: coupon_issue_failed (retry requested)` に書き換える（alreadySent_ が error 始まりを未送信扱いにするので、次の毎時実行で再判定される）。
 */
function retryCouponIssue_(tenantId, orderNumber) {
  const on = String(orderNumber || '').trim();
  if (!on) return { ok: false, error: 'order_number_required' };
  const sheet = getTenantSpreadsheet(tenantId).getSheetByName('sends');
  if (!sheet) return { ok: false, error: 'not_found' };
  const data = sheet.getDataRange().getValues();
  const hdr = data[0].map(String);
  const iOrder = hdr.indexOf('order_number'), iType = hdr.indexOf('type'), iRes = hdr.indexOf('result');
  if (iOrder < 0 || iType < 0 || iRes < 0) return { ok: false, error: 'not_found' };
  let n = 0;
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][iOrder]) === on && String(data[i][iType]) === 'review_thanks' && String(data[i][iRes]) === 'send_failed: coupon_issue_failed') {
      sheet.getRange(i + 1, iRes + 1).setValue('error: coupon_issue_failed (retry requested)');
      n++;
    }
  }
  if (!n) return { ok: false, error: 'not_found' };
  return { ok: true, tenant_id: tenantId, order_number: on, updated: n };
}
