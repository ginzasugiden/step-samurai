/**
 * coupon_test.gs — クーポン実発行テスト（tokyoflower・1件・GASエディタから手動実行）
 *
 * 目的: 2026-07-05 に "Request data is wrong format" で止まったクーポン経路の疎通確認。
 * 安全設計:
 *  - settings.coupon_enabled は変更しない（issueCoupon の force=true でそのゲートだけを通す。テスト専用）
 *  - 課金ガード（billingAllows_）とテナント dry_run は常に有効（dry_run=true なら発行しない）
 *  - 1回の実行で発行されるクーポンは最大1件（成功した時点で止まる）。失敗した試行は何も発行しない
 *  - 結果は sends に coupon_test_{runId}（type=coupon_test）として追記のみ（既存行は触らない）
 *  - 試行は最大3回。"wrong format" 以外のエラー（認可・権限など）は形式の問題ではないので再試行しない
 */

const COUPON_TEST_TENANT_ = 'tokyoflower';
const COUPON_TEST_VARIANTS_ = ['minimal', 'go_model', 'legacy'];

/** テスト用パラメータ: 定額100円 / 発行上限1枚 / 1人1回 / 開始=翌日10:00 JST / 有効期間2日 / itemType=4（ビルダー側で固定） */
function couponTestParams_(now, variant) {
  now = now || new Date();
  const tomorrow = Utilities.formatDate(new Date(now.getTime() + 24 * 60 * 60 * 1000), 'Asia/Tokyo', 'yyyy-MM-dd');
  const start = new Date(`${tomorrow}T10:00:00+09:00`);
  const end   = new Date(start.getTime() + 2 * 24 * 60 * 60 * 1000);
  return { name: 'ステップ侍API疎通テスト', caption: 'API疎通テスト用（削除してください）', start: start, end: end,
           issueCount: 1, discountType: 1, discountFactor: 100, memberAvailMaxCount: 1, variant: variant, now: now };
}

// ===== 自動発行（variant 'standard'）の実発行テスト =====
// 安全設計:
//  - 人が GAS エディタで実行する。試行は1回だけ（失敗しても別形式は試さない）。発行されるのは最大1枚
//  - settings.coupon_api_enabled は見ない・変えない（このテスト専用。本番の自動発行ゲートとは無関係）
//  - 課金ガード（billingAllows_）と dry_run（isTenantDryRun_）は常に有効。どちらかなら発行せず理由をログに出して終了
//  - issueCoupon は使わず、buildCouponIssueXml_ + postCouponIssue_ を直接呼ぶ。結果は sends に coupon_test_{runId}（type=coupon_test）

/** テスト用パラメータ: 定額100円 / 発行上限1枚 / 1人1回 / 最低金額なし / 開始=現在+65分 / 有効期間2日 / variant standard */
function couponIssueTestParams_(now) {
  now = now || new Date();
  const start = new Date(now.getTime() + 65 * 60 * 1000);
  const end   = new Date(start.getTime() + 2 * 24 * 60 * 60 * 1000);
  return { name: 'ステップ侍自動発行テスト', caption: '自動発行の疎通テスト用（削除してください）', start: start, end: end,
           issueCount: 1, discountType: 1, discountFactor: 100, memberAvailMaxCount: 1, minAmount: 0, variant: 'standard', now: now };
}

/** 送らずに standard 形式の XML・検証結果・ゲートの状態だけをログ出力する。副作用なし */
function dryRunCouponIssueTestTokyoflower() {
  const b = buildCouponIssueXml_(couponIssueTestParams_(new Date()));
  Logger.log(`[dry-run:standard] ok=${b.ok} ${b.ok ? '\n' + b.xml : b.errors.join(' / ')}`);
  Logger.log(`ゲート: billing=${billingDecision_(COUPON_TEST_TENANT_).reason} dry_run=${isTenantDryRun_(COUPON_TEST_TENANT_)}（どちらかが止まっていると実発行は行われない。coupon_api_enabled はこのテストでは見ない）`);
  return b;
}

/**
 * 実発行テスト（tokyoflower・1枚だけ）。GAS エディタで引数なしで実行する。
 * 発行したクーポンは RMS のクーポン管理で削除すること。
 */
function runCouponIssueTestTokyoflower() {
  const tenantId = COUPON_TEST_TENANT_;
  const runId = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMddHHmmss');
  if (!billingAllows_(tenantId)) { Logger.log(`runCouponIssueTestTokyoflower 中止: billing_not_allowed（発行しない） runId=${runId}`); return null; }
  if (isTenantDryRun_(tenantId)) { Logger.log(`runCouponIssueTestTokyoflower 中止: dry_run=true（発行しない） runId=${runId}`); return null; }

  const params = couponIssueTestParams_(new Date());
  const built = buildCouponIssueXml_(params);
  if (!built.ok) { Logger.log(`[coupon_test_${runId}] 検証エラー（発行しない）: ${built.errors.join(' / ')}`); return { ok: false, runId: runId }; }

  const nowStr = () => Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  const sends = getTenantSpreadsheet(tenantId).getSheetByName('sends');
  const record = result => { if (sends) sends.appendRow([`coupon_test_${runId}`, `coupon_test_${runId}`, '', 'coupon_test', nowStr(), 'coupon_test', result]); };
  const fmt = d => Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');

  let r;
  try { r = postCouponIssue_(tenantId, built.xml); }   // 試行は1回だけ
  catch (e) {
    record(`ERROR [standard]: exception ${String(e && e.message).substring(0, 250)}`);
    Logger.log(`[coupon_test_${runId}] 例外（発行されていない可能性あり。RMS のクーポン管理で確認してください）: ${e && e.message}\n--- 送信XML ---\n${built.xml}`);
    return { ok: false, runId: runId };
  }
  record(r.ok ? `OK couponCode=${r.couponCode} url=${r.pcGetUrl} variant=standard` : `ERROR [standard]: ${String(r.body || '').substring(0, 300)}`);
  Logger.log(`[coupon_test_${runId}] ok=${r.ok}\n--- 送信XML ---\n${built.xml}\n--- systemStatus=${r.systemStatus} couponCode=${r.couponCode} 取得URL=${r.pcGetUrl} 開始=${fmt(params.start)} 終了=${fmt(params.end)}\n--- レスポンス本文（先頭1000文字） ---\n${String(r.body || '').substring(0, 1000)}`);
  if (r.ok) Logger.log(`[coupon_test_${runId}] 発行したクーポンは RMS のクーポン管理で削除してください（couponCode=${r.couponCode}）`);
  else Logger.log(`[coupon_test_${runId}] 失敗。別形式での再試行はしません`);
  return { ok: r.ok, runId: runId, couponCode: r.couponCode, get_url: r.pcGetUrl };
}

/** 送らずに3形式のリクエストXMLと検証結果をログ出力する（Orchestrator のスキーマ照合用）。副作用なし */
function dryRunCouponTestTokyoflower() {
  COUPON_TEST_VARIANTS_.forEach(v => {
    const b = buildCouponIssueXml_(couponTestParams_(new Date(), v));
    Logger.log(`[dry-run:${v}] ok=${b.ok} ${b.ok ? '\n' + b.xml : b.errors.join(' / ')}`);
  });
  Logger.log(`billing=${billingDecision_(COUPON_TEST_TENANT_).reason} dry_run=${isTenantDryRun_(COUPON_TEST_TENANT_)} coupon_enabled=${isTenantCouponEnabled_(COUPON_TEST_TENANT_)}（未設定のままで正常）`);
}

/**
 * 実発行（Real-World Transaction。事前承認済みの1件のみ）。GASエディタで引数なしで実行する。
 * 成功時: 最終ログに couponCode / 取得URL / 有効期間を出力し、sends に coupon_test_{runId} を記録。
 */
function runCouponTestTokyoflower() {
  const tenantId = COUPON_TEST_TENANT_;
  const runId = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMddHHmmss');
  if (isTenantDryRun_(tenantId)) { Logger.log(`runCouponTestTokyoflower 中止: dry_run=true（発行しない） runId=${runId}`); return null; }

  let last = null;
  for (let i = 0; i < COUPON_TEST_VARIANTS_.length; i++) {
    const variant = COUPON_TEST_VARIANTS_[i], out = {};
    const params = couponTestParams_(new Date(), variant);
    const target = { order_number: `coupon_test_${runId}`, buyer_key: '', rule_id: 'coupon_test' };
    const coupon = issueCoupon(tenantId, target, { force: true, params: params, testRunId: runId, out: out });
    Logger.log(`[coupon_test_${runId}] 試行${i + 1}/${COUPON_TEST_VARIANTS_.length} variant=${variant} ok=${!!coupon}\n--- 送信XML ---\n${out.xml}\n--- レスポンス全文 ---\n${out.body}`);
    if (coupon) {
      Logger.log(`[coupon_test_${runId}] 成功 couponCode=${coupon.coupon_id} get_url=${coupon.get_url} 開始=${Utilities.formatDate(params.start, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm')} 終了=${Utilities.formatDate(params.end, 'Asia/Tokyo', 'yyyy-MM-dd HH:mm')} variant=${variant}`);
      return { ok: true, runId: runId, coupon: coupon, variant: variant };
    }
    last = out;
    if (!/wrong format/i.test(String(out.body || ''))) { Logger.log(`[coupon_test_${runId}] 形式以外のエラーのため再試行しません`); break; }
  }
  Logger.log(`[coupon_test_${runId}] 失敗（発行されていません）。最後のレスポンス: ${last ? last.body : ''}`);
  return { ok: false, runId: runId };
}
