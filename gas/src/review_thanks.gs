/**
 * review_thanks.gs — レビューお礼メール（クーポン無し）
 *
 * 背景:
 *  楽天 Coupon API が停止中のため、従来の「レビュー → クーポン発行 → クーポンメール」経路は
 *  issueCoupon が null を返してメールまで到達しない。レビューを書いてくださったお客様への
 *  お礼だけを先行して自動化する経路をここに分離する（クーポン復旧後もそのまま併存できる）。
 *
 * 対象条件（すべて満たす注文にのみ送る・fail-closed）:
 *  1. settings.review_thanks_since が設定済み（未設定なら全スキップ＝過去レビューへの一斉送信を防ぐ）
 *  2. reviews タブに order_number が一致するレビューがあり、その最新 posted_at ≧ review_thanks_since
 *  3. レビュー段階の設定（review_tier_count 等）が保存済みで、そのレビューの最低評価が属する段階が有効・文面あり
 *     （未保存なら全テナント一律で送らない＝fail-closed。旧 review_thanks_min_rating 方式と tokyoflower の暫定例外は削除済み）
 *  4. orders.status ≠ cancelled、ship_date あり、ship_date ≧ go_live_date
 *  5. settings.exclude_orders に含まれない
 *  6. sends に type='review_thanks' の成功行が無い（同一注文に二度送らない）
 *  7. dry_run でない（dry_run 中はログのみ）
 *
 * sends への記録 type は 'review_thanks'（analytics_agg.gs は type==='follow' のみ集計するため影響なし）。
 */

/** reviews タブを注文番号でまとめる: { order_number: { posted_at, rating, review_id } }（最新投稿・最低評価） */
function collectReviewsByOrder_(tenantId) {
  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('reviews');
  if (!sheet) return {};
  const data   = sheet.getDataRange().getValues();
  if (data.length < 2) return {};
  const header = data[0].map(String);
  const idx    = col => header.indexOf(col);
  const deletedIdx = idx('deleted_at'); // Webhook取込(reviews_ingest.gs)が付ける列。無ければ従来どおり全件対象
  const map    = {};
  data.slice(1).forEach(row => {
    const orderNumber = String(row[idx('order_number')] || '').trim();
    if (!orderNumber) return;
    if (deletedIdx >= 0 && String(row[deletedIdx] || '').trim() !== '') return; // 削除済みレビューにはお礼を送らない
    const postedAt = toJstDateString_(row[idx('posted_at')]) || '';
    const rating   = Number(row[idx('rating')]);
    const cur = map[orderNumber];
    if (!cur) {
      map[orderNumber] = { posted_at: postedAt, rating: isNaN(rating) ? 0 : rating, review_id: String(row[idx('review_id')] || '') };
      return;
    }
    if (postedAt > cur.posted_at) cur.posted_at = postedAt;
    if (!isNaN(rating) && rating < cur.rating) cur.rating = rating;
  });
  return map;
}

function buildReviewThanksMailVars_(order, creds) {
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
 * 1注文にレビューお礼メールを送る。
 * opts.recordType: sends に記録する type（既定 'review_thanks'。検証時は 'review_thanks_test' を渡し本番判定を汚さない）
 * opts.force:      alreadySent_ / dry_run を無視しない（既定 false）。検証関数からも false のまま使う
 */
function sendReviewThanksMail(tenantId, order, opts) {
  opts = opts || {};
  const recordType = opts.recordType || 'review_thanks';
  const ss    = getTenantSpreadsheet(tenantId);
  const sends = ss.getSheetByName('sends');
  if (alreadySent_(sends, order.order_number, recordType)) return { skipped: 'already_sent' };

  const creds = getRmsCredentials(tenantId);
  const vars  = buildReviewThanksMailVars_(order, creds);
  let subject, body, templateId = 'review_thanks_v1';
  let apiTier = null;   // クーポン自動発行（api モード）の段階設定。null なら従来どおり（登録済みのクーポンURL）
  let lineCouponUrl = '', lineCouponValidUntil = '';   // お礼LINEに入れる値（メールに入れたものと同じ）
  if (order.tier_no) {
    // ★段階別（review_tiers.gs）。段階設定が読めない・無効・文面が空なら送らない（fail-closed）
    const cfg = getReviewTierConfig_(tenantId);
    const tc  = cfg && cfg.tiers[order.tier_no];
    if (!tc || !tc.enabled || !tc.subject || !tc.body) return { skipped: 'tier_not_sendable' };
    templateId = 'review_tier' + order.tier_no;
    if (tc.coupon && tc.coupon.mode === 'api' && isCouponApiActive_(tenantId)) {
      // 自動発行: 発行は dry_run 判定のあと。ここでは URL・有効期限の位置を仮の値にした文面だけ準備する（coupon_url が空でも {{coupon_url}} の行を残す）
      apiTier = tc;
      const pv = renderTierMail_(Object.assign({}, tc, { coupon_url: 'https://coupon.rakuten.co.jp/', coupon_valid_until: 'yyyy/MM/dd' }), vars, order.review_rating);
      subject = pv.subject; body = pv.body;
    } else {
      const mail = renderTierMail_(tc, vars, order.review_rating);
      subject = mail.subject; body = mail.body;
      lineCouponUrl = tc.coupon_url || '';
    }
  } else {
    const tpl = getTenantTemplateRaw_(tenantId, 'review_thanks_v1');
    if (!tpl) {
      Logger.log(`[${tenantId}] sendReviewThanksMail: templates タブ or review_thanks_v1 が見つからないためスキップ（fail-closed） order=${order.order_number}`);
      return { skipped: 'template_missing' };
    }
    subject = renderTemplate_(tpl.subject, vars);
    body    = renderTemplate_(tpl.body, vars);
  }
  const to      = resolveRecipient_(order.masked_email);

  if (isTenantDryRun_(tenantId)) {
    Logger.log(`[DRY_RUN] would send review_thanks mail to ${to} (order=${order.order_number}) subject=${subject}`);
    return { skipped: 'dry_run', to: to, subject: subject };
  }

  if (apiTier) {
    // クーポン自動発行（coupon_issue.gs）。冪等キーで二重発行しない。メール送信が失敗しても、次回は issued 行を再利用する
    const iss = issueReviewCoupon_(tenantId, order, order.tier_no, apiTier.coupon);
    if (!iss.ok) {
      if (iss.error === 'coupon_issue_failed') {
        // 送らない。result が 'error' で始まらないので自動では再試行しない（偽陰性による二重発行を避ける）。運営が要対応一覧から再試行する
        recordSendWithExtras_(sends, order.order_number, order.buyer_key, recordType, templateId, 'send_failed: coupon_issue_failed', { tier_no: order.tier_no || '', rating: order.review_rating === undefined ? '' : order.review_rating });
        return { skipped: 'coupon_issue_failed' };
      }
      return { skipped: iss.error };   // busy / billing_not_allowed / coupon_api_not_enabled は何も記録せず次回また判定
    }
    const mail = renderTierMail_(Object.assign({}, apiTier, { coupon_url: iss.coupon_url, coupon_valid_until: iss.valid_until }), vars, order.review_rating);
    subject = mail.subject; body = mail.body;
    lineCouponUrl = iss.coupon_url || ''; lineCouponValidUntil = iss.valid_until || '';
  }

  let result;
  try {
    result = sendViaBridge_(tenantId, to, creds.from_email, creds.from_name, subject, body, '', creds.reply_to, creds.cc_email);
    recordSendWithExtras_(sends, order.order_number, order.buyer_key, recordType, templateId, 'sent', { tier_no: order.tier_no || '', rating: order.review_rating === undefined ? '' : order.review_rating });
  } catch (e) {
    recordSendWithExtras_(sends, order.order_number, order.buyer_key, recordType, templateId, `error: ${e.message}`, { tier_no: order.tier_no || '', rating: order.review_rating === undefined ? '' : order.review_rating });
    throw e;
  }
  const out = { sent: true, to: to, subject: subject, bridge: result };
  // お礼LINE（LINE が有効で連携済みのときだけ。メール送信が成功した後。LINE の失敗はメールの結果に影響させない。検証用の recordType では送らない）
  if (recordType === 'review_thanks') {
    const lineCtx = opts.lineCtx !== undefined ? opts.lineCtx : buildLineRunCtx_(tenantId);
    const lr = lineThanksPush_(tenantId, lineCtx, order, vars, lineCouponUrl, lineCouponValidUntil);
    if (lr) out.line = { sent: !!lr.sent, reason: lr.reason };
  }
  return out;
}

/**
 * 送信対象を抽出する（送信はしない）。sendPendingReviewThanks と検証関数の両方がこれを使う。
 * 戻り値: { targets: [order...], skipped: { reason: [order_number...] } }
 */
function collectPendingReviewThanks_(tenantId) {
  const out = { targets: [], skipped: {} };
  const skip = (reason, orderNumber) => { (out.skipped[reason] = out.skipped[reason] || []).push(orderNumber); };

  const since = getReviewThanksSince_(tenantId);
  if (!since) {
    Logger.log(`[${tenantId}] review_thanks: settings.review_thanks_since 未設定のため全スキップ（fail-closed）`);
    out.disabled = 'review_thanks_since_unset';
    return out;
  }
  const goLiveDate = getTenantGoLiveDate_(tenantId);
  if (!goLiveDate) {
    Logger.log(`[${tenantId}] review_thanks: settings.go_live_date 未設定のため全スキップ（fail-closed）`);
    out.disabled = 'go_live_date_unset';
    return out;
  }
  // 段階設定が保存済みなら段階別、未保存なら全テナント一律で送らない（fail-closed）
  const tierCfg = getReviewTierConfig_(tenantId);
  if (!tierCfg) {
    Logger.log(`[${tenantId}] review_thanks: レビュー段階の設定が未保存のため全スキップ（fail-closed）`);
    out.disabled = 'tiers_unset';
    return out;
  }
  out.mode = 'tiers';
  const tierSettings = { review_tier_count: tierCfg.count, review_tier_b1: tierCfg.b1, review_tier_b2: tierCfg.b2 };
  const excluded  = getTenantExcludedOrders_(tenantId);
  const reviews   = collectReviewsByOrder_(tenantId);
  if (!Object.keys(reviews).length) return out;

  const ss     = getTenantSpreadsheet(tenantId);
  const sends  = ss.getSheetByName('sends');
  const orders = ss.getSheetByName('orders');
  const data   = orders.getDataRange().getValues();
  const header = data[0];
  const idx    = col => header.indexOf(col);

  data.slice(1).forEach(row => {
    const orderNumber = row[idx('order_number')];
    if (!orderNumber) return;
    const rv = reviews[orderNumber];
    if (!rv) return;

    if (excluded.has(orderNumber))                          return skip('excluded', orderNumber);
    if (row[idx('status')] === 'cancelled')                 return skip('cancelled', orderNumber);
    const shipDate = row[idx('ship_date')];
    if (!shipDate)                                          return skip('not_shipped', orderNumber);
    if (!isOnOrAfterGoLiveDate_(shipDate, goLiveDate))      return skip('before_go_live', orderNumber);
    if (!rv.posted_at || rv.posted_at < since)              return skip('review_before_since', orderNumber);
    const tierNo = resolveReviewTier_(tierSettings, rv.rating);
    if (!tierNo)                                            return skip('no_tier', orderNumber);
    if (!tierCfg.tiers[tierNo].enabled)                     return skip('tier_disabled', orderNumber);
    if (!tierCfg.tiers[tierNo].subject || !tierCfg.tiers[tierNo].body) return skip('tier_empty', orderNumber);
    if (alreadySent_(sends, orderNumber, 'review_thanks'))  return skip('already_sent', orderNumber);

    out.targets.push({
      order_number: orderNumber,
      masked_email: row[idx('masked_email')],
      buyer_key:    row[idx('buyer_key')],
      buyer_name:   row[idx('buyer_name')] || '',
      ship_date:    shipDate,
      order_date:   idx('order_date') >= 0 ? row[idx('order_date')] : '',
      status:       row[idx('status')],
      review_rating:    rv.rating,
      review_posted_at: rv.posted_at,
      tier_no:          tierNo,
    });
  });

  return out;
}

/** 毎時バッチ用: 未送信のレビューお礼メールを全件処理 */
function sendPendingReviewThanks(tenantId) {
  if (!billingAllows_(tenantId)) return 0;   // 課金ガード（拒否理由は billingAllows_ がログ）
  const pending = collectPendingReviewThanks_(tenantId);
  Logger.log(`[${tenantId}] review_thanks: 対象 ${pending.targets.length}件 / skipped=${JSON.stringify(Object.keys(pending.skipped).reduce((o, k) => { o[k] = pending.skipped[k].length; return o; }, {}))}`);
  const maxSends = getMaxSendsPerRun_(tenantId);   // 1回の実行の上限（既定50）。超過分は次回に回る（sends で冪等）
  let attempted = 0, deferred = 0;
  const lineCtx = buildLineRunCtx_(tenantId);   // LINE が無効なテナントは null
  pending.targets.forEach(order => {
    if (attempted >= maxSends) { deferred++; return; }
    try {
      const r = sendReviewThanksMail(tenantId, order, { lineCtx: lineCtx });
      if (r && (r.sent || r.skipped === 'coupon_issue_failed')) attempted++;   // 発行を試みた分も上限に数える（自動発行の API 呼び出し数の上限）
    } catch (e) {
      attempted++;
      Logger.log(`sendReviewThanksMail error [${order.order_number}]: ${e.message}`);
    }
  });
  if (deferred) Logger.log(`[${tenantId}] review_thanks: 上限 ${maxSends} 件に達したため ${deferred} 件は次回以降に送信`);
  return pending.targets.length;
}

/** GASエディタ用: 送らずに対象一覧だけをログに出す（本番投入前の目視確認） */
function previewPendingReviewThanksTokyoflower() {
  const p = collectPendingReviewThanks_('tokyoflower');
  Logger.log('=== review_thanks 送信予定（送信はしていません） ===');
  if (p.disabled) Logger.log(`無効: ${p.disabled}`);
  p.targets.forEach(t => Logger.log(`SEND  ${t.order_number}  rating=${t.review_rating}  posted=${t.review_posted_at}  ship=${toJstDateString_(t.ship_date)}  to=${t.masked_email}`));
  Object.keys(p.skipped).forEach(k => Logger.log(`skip[${k}] ${p.skipped[k].length}件: ${p.skipped[k].join(', ')}`));
  Logger.log(`合計 送信予定=${p.targets.length}`);
  return p;
}
