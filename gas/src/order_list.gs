/**
 * order_list.gs — 店舗画面「受注・レビュー一覧」（webapp.gs の list_orders_reviews）
 *
 * 読み取り専用。受注（orders）・レビュー（reviews）・送信履歴（sends）を注文番号でつなぎ、注文ごとに
 * 発送・フォロー送信・レビュー・お礼送信の状況を返す。
 *
 * 安全設計:
 *  - tenantId は呼び出し元（webapp.gs）が verifyTenantToken_ で解決したものだけ。payload の tenant_id は見ない
 *  - 個人情報（購入者名・メールアドレス・buyer_key・住所）は応答に含めない（一覧の組み立てでは読まない。LINE連携の判定だけは、LINE が有効な店舗に限り
 *    サーバー内で buyer_key を使う＝line.gs の lineLinkedOrderSet_。結果は注文番号ごとの true/false だけ）
 *  - シートは読むだけ（書き込み・列追加なし）。orders / sends / reviews はヘッダー名基準で読む
 */

const ORDER_LIST_DEFAULT_DAYS_ = 90;
const ORDER_LIST_MAX_RANGE_DAYS_ = 400;
const ORDER_LIST_MAX_ROWS_ = 2000;

function orderListDaysBetween_(a, b) {
  const t = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  return Math.round((t(b) - t(a)) / 86400000);
}

/** シートの日時セル（Date または文字列）を 'yyyy-MM-dd HH:mm:ss'（JST）の文字列に。解釈できなければ '' */
function orderListDatetime_(v) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  const s = String(v).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.replace('T', ' ').slice(0, 19) : '';
}

/**
 * 期間の解決。from/to は 'yyyy-MM-dd'（注文日）。省略時は直近90日（今日を含む）。
 * 戻り値: { ok:true, from, to } | { ok:false, error:'invalid_period'|'period_too_long' }
 */
function orderListResolvePeriod_(payload, todayStr) {
  const rawFrom = payload && payload.from !== undefined && payload.from !== null ? String(payload.from).trim() : '';
  const rawTo = payload && payload.to !== undefined && payload.to !== null ? String(payload.to).trim() : '';
  if ((rawFrom && !isValidYmdStr_(rawFrom)) || (rawTo && !isValidYmdStr_(rawTo))) return { ok: false, error: 'invalid_period' };
  const to = rawTo || (rawFrom && rawFrom > todayStr ? rawFrom : todayStr);
  const from = rawFrom || addDaysStr_(to, -(ORDER_LIST_DEFAULT_DAYS_ - 1));
  if (from > to) return { ok: false, error: 'invalid_period' };
  if (orderListDaysBetween_(from, to) > ORDER_LIST_MAX_RANGE_DAYS_) return { ok: false, error: 'period_too_long' };
  return { ok: true, from: from, to: to };
}

/**
 * 受注・レビュー一覧。payload: { from, to, review: 'all'|'yes'|'no' }
 * 戻り値: { ok:true, from, to, total, truncated, rows:[{ order_number, order_date, ship_date, status, follow_sent_at, has_review, rating, review_posted_at, thanks_sent_at, tier_no }] }
 *   新しい注文日順。最大 2000 行（超えたら truncated:true。total は絞り込み後の全件数）。
 */
function listOrdersReviews_(tenantId, payload) {
  payload = payload || {};
  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  const period = orderListResolvePeriod_(payload, today);
  if (!period.ok) return period;
  const reviewFilter = payload.review === undefined || payload.review === null || payload.review === '' ? 'all' : String(payload.review);
  if (['all', 'yes', 'no'].indexOf(reviewFilter) < 0) return { ok: false, error: 'invalid_filter' };

  const ss = getTenantSpreadsheet(tenantId);
  const ordersSheet = ss.getSheetByName('orders');
  const empty = { ok: true, from: period.from, to: period.to, total: 0, truncated: false, rows: [] };
  if (!ordersSheet) return empty;
  const data = ordersSheet.getDataRange().getValues();
  if (data.length < 2) return empty;
  const header = data[0].map(String);
  const ix = c => header.indexOf(c);
  const cell = (row, c) => { const i = ix(c); return i >= 0 ? row[i] : ''; };

  // 期間内の注文だけを先に取り出す（個人情報の列は読まない）
  let orders = [];
  data.slice(1).forEach(row => {
    const on = String(cell(row, 'order_number') || '').trim();
    if (!on) return;
    const od = toJstDateString_(cell(row, 'order_date')) || '';
    if (!od || od < period.from || od > period.to) return;
    orders.push({ order_number: on, order_date: od, ship_date: toJstDateString_(cell(row, 'ship_date')) || '', status: String(cell(row, 'status') || '') });
  });
  if (!orders.length) return empty;

  // レビュー: collectReviewsByOrder_ と同じ規則（削除済み除外・最低評価・最新投稿日）
  const reviews = collectReviewsByOrder_(tenantId);

  // 送信履歴: type が厳密に 'follow' / 'review_thanks' で result==='sent' の最新
  const follow = {}, thanks = {};
  const sendsSheet = ss.getSheetByName('sends');
  if (sendsSheet) {
    const sd = sendsSheet.getDataRange().getValues();
    if (sd.length > 1) {
      const sh = sd[0].map(String);
      const c = (name, dflt) => { const i = sh.indexOf(name); return i >= 0 ? i : dflt; };
      const iOrder = c('order_number', 1), iType = c('type', 3), iAt = c('sent_at', 4), iRes = c('result', 6), iTier = sh.indexOf('tier_no');
      sd.slice(1).forEach(r => {
        const type = String(r[iType] === undefined ? '' : r[iType]);
        if ((type !== 'follow' && type !== 'review_thanks') || String(r[iRes] === undefined ? '' : r[iRes]) !== 'sent') return;
        const on = String(r[iOrder] === undefined ? '' : r[iOrder]);
        const at = orderListDatetime_(r[iAt]);
        const bucket = type === 'follow' ? follow : thanks;
        if (!bucket[on] || at > bucket[on].at) bucket[on] = { at: at, tier: type === 'review_thanks' && iTier >= 0 && r[iTier] !== undefined && r[iTier] !== '' ? r[iTier] : '' };
      });
    }
  }

  // LINE連携済みか（line_enabled が 'true' のときだけ line_links 等を読む。無効なら常に false でタブに触れない。buyer_key はサーバー内の判定にだけ使い、応答には含めない）
  const lineLinked = lineLinkedOrderSet_(tenantId);

  let rows = orders.map(o => {
    const rv = reviews[o.order_number];
    return {
      order_number: o.order_number,
      order_date: o.order_date,
      ship_date: o.ship_date,
      status: o.status,
      follow_sent_at: follow[o.order_number] ? follow[o.order_number].at : '',
      has_review: !!rv,
      rating: rv && rv.rating >= 1 ? rv.rating : '',
      review_posted_at: rv ? rv.posted_at : '',
      thanks_sent_at: thanks[o.order_number] ? thanks[o.order_number].at : '',
      tier_no: thanks[o.order_number] ? thanks[o.order_number].tier : '',
      line_linked: lineLinked.has(o.order_number),
    };
  });
  if (reviewFilter === 'yes') rows = rows.filter(r => r.has_review);
  if (reviewFilter === 'no') rows = rows.filter(r => !r.has_review);
  rows.sort((a, b) => (a.order_date === b.order_date ? (a.order_number < b.order_number ? 1 : (a.order_number > b.order_number ? -1 : 0)) : (a.order_date < b.order_date ? 1 : -1)));
  const total = rows.length;
  const truncated = total > ORDER_LIST_MAX_ROWS_;
  return { ok: true, from: period.from, to: period.to, total: total, truncated: truncated, rows: truncated ? rows.slice(0, ORDER_LIST_MAX_ROWS_) : rows };
}
