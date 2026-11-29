/**
 * admin_api.gs — 管理者（サービス運営者）用 JSON API
 *
 * すべて ADMIN_TOKEN（Script Properties）で認証する。テナントトークンでは呼べない。
 * webapp.gs の doPost から ADMIN_ACTIONS_ に含まれる action だけがここへ来る。
 *
 * 目的: 2店舗目以降の搭載を GASエディタを開かずに、管理者UI（webui/admin.html）から
 *       「テナント作成 → 設定 → 認証情報チェック → 遡及取得 → トークン発行 → 有効化」まで行えるようにする。
 *
 * 安全設計:
 *  - 秘密情報（serviceSecret / licenseKey / トークン平文 / ハッシュ）は list_tenants の応答に含めない
 *  - トークン平文は issue_tenant_token の応答に一度だけ含まれる（シートにはハッシュのみ）
 *  - set_tenant_status で active にするには、認証情報・go_live_date・follow_days が揃っている必要がある（fail-closed）
 *  - 破壊的操作は purge_tenant のみ（purge.gs）。disabled のテナント限定・tenant_id 再入力・事前に Drive へ複製。シート本体は削除せず PURGED_ に改名するだけ
 */

const ADMIN_ACTIONS_ = [
  'list_tenants', 'create_tenant', 'setup_config_sheets', 'set_tenant_status',
  'issue_tenant_token', 'revoke_tenant_token',
  'get_tenant_settings', 'set_tenant_setting',
  'check_credentials', 'probe_tenant', 'ensure_columns',
  'backfill_start', 'backfill_status', 'backfill_reset',
  'bridge_config_hint', 'system_status', 'create_invite', 'set_credentials', 'set_smtp', 'reset_password',
  'set_billing', 'ensure_billing_schema', 'purge_tenant',
  'issue_ext_token', 'revoke_ext_token', 'final_delete_tenant',
  'dry_run_review_tiers', 'list_sync_problems', 'list_license_problems',
  'list_coupon_problems', 'retry_coupon_issue',
];

const TENANT_ID_PATTERN_ = /^[a-z0-9][a-z0-9_-]{2,29}$/;

function handleAdminAction_(req) {
  try {
    requireAdmin_(req.token);
  } catch (e) {
    return jsonResponse_({ ok: false, error: 'unauthorized' });
  }
  const payload  = req.payload || {};
  const tenantId = String(payload.tenant_id || '');

  try {
    switch (req.action) {
      case 'list_tenants':        return jsonResponse_({ ok: true, tenants: adminListTenants_() });
      case 'dry_run_review_tiers': return withTenant_(tenantId, () => dryRunReviewTiers(tenantId, payload.days));   // 送信せず、送る予定の内容を返す（review_tiers.gs）
      case 'list_sync_problems':  return jsonResponse_({ ok: true, problems: listSyncProblems_() });   // 拡張の取り込みが止まっている店舗（sync_alerts.gs）
      case 'list_license_problems': return jsonResponse_({ ok: true, problems: listLicenseProblems_() });   // 楽天APIのライセンスキーが期限切れ間近・認証エラーの店舗（license_alerts.gs）
      case 'list_coupon_problems': return jsonResponse_({ ok: true, problems: listCouponProblems_() });   // クーポン自動発行に失敗した注文（coupon_issue.gs）
      case 'retry_coupon_issue':  return withTenant_(tenantId, () => retryCouponIssue_(tenantId, payload.order_number));   // 失敗の記録を「再判定待ち」に戻す（次の毎時実行で再発行）
      case 'create_tenant':       return jsonResponse_(adminCreateTenant_(payload));
      case 'setup_config_sheets': return withTenant_(tenantId, () => ({ ok: true, result: setupTenantConfigSheets_(tenantId) }));
      case 'set_tenant_status':   return withTenant_(tenantId, () => adminSetStatus_(tenantId, String(payload.status || '')));
      case 'issue_tenant_token':  return withTenant_(tenantId, () => ({ ok: true, tenant_id: tenantId, token: issueTenantToken_(tenantId) }));
      case 'revoke_tenant_token': return withTenant_(tenantId, () => ({ ok: true, revoked: revokeTenantToken_(tenantId) }));
      case 'get_tenant_settings': return withTenant_(tenantId, () => ({ ok: true, settings: getTenantSettingsRaw_(tenantId) || [] }));
      case 'set_tenant_setting':  return withTenant_(tenantId, () => adminSetSetting_(tenantId, payload));
      case 'check_credentials':   return withTenant_(tenantId, () => adminCheckCredentials_(tenantId));
      case 'probe_tenant':        return withTenant_(tenantId, () => ({ ok: true, rows: probeAnalytics_(tenantId) }));
      case 'ensure_columns':      return withTenant_(tenantId, () => ({ ok: true, added: ensureAnalyticsColumns_(tenantId) }));
      case 'backfill_start':      return withTenant_(tenantId, () => ({ ok: true, result: startBackfill_(tenantId) }));
      case 'backfill_status':     return withTenant_(tenantId, () => ({ ok: true, cursor: PropertiesService.getScriptProperties().getProperty(backfillCursorKey_(tenantId)) || null, pending: listBackfillPendingTenants_() }));
      case 'backfill_reset':      return withTenant_(tenantId, () => { PropertiesService.getScriptProperties().deleteProperty(backfillCursorKey_(tenantId)); return { ok: true }; });
      case 'bridge_config_hint':  return withTenant_(tenantId, () => adminBridgeHint_(tenantId));
      case 'system_status':       return jsonResponse_({ ok: true, status: adminSystemStatus_() });
      case 'create_invite':       return jsonResponse_(adminCreateInvite_(payload));
      case 'set_credentials':     return withTenant_(tenantId, () => updateCredentials_(tenantId, payload)); // 接続テスト成功時のみ暗号化保存（onboarding.gs）
      case 'set_smtp':            return withTenant_(tenantId, () => updateSmtp_(tenantId, payload));
      case 'set_billing':         return withTenant_(tenantId, () => adminSetBilling_(tenantId, payload));
      case 'purge_tenant':        return jsonResponse_(adminPurgeTenant_(payload));   // purge.gs（disabled のみ・tenant_id 再入力・複製後に削除）
      case 'final_delete_tenant': return jsonResponse_(adminFinalDeleteTenant_(payload)); // purge.gs（purge 済みの複製・PURGED シートをゴミ箱へ移すだけ）
      case 'issue_ext_token':     return withTenant_(tenantId, () => ({ ok: true, tenant_id: tenantId, token: issueExtToken_(tenantId) })); // reviews_ext.gs（平文は一度だけ）
      case 'revoke_ext_token':    return withTenant_(tenantId, () => ({ ok: true, revoked: revokeExtToken_(tenantId) }));
      case 'ensure_billing_schema': return jsonResponse_({ ok: true, result: ensureBillingSchema_() });
      case 'reset_password':      return withTenant_(tenantId, () => ({ ok: true, tenant_id: tenantId, password: setTenantPassword_(tenantId, String(payload.password || '') || null) }));
      default:                    return jsonResponse_({ ok: false, error: 'unknown_action' });
    }
  } catch (e) {
    Logger.log(`handleAdminAction_ error [${req.action}]: ${e.message}`);
    return jsonResponse_({ ok: false, error: 'internal_error', detail: String(e.message).substring(0, 200) });
  }
}

/** tenant_id の存在確認をしてから fn を実行する */
function withTenant_(tenantId, fn) {
  if (!tenantId) return jsonResponse_({ ok: false, error: 'tenant_id_required' });
  const t = listAllTenants_().find(x => x.tenant_id === tenantId);
  if (!t) return jsonResponse_({ ok: false, error: 'tenant_not_found' });
  return jsonResponse_(fn(t));
}

// ===== 一覧 =====

/** billing_events から tenant ごとの最新 terms_agreed を集計 → { tenant_id: { version, agreed_at } } */
function latestTermsByTenant_() {
  const out = {};
  try {
    const rows = getBillingEventsSheet_().getDataRange().getValues().slice(1);
    rows.forEach(r => {
      if (String(r[4]) !== 'terms_agreed') return;
      const note = String(r[7] || '');
      const v = (note.match(/terms_version=([^;]*)/) || [])[1] || '';
      const a = (note.match(/terms_agreed_at=([^;]*)/) || [])[1] || String(r[8] || '');
      const tid = String(r[2]);
      if (!out[tid] || a >= out[tid].agreed_at) out[tid] = { version: v, agreed_at: a };   // +09:00 固定の ISO8601 は文字列比較で時系列順
    });
  } catch (e) { Logger.log('latestTermsByTenant_ skip: ' + e.message); }
  return out;
}

function adminListTenants_() {
  const tenants   = listAllTenants_();
  const authAll   = ensureAuthColumns_().getDataRange().getValues();
  const authRows  = authAll.slice(1);
  const pending   = listBackfillPendingTenants_();
  const terms     = latestTermsByTenant_();   // billing_events を1回だけ読む
  const extTokens = extTokenSummaryByTenant_(authAll);   // 拡張用トークンの有無・発行日時・最終受信日時（平文・ハッシュは含めない）
  return tenants.map(t => {
    const out = {
      tenant_id: t.tenant_id, shop_name: t.shop_name, status: t.status,
      shop_email: t.shop_email, cc_email: t.cc_email, spreadsheet_id: t.spreadsheet_id,
      active_tokens: authRows.filter(r => String(r[0]) === t.tenant_id && r[3] === 'active' && String(r[4] || 'token') === 'token').length,
      has_password:  authRows.some(r => String(r[0]) === t.tenant_id && r[3] === 'active' && String(r[4] || '') === 'password'),
      ext_token_active: !!extTokens[t.tenant_id], ext_token_issued_at: (extTokens[t.tenant_id] || {}).issued_at || '', ext_last_received_at: (extTokens[t.tenant_id] || {}).last_received_at || '',
      has_credentials: false, credentials_expiry: '',
      backfill_cursor: (pending.find(p => p.tenantId === t.tenant_id) || {}).cursor || null,
      settings: {},
      terms_version: (terms[t.tenant_id] || {}).version || '', terms_agreed_at: (terms[t.tenant_id] || {}).agreed_at || '',
    };
    const rms = getTenantSecretMeta_(t.tenant_id, 'rms');
    if (rms) { out.has_credentials = true; out.credentials_expiry = String(rms.meta.expiry || ''); out.credentials_source = 'self'; }
    else {
      try {
        const api = getApiKeyRow_(t.tenant_id);
        out.has_credentials = !!(api.get('serviceSecret') && api.get('licenseKey'));
        out.credentials_expiry = toJstDateString_(api.get('expiry')) || ''; out.credentials_source = 'legacy';
      } catch (e) { /* api_key 行なし */ }
    }
    out.has_smtp = !!getTenantSecretMeta_(t.tenant_id, 'smtp');
    try { const b = readBillingRow_(t.tenant_id); out.billing = b ? { plan: b.plan, billing_provider: b.billing_provider, billing_status: b.billing_status, trial_end: b.trial_end, billing_note: b.billing_note } : null; } catch (e) { out.billing = null; }
    if (t.status !== 'disabled') {
      try {
        ['go_live_date', 'dry_run', 'follow_days_after_ship'].forEach(k => { const v = getTenantSettingValue_(t.tenant_id, k); out.settings[k] = (k === 'go_live_date' && v) ? toJstDateString_(v) : v; });
      } catch (e) { out.settings_error = 'sheet_unreadable'; }
    }
    return out;
  });
}

// ===== 作成 =====

function adminCreateTenant_(p) {
  const tenantId  = String(p.tenant_id || '').trim();
  const shopName  = String(p.shop_name || '').trim();
  const shopEmail = String(p.shop_email || '').trim();
  const ccEmail   = String(p.cc_email || '').trim();
  if (!TENANT_ID_PATTERN_.test(tenantId)) return { ok: false, error: 'invalid_tenant_id', hint: '英小文字・数字・_・- で3〜30文字' };
  if (!shopName) return { ok: false, error: 'shop_name_required' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(shopEmail)) return { ok: false, error: 'invalid_shop_email' };
  if (listAllTenants_().some(t => t.tenant_id === tenantId)) return { ok: false, error: 'tenant_exists' };
  const spreadsheetId = createTenant(shopName, tenantId, shopEmail, ccEmail, p.plan === 'monitor' ? 'monitor' : 'standard');
  return { ok: true, tenant_id: tenantId, spreadsheet_id: spreadsheetId, status: 'setup' };
}

// ===== ステータス =====

/** active にするための前提を列挙する。空配列なら有効化可 */
function activationBlockers_(tenantId) {
  const blockers = [];
  if (!getTenantSecretMeta_(tenantId, 'rms')) {
    try {
      const api = getApiKeyRow_(tenantId);
      if (!api.get('serviceSecret') || !api.get('licenseKey')) blockers.push('RMS キーが未登録（店舗のセルフ登録 or api_key シート）');
    } catch (e) { blockers.push('RMS キーが未登録（店舗のセルフ登録 or api_key シート）'); }
  }
  if (!getTenantSecretMeta_(tenantId, 'smtp') && tenantId !== LEGACY_GLOBAL_FALLBACK_TENANT_) blockers.push('SMTP 認証が未登録（店舗のセルフ登録）');
  const t = listAllTenants_().find(x => x.tenant_id === tenantId);
  if (!t || !t.shop_email) blockers.push('マスターシートの shop_email が未設定');
  const goLive = getTenantGoLiveDate_(tenantId);
  if (!goLive) blockers.push('settings.go_live_date が未設定');
  else if (!checkGoLiveDateNotPast_(goLive).ok && !hasSendHistory_(tenantId)) blockers.push(`settings.go_live_date(${goLive}) が過去日です。今日以降の日付に設定してください（過去の注文への一斉送信を防ぐため。送信実績のある稼働店の再開は対象外）`);
  if (getFollowDaysAfterShip_(tenantId) === null) blockers.push('settings.follow_days_after_ship が未設定/不正');
  if (!billingDecision_(tenantId).allowed) blockers.push('課金ステータスが稼働可ではない（trial期間内 または active が必要。trial は申込完了時に起算。未起算なら set_billing の start_trial）');
  if (!getTenantTemplateRaw_(tenantId, 'follow_v1')) blockers.push('templates.follow_v1 が無い');
  return blockers;
}

/** sends に送信成功の行が1件でもあるか（稼働実績のあるテナントの再開と、初回 active 化を区別する） */
function hasSendHistory_(tenantId) {
  try {
    const sh = getTenantSpreadsheet(tenantId).getSheetByName('sends');
    if (!sh) return false;
    return sh.getDataRange().getValues().slice(1).some(r => String(r[6]) === 'sent');
  } catch (e) { return false; }
}

function adminSetStatus_(tenantId, status) {
  if (status === 'active') {
    const blockers = activationBlockers_(tenantId);
    if (blockers.length) return { ok: false, error: 'activation_requirements_not_met', blockers: blockers };
  }
  return setTenantStatus_(tenantId, status);
}

// ===== 設定 =====

function adminSetSetting_(tenantId, p) {
  if (!p.key || p.value === undefined || p.value === null) return { ok: false, error: 'key_and_value_required' };
  const key = String(p.key), value = String(p.value);
  if (key === 'go_live_date' && value && !toJstDateString_(value)) return { ok: false, error: 'invalid_date' };
  if (key === 'dry_run' && !['true', 'false'].includes(value.toLowerCase())) return { ok: false, error: 'dry_run_must_be_true_or_false' };
  if (key === 'follow_days_after_ship' && (isNaN(Number(value)) || Number(value) < 0)) return { ok: false, error: 'invalid_number' };
  const r = setTenantSettingValueAdmin_(tenantId, key, value);
  return r.ok ? { ok: true, key: key, value: value } : r;
}

// ===== 認証情報チェック（読み取り専用・RMS へ最小の検索を1回投げる） =====

function adminCheckCredentials_(tenantId) {
  let creds;
  try { creds = getRmsCredentials(tenantId); }
  catch (e) { return { ok: false, error: 'credentials_missing', detail: String(e.message).substring(0, 200) }; }

  const to = new Date(), from = new Date(); from.setDate(from.getDate() - 1);
  const res = UrlFetchApp.fetch(`${RMS_BASE}/order/searchOrder/`, {
    method: 'post', contentType: 'application/json; charset=UTF-8',
    headers: getRmsAuthHeader_(tenantId),
    payload: JSON.stringify({ dateType: 1, startDatetime: formatRmsDate_(from), endDatetime: formatRmsDate_(to),
      orderProgressList: [100, 200, 300, 400, 500, 600, 700], PaginationRequestModel: { requestRecordsAmount: 1, requestPage: 1 } }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  let msg = '';
  try { const j = JSON.parse(res.getContentText()); msg = (j.MessageModelList || []).map(m => `${m.messageType}:${m.messageCode}`).join(', '); } catch (e) {}
  return { ok: code === 200, http_code: code, rms_message: msg, shop_name: creds.shop_name, sid: creds.sid,
           expiry: creds.expiry, from_email: creds.from_email };
}

// ===== ブリッジ設定のヒント =====

function adminBridgeHint_(tenantId) {
  const t = listAllTenants_().find(x => x.tenant_id === tenantId);
  return {
    ok: true,
    note: 'smtp_bridge の config.php に以下を追記し WinSCP でアップロードする。SMTP ID/パスワードは店舗の RMS「あんしんメルアドサービス」設定画面で発行されたもの',
    snippet: [
      `// tenants[] に追加`,
      `'${tenantId}' => [`,
      `  'smtp_user' => '<<店舗のあんしんメルアド SMTP ID>>',`,
      `  'smtp_pass' => '<<店舗のあんしんメルアド SMTP パスワード>>',`,
      `  'from_email' => '${t.shop_email}',`,
      `],`,
      `// allowed_sender_emails / allowed_recipient_emails に追加`,
      `'${t.shop_email}',`,
    ].join('\n'),
  };
}

// ===== システム状態（読み取り専用） =====

function adminSystemStatus_() {
  const props = PropertiesService.getScriptProperties();
  return {
    dry_run_global: isDryRun_(),
    secrets_key_set: !!PropertiesService.getScriptProperties().getProperty('SECRETS_KEY'),
    test_mail_to_set: !!props.getProperty('TEST_MAIL_TO'),
    triggers: ScriptApp.getProjectTriggers().map(t => t.getHandlerFunction()),
    backfill_pending: listBackfillPendingTenants_(),
    tenants_active: listActiveTenants().map(t => t.tenant_id),
  };
}

// ===== 招待（店舗セルフ登録） =====

/**
 * tenant_id / shop_name / shop_email を受け取り、未作成ならテナントを setup で作成してから招待コードを発行する。
 * 招待コードの平文はこの応答にのみ含まれる（シートにはハッシュ）。
 */
function adminCreateInvite_(p) {
  const tenantId = String(p.tenant_id || '').trim();
  if (!TENANT_ID_PATTERN_.test(tenantId)) return { ok: false, error: 'invalid_tenant_id' };
  const wantMonitor = p.plan === 'monitor';   // それ以外の値は無視（standard 扱い）
  let monitor = null;
  if (!listAllTenants_().some(t => t.tenant_id === tenantId)) {
    const r = adminCreateTenant_(p);
    if (!r.ok) return r;
  } else if (wantMonitor) {
    monitor = makeMonitor_(tenantId);   // 既存テナントへの再発行: set_billing make_monitor と同じ処理
    if (!monitor.ok) return monitor;
  }
  const inv = createInvite_(tenantId);
  const b = readBillingRow_(tenantId);
  return { ok: true, tenant_id: tenantId, plan: (b && b.plan) || 'standard', invite: inv.invite, expires_at: inv.expires_at,
           onboard_url: 'https://step-samurai.ginzasugiden.com/webui/onboard.html' };
}
