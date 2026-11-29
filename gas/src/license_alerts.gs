/**
 * license_alerts.gs — 楽天APIライセンスキー（licenseKey）の期限管理と店舗向けの段階警告
 *
 * 期限の取得元（優先順。最初に「正しい日付」が取れたものを使う）:
 *   1. tenant_secrets(rms).meta.license_expires_at   … 店舗が「メール設定」で入力 / キー更新時に updateCredentials_ が揃える
 *   2. tenant_secrets(rms).meta.expiry               … 申込・キー更新時の入力（従来の値。運営宛て checkLicenseExpiry もこれを見ていた）
 *   3. settings.license_expires_at                   … api_key シート運用の旧店舗用（setLicenseExpiresAt_ が rms 行の無い店舗に書く）
 *   4. api_key シートの expiry                        … 旧店舗
 *
 * 認証エラー: 楽天APIが 401/403 を返したら Script Properties RMS_AUTH_ERROR_SINCE__<tenantId> に最初の時刻を記録し、
 *   200 を返したら削除する（テナントシートには書かない）。新しいキーの保存（updateCredentials_）でも削除する。
 *
 * 送信記録: マスターの license_alerts タブ（id, tenant_id, episode, stage, sent_at, cause, days_left, to）。
 *   episode は期限系なら expires_at、認証系なら auth_error_since。期限日を更新する／認証が復旧して再発すると episode が変わり段階がリセットされる。
 * 秘密値（serviceSecret / licenseKey）はメール・ログ・応答のどこにも出さない（このファイルは読みもしない）。
 */

const RMS_AUTH_ERROR_PREFIX_ = 'RMS_AUTH_ERROR_SINCE__';
const LICENSE_ALERTS_SHEET_ = 'license_alerts';
const LICENSE_ALERTS_HEADER_ = ['id', 'tenant_id', 'episode', 'stage', 'sent_at', 'cause', 'days_left', 'to'];
const LICENSE_WARN_DAYS_ = 14;   // この日数以内（0〜14日）で店舗画面の帯・段階メールの対象

// ===== 日付の純粋関数 =====

/** 'yyyy-MM-dd' で、かつ実在する日付か（2026-02-30 は false） */
function isRealDateStr_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s === undefined || s === null ? '' : s));
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** 値を JST の 'yyyy-MM-dd' に正規化。空・不正・実在しない日付は '' */
function normLicenseDate_(v) {
  if (v === undefined || v === null || v === '') return '';
  const s = toJstDateString_(v);
  return s && isRealDateStr_(s) ? s : '';
}

/** 期限日 expStr と今日 todayStr（どちらも 'yyyy-MM-dd'）の差の日数。期限当日=0、過ぎたら負。空・不正なら null */
function licenseDaysLeft_(expStr, todayStr) {
  if (!isRealDateStr_(expStr) || !isRealDateStr_(todayStr)) return null;
  const p = s => { const a = s.split('-').map(Number); return Date.UTC(a[0], a[1] - 1, a[2]); };
  return Math.round((p(expStr) - p(todayStr)) / 86400000);
}

/**
 * 期限系の次に送る段階。14日前・7日前・3日前・当日に各1通、超過後は毎日1通。送信済み（sentStages）の段階は null。
 * 8〜14日=d14 / 4〜7日=d7 / 1〜3日=d3 / 0日=d0 / 超過='over:<今日>'。15日以上・期限不明は null。
 * 範囲で判定するのでトリガーが1日飛んでも次の実行で拾える。
 */
function nextLicenseStage_(daysLeft, sentStages, todayStr) {
  if (daysLeft === null || daysLeft === undefined || isNaN(daysLeft) || daysLeft >= 15) return null;
  let stage;
  if (daysLeft < 0) stage = 'over:' + todayStr;
  else if (daysLeft === 0) stage = 'd0';
  else if (daysLeft <= 3) stage = 'd3';
  else if (daysLeft <= 7) stage = 'd7';
  else stage = 'd14';
  return (sentStages || []).indexOf(stage) >= 0 ? null : stage;
}

/**
 * 認証エラー系の次に送る段階。初回は 'auth_first'、以降は1日1回 'auth:<今日>'。
 * auth_first を送った日は 'auth:<その日>' も送信済みとして記録する（呼び出し側 processLicenseAlerts_）ので、同日に2通送らない。
 */
function nextAuthErrorStage_(sentStages, todayStr) {
  const sent = sentStages || [];
  if (sent.indexOf('auth_first') < 0) return 'auth_first';
  const daily = 'auth:' + todayStr;
  return sent.indexOf(daily) < 0 ? daily : null;
}

// ===== 期限の取得・保存 =====

/** 期限 'yyyy-MM-dd' を返す（取れなければ ''）。優先順はファイル冒頭のとおり。各取得元の失敗は握って次へ */
function getLicenseExpiresAt_(tenantId) {
  let meta = null;
  try { const m = getTenantSecretMeta_(tenantId, 'rms'); if (m) meta = m.meta || {}; } catch (e) { meta = null; }
  const cands = [
    () => meta ? meta.license_expires_at : '',
    () => meta ? meta.expiry : '',
    () => getTenantSettingValue_(tenantId, 'license_expires_at'),
    () => getApiKeyRow_(tenantId).get('expiry'),   // 行が無いと throw する
  ];
  for (let i = 0; i < cands.length; i++) {
    let v = '';
    try { v = normLicenseDate_(cands[i]()); } catch (e) { v = ''; }
    if (v) return v;
  }
  return '';
}

/**
 * 期限を保存する。'' は削除（meta / settings の license_expires_at を空にする。meta.expiry は触らない）。
 * rms 行があれば tenant_secrets の meta、無ければ（api_key シート運用の旧店舗）settings.license_expires_at へ。
 * 戻り値: { ok:true, license_expires_at } | { ok:false, error }
 */
function setLicenseExpiresAt_(tenantId, value) {
  const v = String(value === undefined || value === null ? '' : value).trim();
  if (v !== '' && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !isRealDateStr_(v))) return { ok: false, error: 'invalid_date' };
  try {
    const rms = getTenantSecretMeta_(tenantId, 'rms');
    if (rms) {
      if (!mergeTenantSecretMeta_(tenantId, 'rms', { license_expires_at: v })) return { ok: false, error: 'save_failed' };
    } else {
      const r = setTenantSettingValueAdmin_(tenantId, 'license_expires_at', v);
      if (!r.ok) return { ok: false, error: 'save_failed' };
    }
    return { ok: true, license_expires_at: v };
  } catch (e) {
    Logger.log(`setLicenseExpiresAt_ error [${tenantId}]: ${String(e.message).substring(0, 120)}`);
    return { ok: false, error: 'internal_error' };
  }
}

// ===== 認証エラーの記録（Script Properties。テナントシートには書かない） =====

function getRmsAuthErrorSince_(tenantId) {
  try { return PropertiesService.getScriptProperties().getProperty(RMS_AUTH_ERROR_PREFIX_ + tenantId) || ''; } catch (e) { return ''; }
}

function clearRmsAuthError_(tenantId) {
  PropertiesService.getScriptProperties().deleteProperty(RMS_AUTH_ERROR_PREFIX_ + tenantId);
}

/**
 * 楽天API呼び出しの結果を記録する。401/403 → 未記録なら今を記録、200 → 記録があれば削除、その他は何もしない。
 * 受注取得の流れを止めないよう、絶対に throw しない。
 */
function noteRmsAuthResult_(tenantId, httpCode) {
  try {
    const code = Number(httpCode);
    const props = PropertiesService.getScriptProperties();
    const key = RMS_AUTH_ERROR_PREFIX_ + tenantId;
    if (code === 401 || code === 403) {
      if (!props.getProperty(key)) props.setProperty(key, Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss'));
    } else if (code === 200) {
      if (props.getProperty(key)) props.deleteProperty(key);
    }
  } catch (e) { /* 記録に失敗しても受注取得は続ける */ }
}

// ===== 状態 =====

/** { expires_at, days_left, auth_error_since, state, banner }。state: auth_error / expired / warn / ok / unknown */
function getLicenseStatus_(tenantId, todayStr) {
  const today = todayStr || billingToday_();
  const expires = getLicenseExpiresAt_(tenantId);
  const days = licenseDaysLeft_(expires, today);
  const authSince = getRmsAuthErrorSince_(tenantId);
  let state;
  if (authSince) state = 'auth_error';
  else if (days === null) state = 'unknown';
  else if (days < 0) state = 'expired';
  else if (days <= LICENSE_WARN_DAYS_) state = 'warn';
  else state = 'ok';
  return { expires_at: expires, days_left: days, auth_error_since: authSince, state: state, banner: state === 'auth_error' || state === 'expired' || state === 'warn' };
}

/** 管理画面向け: active 店舗のうち帯が出る（要対応）ものを、認証エラー先頭・残り日数の昇順で返す。読み取りのみ（license_alerts タブは作らない） */
function listLicenseProblems_(todayStr) {
  const today = todayStr || billingToday_();
  const out = [];
  listAllTenants_().forEach(t => {
    if (t.status !== 'active') return;
    let s;
    try { s = getLicenseStatus_(t.tenant_id, today); } catch (e) { return; }
    if (!s.banner) return;
    out.push({ tenant_id: t.tenant_id, shop_name: t.shop_name, cause: s.state, expires_at: s.expires_at, days_left: s.days_left, auth_error_since: s.auth_error_since });
  });
  const rank = p => (p.cause === 'auth_error' ? 0 : 1);
  const dl = p => (p.days_left === null ? Infinity : p.days_left);
  out.sort((a, b) => rank(a) - rank(b) || dl(a) - dl(b));
  return out;
}

// ===== 送信記録（license_alerts タブ） =====

/** create=false のときタブが無ければ null（読み取り専用の呼び出し用） */
function getLicenseAlertsSheet_(create) {
  const ss = getMasterWorkbook_();
  let sh = ss.getSheetByName(LICENSE_ALERTS_SHEET_);
  if (!sh && create) { sh = ss.insertSheet(LICENSE_ALERTS_SHEET_); sh.appendRow(LICENSE_ALERTS_HEADER_); }
  return sh || null;
}

/** セルの episode を文字列に揃える。Sheets が日付・日時の文字列を Date に自動変換した場合に備える（kind: 'auth' は日時、それ以外は日付） */
function licenseEpisodeKey_(v, stage) {
  if (v instanceof Date) {
    return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, 'Asia/Tokyo', String(stage).indexOf('auth') === 0 ? 'yyyy-MM-dd HH:mm:ss' : 'yyyy-MM-dd');
  }
  return String(v === undefined || v === null ? '' : v);
}

/** 送信済み段階の配列（tenant_id と episode が一致する行だけ）。rows は読み込み済みの二次元配列（ヘッダ除く） */
function licenseSentStages_(rows, tenantId, episode) {
  const out = [];
  rows.forEach(r => {
    if (String(r[1]) !== tenantId) return;
    const stage = String(r[3]);
    if (licenseEpisodeKey_(r[2], stage) === String(episode)) out.push(stage);
  });
  return out;
}

function appendLicenseAlert_(tenantId, episode, stage, cause, daysLeft, to) {
  getLicenseAlertsSheet_(true).appendRow([Utilities.getUuid(), tenantId, episode, stage, Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss'), cause, daysLeft === null || daysLeft === undefined ? '' : daysLeft, to]);
}

// ===== メール =====

function buildLicenseAlertMail_(tenant, cause, stage, status) {
  const shop = String(tenant.shop_name || tenant.tenant_id).replace(/[\r\n]+/g, ' ');
  const prefix = '【要対応】ステップ侍：';
  let subject, situation;
  if (cause === 'auth_error') {
    subject = `${prefix}楽天APIの認証に失敗しています（${shop}）`;
    situation = [`■ 状況: 楽天APIの認証に失敗しています（${status.auth_error_since} から）。`];
    if (status.expires_at) situation.push(`■ ライセンスキーの有効期限（登録値）: ${status.expires_at}`);
  } else if (status.days_left < 0) {
    subject = `${prefix}楽天APIのライセンスキーの有効期限が切れています（${shop}）`;
    situation = [`■ 状況: ライセンスキーの有効期限が切れています。`, `■ 有効期限: ${status.expires_at}（${-status.days_left}日経過）`];
  } else if (status.days_left === 0) {
    subject = `${prefix}楽天APIのライセンスキーは本日が有効期限です（${shop}）`;
    situation = [`■ 状況: ライセンスキーの有効期限は本日です。`, `■ 有効期限: ${status.expires_at}`];
  } else {
    subject = `${prefix}楽天APIのライセンスキーの有効期限まであと${status.days_left}日です（${shop}）`;
    situation = [`■ 状況: ライセンスキーの有効期限が近づいています。`, `■ 有効期限: ${status.expires_at}（あと${status.days_left}日）`];
  }
  const lines = [`${shop} 様`, ''].concat(situation, [
    '',
    'このままですと、受注の取り込みとフォローメール・レビューお礼メールが止まります。',
    '',
    '■ 対処手順',
    '1. 楽天 RMS →「店舗様向け情報・サービス」→「WEB APIサービス」で licenseKey を再発行します。',
    '2. ステップ侍の管理画面「認証情報」で serviceSecret と新しい licenseKey を入力し、「接続テストして更新」を押します。',
    '3. 新しい有効期限を、ステップ侍の「メール設定」画面の「楽天APIキーの期限」に入力します（RMS の WEB API サービスの画面に表示されている日付です）。',
    '',
    '解決しない場合は、このメールに返信してください。',
  ]);
  return { subject: subject, body: lines.join('\n') };
}

// ===== 日次の判定 =====

/**
 * 日次の判定（runLicenseCheck から呼ぶ）。status=active の店舗だけ。認証エラーを優先、無ければ期限。
 * 1店舗1回の実行で最大1通。宛先は master の shop_email（無ければログのみ）。同じ段階は episode ごとに二度送らない。
 * 戻り値: 送った { tenant_id, stage }[]
 */
function processLicenseAlerts_(todayStr) {
  const today = todayStr || billingToday_();
  const done = [];
  let rows = null;   // license_alerts の既存行（初回に必要になった時だけ読む）
  const loadRows = () => {
    if (rows === null) { const sh = getLicenseAlertsSheet_(false); rows = sh ? sh.getDataRange().getValues().slice(1) : []; }
    return rows;
  };
  listAllTenants_().forEach(t => {
    if (t.status !== 'active') return;
    try {
      const s = getLicenseStatus_(t.tenant_id, today);
      let cause, episode, stage;
      if (s.auth_error_since) {
        cause = 'auth_error'; episode = s.auth_error_since;
        stage = nextAuthErrorStage_(licenseSentStages_(loadRows(), t.tenant_id, episode), today);
      } else if (s.days_left !== null && s.days_left <= LICENSE_WARN_DAYS_) {
        cause = s.days_left < 0 ? 'expired' : 'warn'; episode = s.expires_at;
        stage = nextLicenseStage_(s.days_left, licenseSentStages_(loadRows(), t.tenant_id, episode), today);
      }
      if (!stage) return;
      if (!t.shop_email) { Logger.log(`processLicenseAlerts_: 宛先なし tenant=${t.tenant_id} stage=${stage}`); return; }
      const mail = buildLicenseAlertMail_(t, cause, stage, s);
      MailApp.sendEmail(t.shop_email, mail.subject, mail.body);
      const log = (st, to) => { appendLicenseAlert_(t.tenant_id, episode, st, cause, s.days_left, to); loadRows().push(['', t.tenant_id, episode, st]); };
      log(stage, '1件');
      if (stage === 'auth_first') log('auth:' + today, 'covered');   // 初回を送った日は、その日の毎日分も送信済み
      done.push({ tenant_id: t.tenant_id, stage: stage });
    } catch (e) {
      Logger.log(`processLicenseAlerts_ error [${t.tenant_id}]: ${String(e.message).substring(0, 120)}`);
    }
  });
  return done;
}
