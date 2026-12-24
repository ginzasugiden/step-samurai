/**
 * diag_ext_alert.gs — 拡張の「要対応」警告の診断（読み取り専用）
 *
 * GAS エディタで diagExtAlertTokyoflower を実行すると、実行ログに DIAG_JSON_BEGIN ... DIAG_JSON_END を1回出力する。
 * シートへの書き込み・タブや列の作成・メール送信はしない。トークンのハッシュ・メールアドレス・購入者情報は出さない。
 *
 * 判定:
 *   A（誤検知）… 取り込みの成功が48時間以内にあり、その後の失敗報告も無い
 *   B（停止）  … 成功の記録が無い / 最終成功から48時間超 / 最終成功より後に失敗の報告がある
 *   対象外     … status が active でない、または有効な ext_review トークンが無い
 */

const DIAG_EXT_KEYS_ = ['ext_problem_since', 'ext_status', 'ext_status_at', 'ext_version', 'last_review_sync_at'];

function diagExtAlertTokyoflower() { return diagExtAlert_('tokyoflower'); }

/** セルの値を { type, value } に（Date はシートのタイムゾーンで秒まで） */
function diagCell_(v, tz) {
  if (v instanceof Date) return { type: 'date', value: Utilities.formatDate(v, tz, 'yyyy-MM-dd HH:mm:ss') };
  return { type: typeof v, value: String(v) };
}

function diagTz_(ss) { return ss.getSpreadsheetTimeZone ? ss.getSpreadsheetTimeZone() : 'Asia/Tokyo'; }

/** タブを読むだけ。無ければ空（作らない） */
function diagTable_(ss, name) {
  const sheet = ss.getSheetByName(name);
  const data = sheet ? sheet.getDataRange().getValues() : [];
  const header = (data[0] || []).map(String);
  return { sheet: sheet, data: data, rows: data.slice(1), idx: c => header.indexOf(c) };
}

function diagExtAlert_(tenantId, nowMs) {
  nowMs = nowMs || Date.now();
  const out = { tenant_id: tenantId, now: fmtJstFromMs_(nowMs) };
  const tenant = listAllTenants_().find(t => t.tenant_id === tenantId);
  if (!tenant) { out.error = 'tenant_not_found'; Logger.log('DIAG_JSON_BEGIN\n' + JSON.stringify(out) + '\nDIAG_JSON_END'); return out; }

  const master = getMasterWorkbook_();
  const ss = SpreadsheetApp.openById(tenant.spreadsheet_id);
  const masterTz = diagTz_(master), tz = diagTz_(ss);
  out.status = tenant.status;
  out.timezones = { tenant_sheet: tz, master_sheet: masterTz };

  // settings（コードの読み取りを通さず直接読む）
  const st = diagTable_(ss, 'settings');
  const ki = st.idx('key'), vi = st.idx('value');
  const count = {};
  st.rows.forEach(r => { const k = String(r[ki]); if (k) count[k] = (count[k] || 0) + 1; });
  out.duplicate_keys = Object.keys(count).filter(k => count[k] > 1);
  const display = st.sheet ? st.sheet.getDataRange().getDisplayValues() : [];
  const formats = st.sheet ? st.sheet.getDataRange().getNumberFormats() : [];
  out.settings = {};
  DIAG_EXT_KEYS_.forEach(k => { out.settings[k] = []; });
  const current = {};   // コードが読む値（settingMap_ と同じく後の行が勝つ）
  st.rows.forEach((r, i) => {
    const k = String(r[ki]);
    if (DIAG_EXT_KEYS_.indexOf(k) < 0) return;
    const c = diagCell_(r[vi], tz);
    current[k] = settingValueStr_(k, r[vi], ss);
    out.settings[k].push({ row: i + 2, type: c.type, value: c.value, display: (display[i + 1] || [])[vi], format: (formats[i + 1] || [])[vi], code_value: current[k] });
  });

  // 有効な拡張トークン（日時だけ。ハッシュは出さない）
  const au = diagTable_(master, 'tenant_auth');
  const summary = au.data.length ? extTokenSummaryByTenant_(au.data)[tenantId] : null;
  out.ext_token = au.rows.filter(r => String(r[au.idx('tenant_id')]) === tenantId && String(r[au.idx('kind')]) === 'ext_review')
    .map(r => ({ status: String(r[au.idx('status')]), issued_at: diagCell_(r[au.idx('issued_at')], masterTz), last_used_at: diagCell_(r[au.idx('last_used_at')] || '', masterTz) }));

  // sync_alerts の該当行
  const sa = diagTable_(master, 'sync_alerts');
  const mine = sa.rows.filter(r => String(r[sa.idx('tenant_id')]) === tenantId);
  out.sync_alerts = {
    total: mine.length,
    episode_since_date_rows: mine.filter(r => r[sa.idx('episode_since')] instanceof Date).length,
    last_rows: mine.slice(-30).map(r => ({
      episode_since: diagCell_(r[sa.idx('episode_since')], masterTz), stage: String(r[sa.idx('stage')]), sent_at: diagCell_(r[sa.idx('sent_at')], masterTz).value,
      cause: String(r[sa.idx('cause')]), elapsed_hours: r[sa.idx('elapsed_hours')],
    })),
  };

  // 最後にレビューが入った日時（拡張経由の行の updated_at。0件の取り込みでは動かない）
  const rv = diagTable_(ss, 'reviews');
  let lastReview = '', extRows = 0;
  rv.rows.forEach(r => {
    if (String(r[rv.idx('source')]) !== 'chrome_ext') return;
    extRows++;
    const at = diagCell_(r[rv.idx('updated_at')] || '', tz).value;
    if (at > lastReview) lastReview = at;
  });
  out.reviews = { chrome_ext_rows: extRows, last_updated_at: lastReview };

  // 判定
  const lastUsed = summary ? summary.last_received_at : '';
  const success = [current.last_review_sync_at, lastUsed].map(parseJstMs_).filter(x => !isNaN(x));
  const lastMs = success.length ? Math.max.apply(null, success) : NaN;
  const reportedMs = parseJstMs_(current.ext_status_at);
  const failedAfter = (current.ext_status === 'failed' || current.ext_status === 'not_logged_in') && !(reportedMs < lastMs);
  out.last_success_at = isNaN(lastMs) ? '' : fmtJstFromMs_(lastMs);
  if (tenant.status !== 'active' || !summary) { out.verdict = '対象外'; out.reason = tenant.status !== 'active' ? 'not_active' : 'no_active_ext_token'; }
  else if (isNaN(lastMs)) { out.verdict = 'B'; out.reason = 'no_success_record'; }
  else if ((nowMs - lastMs) / 3600000 > SYNC_STALE_HOURS_) { out.verdict = 'B'; out.reason = 'no_success_48h'; }
  else if (failedAfter) { out.verdict = 'B'; out.reason = 'failed_after_last_success:' + current.ext_status; }
  else { out.verdict = 'A'; out.reason = 'recent_success'; }
  out.had_success_since_token_issued = !!(summary && lastMs > parseJstMs_(summary.issued_at));

  Logger.log('DIAG_JSON_BEGIN\n' + JSON.stringify(out) + '\nDIAG_JSON_END');
  return out;
}
