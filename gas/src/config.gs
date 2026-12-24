/**
 * config.gs — テナント別 settings / templates シート管理
 *
 * 設計方針：
 *  - テナントの spreadsheet 内に settings / templates タブを持たせ、
 *    Script Properties ではなくテナント自身のシートで運用値・文面を管理できるようにする。
 *  - 読み取りは CacheService で5分キャッシュ（毎時トリガー等での読み過多防止）。
 *  - settings/templates タブが無い、または値が不正なテナントは fail-closed
 *    （既定値で動かさず、送信・発行をスキップして警告ログを出す）。
 *    例外：coupon_valid_days のような「無くても安全に既定値で継続してよい」数値パラメータのみ、
 *    明示的にコード内既定値へフォールバックする（下記の各関数コメント参照）。
 *  - テンプレート文字列は {{key}} 形式のプレースホルダを正規表現で置換するのみで、
 *    テンプレートリテラルとして評価（eval）しない。ユーザー編集文字列を実行しない安全設計。
 */

const CONFIG_CACHE_TTL_SEC = 300; // 5分

// ===== 日付比較（GO_LIVE_DATE境界のタイムゾーンバグ対策） =====

/**
 * Date型/文字列いずれで入っていても、Asia/Tokyoのカレンダー日付として
 * 'yyyy-MM-dd' 文字列に正規化する。
 *
 * 背景: new Date("yyyy-MM-dd") はUTC 0時として解釈されるため、Asia/Tokyo(UTC+9)の
 * シートDate値（JST 0時）と直接比較すると9時間分のズレが生じ、GO_LIVE_DATE当日発送の
 * 注文が誤って除外されるバグがあった。日付同士は必ずこの文字列表現に正規化してから
 * 比較すること（文字列の辞書順 = 日付順になるため、比較は単純な文字列比較でよい）。
 *
 * 既に 'yyyy-MM-dd' で始まる文字列はタイムゾーン変換せずそのまま使う
 * （= それ自体がカレンダー日付そのものであり、UTC/JSTどちらの深夜として解釈すべきかという
 * 曖昧さを持ち込まないため）。それ以外の文字列やDate型はAsia/Tokyoのカレンダー日付に変換する。
 */
function toJstDateString_(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (isNaN(value.getTime())) return null;
    return Utilities.formatDate(value, 'Asia/Tokyo', 'yyyy-MM-dd');
  }
  const str = String(value).trim();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) return null;
  return Utilities.formatDate(parsed, 'Asia/Tokyo', 'yyyy-MM-dd');
}

/** 'yyyy-MM-dd' が実在する暦日か（文字列のみ。月13・2月30日などは false） */
function isValidYmdStr_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s === null || s === undefined ? '' : s));
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * 発送日(shipDate: Date型/文字列いずれも可)が GO_LIVE_DATE（'yyyy-MM-dd'文字列）以降かどうかを
 * 正規化した日付文字列同士の比較で判定する（境界＝GO_LIVE_DATE当日は「含む」）。
 * mailer.gs sendPendingMails / coupon_engine.gs evaluateCoupons の両方がこの1関数を共用する。
 * shipDateが不正/空、またはgoLiveDateStrが不正な場合は false（fail-closed=対象外）。
 */
function isOnOrAfterGoLiveDate_(shipDate, goLiveDateStr) {
  const shipStr = toJstDateString_(shipDate);
  if (!shipStr || !goLiveDateStr) return false;
  return shipStr >= goLiveDateStr;
}

// ===== プレースホルダ置換 =====

// メール文面で使用を許可する既知のプレースホルダ一覧。
// update_template 保存時、これに無い変数名は「未知」として警告する。
const KNOWN_TEMPLATE_PLACEHOLDERS_ = [
  'buyer_name', 'shop_name', 'ship_date', 'discount',
  'coupon_valid_until', 'coupon_get_url', 'shop_signature',
  'review_url', 'rating', 'coupon_url', 'order_history_url', 'line_link_url',
];

/**
 * {{key}} 形式のプレースホルダを vars[key] で置換する。
 * テンプレートリテラル評価(eval)は一切行わない単純な正規表現置換。
 * vars に無いキーはそのまま `{{key}}` の文字列として残す（サイレントに消さない）。
 */
function renderTemplate_(str, vars) {
  return String(str).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      const v = vars[key];
      return (v === null || v === undefined) ? '' : String(v);
    }
    return match;
  });
}

/** 文面内の {{...}} のうち KNOWN_TEMPLATE_PLACEHOLDERS_ に無いものを列挙する（保存時の警告用） */
function findUnknownPlaceholders_(str) {
  const found = new Set();
  const re = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  let m;
  while ((m = re.exec(String(str))) !== null) {
    if (!KNOWN_TEMPLATE_PLACEHOLDERS_.includes(m[1])) found.add(m[1]);
  }
  return [...found];
}

// ===== settings タブ =====

/** 秒まで必要な日時キー。Sheets は 'yyyy-MM-dd HH:mm:ss' を Date に自動変換するため、読むときに元の形式へ戻す */
const SETTING_DATETIME_KEYS_ = ['last_review_sync_at', 'ext_status_at', 'ext_problem_since'];

/** settings の value セルを文字列にする。Date は日付キーなら 'yyyy-MM-dd'、日時キーならシートのタイムゾーンで秒まで */
function settingValueStr_(key, v, ss) {
  if (!(v instanceof Date)) return String(v ?? '');
  if (SETTING_DATETIME_KEYS_.indexOf(key) < 0) return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
  const tz = ss && ss.getSpreadsheetTimeZone ? ss.getSpreadsheetTimeZone() : 'Asia/Tokyo';
  return Utilities.formatDate(v, tz, 'yyyy-MM-dd HH:mm:ss');
}

/**
 * settings タブの全行を返す（キャッシュあり）。
 * タブ自体が無ければ null（呼び出し側は fail-closed で扱うこと）。
 */
function getTenantSettingsRaw_(tenantId) {
  const cache    = CacheService.getScriptCache();
  const cacheKey = `settings__${tenantId}`;
  const cached   = cache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('settings');
  if (!sheet) return null;

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];
  const header = data[0];
  const idx    = col => header.indexOf(col);

  const rows = data.slice(1)
    .filter(r => r[idx('key')])
    .map(r => ({
      key:                String(r[idx('key')]),
      value:              settingValueStr_(String(r[idx('key')]), r[idx('value')], ss),
      description:        String(r[idx('description')] || ''),
      editable_by_tenant: String(r[idx('editable_by_tenant')]).toUpperCase() === 'TRUE',
    }));

  cache.put(cacheKey, JSON.stringify(rows), CONFIG_CACHE_TTL_SEC);
  return rows;
}

/** 指定キーの value（文字列）を返す。settings タブが無い/キーが無ければ null */
function getTenantSettingValue_(tenantId, key) {
  const rows = getTenantSettingsRaw_(tenantId);
  if (!rows) return null;
  const row = rows.find(r => r.key === key);
  return row ? row.value : null;
}

/** 店舗画面（update_setting / get_settings）では編集不可にするキー（旧方式の参考表示のみ。管理者用 setTenantSettingValueAdmin_ は従来どおり書ける） */
const STORE_READONLY_SETTING_KEYS_ = ['review_thanks_min_rating'];

/**
 * settings タブの1行を更新する（WebAPI update_setting から呼ばれる）。
 * editable_by_tenant=TRUE の行のみ書き込み可。
 */
function setTenantSettingValue_(tenantId, key, value) {
  if (STORE_READONLY_SETTING_KEYS_.indexOf(key) >= 0) return { ok: false, error: 'not_editable' };   // シートの editable_by_tenant が TRUE でも店舗からは書かせない
  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('settings');
  if (!sheet) return { ok: false, error: 'settings_sheet_missing' };

  const data   = sheet.getDataRange().getValues();
  const header = data[0];
  const idx    = col => header.indexOf(col);
  const keyIdx      = idx('key');
  const valueIdx    = idx('value');
  const editableIdx = idx('editable_by_tenant');

  for (let i = 1; i < data.length; i++) {
    if (data[i][keyIdx] === key) {
      const editable = String(data[i][editableIdx]).toUpperCase() === 'TRUE';
      if (!editable) return { ok: false, error: 'not_editable' };
      sheet.getRange(i + 1, valueIdx + 1).setValue(sheetSafeText_(value));   // 店舗入力: 数式として評価させない（文字列のみ対象）
      invalidateTenantConfigCache_(tenantId);
      return { ok: true };
    }
  }
  return { ok: false, error: 'unknown_key' };
}

/**
 * フォローメールを送るまでの発送後経過日数。
 * settings タブ自体が無い/値が不正な場合は null を返し、呼び出し側で全スキップ（fail-closed）させる。
 * mailer.gs sendPendingMails / coupon_engine.gs evaluateCoupons の両方がこの関数を共通参照する。
 */
function getFollowDaysAfterShip_(tenantId) {
  // 店舗設定画面の follow_delay_days（整数1〜30）を優先。無ければ従来の follow_days_after_ship（0以上）を引き継ぐ
  const nv = getTenantSettingValue_(tenantId, 'follow_delay_days');
  if (nv !== null && nv !== '') {
    const m = Number(nv);
    if (Number.isInteger(m) && m >= 1 && m <= 30) return m;
  }
  const raw = getTenantSettingValue_(tenantId, 'follow_days_after_ship');
  const n   = Number(raw);
  if (raw === null || raw === '' || isNaN(n) || n < 0) return null;
  return n;
}

/**
 * クーポン有効期間（日数）。
 * これは送信可否を左右する安全ゲートではなく単なる有効期限の長さなので、
 * settings が無い/不正な場合は既存挙動と同じ既定値30日にフォールバックする
 * （fail-closedにはしない。coupon issue自体はDRY_RUN側の安全ゲートで別途守られている）。
 */
function getCouponValidDays_(tenantId) {
  const raw = getTenantSettingValue_(tenantId, 'coupon_valid_days');
  const n   = Number(raw);
  if (raw === null || raw === '' || isNaN(n) || n <= 0) return 30;
  return n;
}

// ===== templates タブ =====

/**
 * templates タブから1テンプレートを返す（キャッシュあり）。
 * タブ自体が無い、または template_id の行が無ければ null。
 */
function getTenantTemplateRaw_(tenantId, templateId) {
  const cache    = CacheService.getScriptCache();
  const cacheKey = `template__${tenantId}__${templateId}`;
  const cached   = cache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('templates');
  if (!sheet) return null;

  const data   = sheet.getDataRange().getValues();
  const header = data[0];
  const idx    = col => header.indexOf(col);
  const row    = data.slice(1).find(r => r[idx('template_id')] === templateId);
  if (!row) return null;

  const tpl = {
    template_id: templateId,
    subject:     String(row[idx('subject')] || ''),
    body:        String(row[idx('body')] || ''),
    updated_at:  row[idx('updated_at')] || '',
  };

  cache.put(cacheKey, JSON.stringify(tpl), CONFIG_CACHE_TTL_SEC);
  return tpl;
}

const KNOWN_TEMPLATE_IDS_ = ['follow_v1', 'coupon_v1', 'review_thanks_v1'];

/**
 * templates タブの1行を更新する（WebAPI update_template から呼ばれる）。
 * 未知のプレースホルダは呼び出し側（webapp.gs）が警告として拾うため、ここでは保存のみ行う。
 */
function setTenantTemplate_(tenantId, templateId, subject, body) {
  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('templates');
  if (!sheet) return { ok: false, error: 'templates_sheet_missing' };

  const data   = sheet.getDataRange().getValues();
  const header = data[0];
  const idx    = col => header.indexOf(col);
  const idIdx  = idx('template_id');

  for (let i = 1; i < data.length; i++) {
    if (data[i][idIdx] === templateId) {
      const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
      sheet.getRange(i + 1, idx('subject') + 1).setValue(sheetSafeText_(subject));
      sheet.getRange(i + 1, idx('body') + 1).setValue(sheetSafeText_(body));
      sheet.getRange(i + 1, idx('updated_at') + 1).setValue(now);
      invalidateTenantConfigCache_(tenantId);
      return { ok: true };
    }
  }
  return { ok: false, error: 'unknown_template_id' };
}

function invalidateTenantConfigCache_(tenantId) {
  const cache = CacheService.getScriptCache();
  cache.remove(`settings__${tenantId}`);
  KNOWN_TEMPLATE_IDS_.forEach(id => cache.remove(`template__${tenantId}__${id}`));
}

// ===== 初期文面（setupTenantConfigSheets_ が templates タブへ投入する既定値） =====

const FOLLOW_V1_SUBJECT_DEFAULT_ = '【{{shop_name}}】お花はお手元に届きましたでしょうか';

const FOLLOW_V1_BODY_DEFAULT_ =
`{{buyer_name}} 様

このたびは「{{shop_name}}」をご利用いただき、誠にありがとうございます。
ご注文の商品は{{ship_date}}に発送いたしました。
商品の状態やお届けの状況に、何か気になる点はございませんでしたか。

【お花を長くお楽しみいただくために】
・水は毎日取り替え、茎先を少し切り戻すと長持ちします
・直射日光とエアコンの風が当たる場所は避けてください
ご贈答でお送りいただいた場合は、お届け先様にもお伝えいただけますと幸いです。

もしよろしければ、レビューにてご感想をお聞かせください。
今後の商品づくり・店づくりの参考にさせていただきます。
レビューをご投稿いただいた方には、次回のご注文でお使いいただける
クーポンを後日メールにてお届けしております。

＜レビューの書き方＞
【楽天にログイン】→【購入履歴】→ 対象商品の【商品レビューを書く】→【投稿する】

※万一、お花の傷みや配送の不備がございましたら、レビューの前に
　下記よりご連絡ください。すぐに対応いたします。

本メールの配信停止をご希望の場合は、下記お問い合わせ先までお知らせください。
---
{{shop_signature}}`;

const COUPON_V1_SUBJECT_DEFAULT_ = '【{{shop_name}}】レビューご投稿ありがとうございます｜クーポンをお届けします';

const COUPON_V1_BODY_DEFAULT_ =
`{{buyer_name}} 様

このたびはレビューをご投稿いただき、誠にありがとうございます。
スタッフ一同、大変励みになります。

ささやかですが、次回のご注文でお使いいただけるクーポンをご用意しました。

━━━━━━━━━━━━━━━━━━
　割引金額：{{discount}}円OFF
　有効期限：{{coupon_valid_until}}
━━━━━━━━━━━━━━━━━━

クーポンは下記URLから「獲得」いただくことでご利用いただけます。
{{coupon_get_url}}

またのご利用を心よりお待ちしております。

---
{{shop_signature}}`;

const REVIEW_THANKS_V1_SUBJECT_DEFAULT_ = '【{{shop_name}}】レビューご投稿ありがとうございます';

const REVIEW_THANKS_V1_BODY_DEFAULT_ =
`{{buyer_name}} 様

このたびはレビューをご投稿いただき、誠にありがとうございます。
お花は生きものですので、お手元に届いたあとのご感想をお聞かせいただけることが
私どもにとって何よりの励みであり、次の一輪をより良くするための道しるべになります。

いただいたご感想はスタッフ全員で拝見し、商品づくり・お届けの改善に活かしてまいります。
もしお花の傷みや配送についてお気づきの点がございましたら、
お手数ですが下記までお知らせください。すぐに対応いたします。

またのご利用を心よりお待ちしております。

---
{{shop_signature}}`;

/** テンプレ初期値の一覧（templates タブに無い行だけを追記する ensureTenantTemplateRows_ が使う） */
const TEMPLATE_DEFAULTS_ = () => ([
  { template_id: 'follow_v1',        subject: FOLLOW_V1_SUBJECT_DEFAULT_,        body: FOLLOW_V1_BODY_DEFAULT_ },
  { template_id: 'coupon_v1',        subject: COUPON_V1_SUBJECT_DEFAULT_,        body: COUPON_V1_BODY_DEFAULT_ },
  { template_id: 'review_thanks_v1', subject: REVIEW_THANKS_V1_SUBJECT_DEFAULT_, body: REVIEW_THANKS_V1_BODY_DEFAULT_ },
]);

/**
 * templates タブに無い template_id の行を既定文面で追記する（冪等・既存行は一切触らない）。
 * 戻り値: 追加した template_id 配列。templates タブ自体が無ければ []（setupTenantConfigSheets_ を先に）。
 */
function ensureTenantTemplateRows_(tenantId) {
  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('templates');
  if (!sheet) return [];
  const data   = sheet.getDataRange().getValues();
  const header = data[0].map(String);
  const idIdx  = header.indexOf('template_id');
  const existing = new Set(data.slice(1).map(r => String(r[idIdx] || '')));
  const now   = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  const added = [];
  TEMPLATE_DEFAULTS_().forEach(def => {
    if (existing.has(def.template_id)) return;
    sheet.appendRow([def.template_id, def.subject, def.body, now]);
    added.push(def.template_id);
  });
  if (added.length) invalidateTenantConfigCache_(tenantId);
  return added;
}

/**
 * テナントの settings / templates タブを新設する（初回セットアップ用・手動実行）。
 * 既に存在する場合はスキップする（既存データを壊さない）。
 */
function setupTenantConfigSheets_(tenantId) {
  const ss = getTenantSpreadsheet(tenantId);
  const result = { tenantId, settingsCreated: false, templatesCreated: false };

  let settings = ss.getSheetByName('settings');
  if (!settings) {
    settings = ss.insertSheet('settings');
    settings.appendRow(['key', 'value', 'description', 'editable_by_tenant']);
    settings.appendRow(['follow_days_after_ship', '5', 'フォローメールを送る発送後の経過日数', 'TRUE']);
    settings.appendRow(['coupon_valid_days', '30', 'クーポンの有効期間（発行開始からの日数）', 'TRUE']);
    settings.appendRow([
      'coupon_rules',
      JSON.stringify([
        { rule_id: 'first_purchase',  discount: 300, enabled: true },
        { rule_id: 'repeat_purchase', discount: 300, enabled: true },
      ]),
      'クーポンルール(JSON配列)。rule_id/discount/enabledのみ編集可能。購入回数レンジ等の構造はコード側(coupon_engine.gs)で固定',
      'FALSE',
    ]);
    result.settingsCreated = true;
    Logger.log(`[${tenantId}] settings タブを新規作成しました`);
  } else {
    Logger.log(`[${tenantId}] settings タブは既に存在します（作成スキップ）`);
  }

  let templates = ss.getSheetByName('templates');
  if (!templates) {
    templates = ss.insertSheet('templates');
    templates.appendRow(['template_id', 'subject', 'body', 'updated_at']);
    const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
    templates.appendRow(['follow_v1', FOLLOW_V1_SUBJECT_DEFAULT_, FOLLOW_V1_BODY_DEFAULT_, now]);
    templates.appendRow(['coupon_v1', COUPON_V1_SUBJECT_DEFAULT_, COUPON_V1_BODY_DEFAULT_, now]);
    result.templatesCreated = true;
    Logger.log(`[${tenantId}] templates タブを新規作成し、初期文面(follow_v1/coupon_v1)を投入しました`);
  } else {
    Logger.log(`[${tenantId}] templates タブは既に存在します（作成スキップ）`);
  }

  result.templateRowsAdded = ensureTenantTemplateRows_(tenantId);
  result.settingsKeysAdded = ensureTenantSettingsKeys_(tenantId);
  invalidateTenantConfigCache_(tenantId);
  Logger.log(`setupTenantConfigSheets_ 完了: ${JSON.stringify(result)}`);
  return result;
}

// =========================================================
// テナント別の運用ガード（旧: Script Properties のグローバル値）
//
// GO_LIVE_DATE / DRY_RUN / EXCLUDE_ORDERS / SHOP_SIGNATURE__OVERRIDE は元々スクリプト全体で
// 1つの値しか持てず、2店舗目を有効化した瞬間に tokyoflower の稼働開始日が他店にも適用される
// （＝他店の過去注文にフォローメールが飛ぶ）経路があった。以下はすべてテナントの settings タブから読む。
//
// 互換: tokyoflower に限り、settings に値が無い場合は旧グローバル値へフォールバックする
// （移行漏れで本番が止まらないための保険。ensureTenantSettingsKeys_ で settings 側に移してしまえば不要になる）。
// tokyoflower 以外はフォールバックせず fail-closed（未設定＝送らない）。
// =========================================================

const LEGACY_GLOBAL_FALLBACK_TENANT_ = 'tokyoflower';

/** テナントの稼働開始日 'yyyy-MM-dd'。未設定/不正なら null（呼び出し側で全スキップ） */
function getTenantGoLiveDate_(tenantId) {
  const raw = getTenantSettingValue_(tenantId, 'go_live_date');
  if (raw) return toJstDateString_(raw);
  if (tenantId === LEGACY_GLOBAL_FALLBACK_TENANT_) {
    const g = PropertiesService.getScriptProperties().getProperty('GO_LIVE_DATE');
    return g ? toJstDateString_(g) : null;
  }
  return null;
}

/**
 * テナントの DRY_RUN。グローバル DRY_RUN=true は全テナント共通のキルスイッチとして常に優先。
 * settings.dry_run が 'true' ならそのテナントのみ実送信・実発行を止める。
 * settings に行が無いテナントは安全側（true）。tokyoflower のみ旧グローバル値に従う。
 */
function isTenantDryRun_(tenantId) {
  if (isDryRun_()) return true;
  const raw = getTenantSettingValue_(tenantId, 'dry_run');
  if (raw === null) return tenantId !== LEGACY_GLOBAL_FALLBACK_TENANT_;
  return String(raw).toLowerCase() === 'true';
}

/** テナントの一時除外注文番号（settings.exclude_orders カンマ区切り）。tokyoflower は旧 EXCLUDE_ORDERS も合算 */
function getTenantExcludedOrders_(tenantId) {
  const set = new Set();
  const add = raw => String(raw || '').split(',').map(s => s.trim()).filter(Boolean).forEach(s => set.add(s));
  add(getTenantSettingValue_(tenantId, 'exclude_orders'));
  if (tenantId === LEGACY_GLOBAL_FALLBACK_TENANT_) {
    add(PropertiesService.getScriptProperties().getProperty('EXCLUDE_ORDERS'));
  }
  return set;
}

// ----- 店舗自身による除外注文の管理（店舗ログイン後の画面） -----
// 操作できるのはセッション（トークン）から解決した自店の settings.exclude_orders だけ。tenant_id は引数で受けず、呼び出し側が渡す。
const EXCLUDE_ORDER_PATTERN_ = /^\d{4,}-\d{8}-\d{4,}$/;   // 楽天の注文番号 <sid>-yyyyMMdd-<番号>
const EXCLUDE_ORDERS_MAX_ = 500;

/** settings.exclude_orders に登録済みの注文番号（店舗が管理する分のみ。旧グローバル EXCLUDE_ORDERS は含めない） */
function listTenantExcludedOrders_(tenantId) {
  return String(getTenantSettingValue_(tenantId, 'exclude_orders') || '').split(',').map(s => s.trim()).filter(Boolean);
}

/** 除外注文を1件追加/削除する。同時更新を避けるため ScriptLock を取る。戻り値 { ok, orders } か { ok:false, error } */
function modifyTenantExcludedOrder_(tenantId, orderNumber, add) {
  const on = String(orderNumber || '').trim();
  if (!EXCLUDE_ORDER_PATTERN_.test(on)) return { ok: false, error: 'invalid_order_number' };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: 'busy' };
  try {
    invalidateTenantConfigCache_(tenantId);   // 最新値を読んでから更新する
    const cur = listTenantExcludedOrders_(tenantId);
    const has = cur.indexOf(on) >= 0;
    let next = cur;
    if (add) {
      if (!has) {
        if (cur.length >= EXCLUDE_ORDERS_MAX_) return { ok: false, error: 'too_many_excluded_orders' };
        next = cur.concat([on]);
      }
    } else if (has) {
      next = cur.filter(x => x !== on);
    }
    if (next !== cur) {
      const r = setTenantSettingValueAdmin_(tenantId, 'exclude_orders', next.join(','));
      if (!r.ok) return r;
    }
    return { ok: true, orders: next };
  } finally { lock.releaseLock(); }
}

/** テナントの署名上書き（settings.shop_signature_override）。空なら null */
function getTenantSignatureOverride_(tenantId) {
  const raw = getTenantSettingValue_(tenantId, 'shop_signature_override');
  if (raw) return String(raw);
  if (tenantId === LEGACY_GLOBAL_FALLBACK_TENANT_) {
    return PropertiesService.getScriptProperties().getProperty('SHOP_SIGNATURE__OVERRIDE') || null;
  }
  return null;
}

/**
 * settings タブに存在すべきキー一覧と既定値。
 * editable_by_tenant=FALSE のキーは管理者（ADMIN_TOKEN）のみ変更できる。
 * defaultFor(tenantId) は tokyoflower の場合に旧グローバル値を初期値として引き継ぐ。
 */
const TENANT_SETTING_DEFS_ = [
  { key: 'follow_days_after_ship', value: '5',  description: 'フォローメールを送る発送後の経過日数', editable: 'TRUE' },
  { key: 'coupon_valid_days',      value: '30', description: 'クーポンの有効期間（発行開始からの日数）', editable: 'TRUE' },
  { key: 'coupon_rules',
    value: JSON.stringify([{ rule_id: 'first_purchase', discount: 300, enabled: true }, { rule_id: 'repeat_purchase', discount: 300, enabled: true }]),
    description: 'クーポンルール(JSON配列)。rule_id/discount/enabledのみ編集可能', editable: 'FALSE' },
  { key: 'go_live_date', value: '', description: '稼働開始日(yyyy-MM-dd)。この日以降に発送された注文だけがフォロー対象。未設定なら送信しない', editable: 'FALSE',
    defaultFor: t => t === LEGACY_GLOBAL_FALLBACK_TENANT_ ? (PropertiesService.getScriptProperties().getProperty('GO_LIVE_DATE') || '') : '' },
  { key: 'dry_run', value: 'true', description: 'true の間はこの店舗のメール送信・クーポン発行を行わない（ログのみ）', editable: 'FALSE',
    defaultFor: t => t === LEGACY_GLOBAL_FALLBACK_TENANT_ ? (isDryRun_() ? 'true' : 'false') : 'true' },
  { key: 'exclude_orders', value: '', description: '一時的にフォロー対象から外す注文番号（カンマ区切り）', editable: 'FALSE',
    defaultFor: t => t === LEGACY_GLOBAL_FALLBACK_TENANT_ ? (PropertiesService.getScriptProperties().getProperty('EXCLUDE_ORDERS') || '') : '' },
  { key: 'shop_signature_override', value: '', description: 'メール署名を上書きする場合に記入（空なら店舗名＋問い合わせURLを自動生成）', editable: 'TRUE',
    defaultFor: t => t === LEGACY_GLOBAL_FALLBACK_TENANT_ ? (PropertiesService.getScriptProperties().getProperty('SHOP_SIGNATURE__OVERRIDE') || '') : '' },
  { key: 'review_thanks_since', value: '', description: 'レビューお礼メールの対象とするレビュー投稿日の下限(yyyy-MM-dd)。未設定なら送らない（過去レビューへの一斉送信を防ぐ）', editable: 'FALSE' },
  { key: 'review_thanks_min_rating', value: '3', description: '（旧方式・参考表示のみ）★の区切りはメール設定画面（settings.html）のレビューお礼で編集します', editable: 'FALSE' },
  { key: 'license_expires_at', value: '', description: '楽天APIライセンスキーの有効期限(yyyy-MM-dd)。api_key シート運用の旧店舗用（rms を登録済みの店舗は tenant_secrets の meta に保存）', editable: 'FALSE' },
  { key: 'coupon_enabled', value: 'false', description: 'クーポン自動発行を有効にするか。true のテナントだけ発行する（未設定・false は発行しない＝fail-closed）', editable: 'FALSE' },
  { key: 'max_sends_per_run', value: '', description: '1回（毎時）の実行で送るメールの上限件数。空なら既定50。上限に達した分は次回以降に回る', editable: 'FALSE' },
  { key: 'review_ingest_enabled', value: 'false', description: 'ECOS からのレビュー自動取込（Webhook ingest_reviews）を受け付けるか。false の間は受信を拒否する（fail-closed）', editable: 'FALSE' },
  { key: 'follow_delay_days', value: '', description: '店舗設定画面のフォローメール送信日数（出荷日から。整数1〜30）。空なら follow_days_after_ship を使う', editable: 'FALSE' },
  { key: 'review_tier_count', value: '', description: 'レビューお礼の段階数(1/2/3)。空=未保存で送信しない（fail-closed）', editable: 'FALSE' },
  { key: 'review_tier_b1', value: '', description: '段階の区切り1（tier1=★5〜b1）', editable: 'FALSE' },
  { key: 'review_tier_b2', value: '', description: '段階の区切り2（3段階のみ。tier2=★(b1-1)〜b2）', editable: 'FALSE' },
  { key: 'tier_coupon_diff_agreed_at', value: '', description: '段階ごとに異なるクーポンURLの確認に同意した日時', editable: 'FALSE' },
  { key: 'tier_coupon_diff_agreed_by', value: '', description: '上記に同意した人', editable: 'FALSE' },
  { key: 'tier1_enabled', value: '', description: '段階1のお礼メールを送るか(true/false)', editable: 'FALSE' },
  { key: 'tier1_subject', value: '', description: '段階1の件名', editable: 'FALSE' },
  { key: 'tier1_body', value: '', description: '段階1の本文', editable: 'FALSE' },
  { key: 'tier1_coupon_url', value: '', description: '段階1のクーポンURL（https かつ *.rakuten.co.jp のみ。空欄可）', editable: 'FALSE' },
  { key: 'tier2_enabled', value: '', description: '段階2のお礼メールを送るか(true/false)', editable: 'FALSE' },
  { key: 'tier2_subject', value: '', description: '段階2の件名', editable: 'FALSE' },
  { key: 'tier2_body', value: '', description: '段階2の本文', editable: 'FALSE' },
  { key: 'tier2_coupon_url', value: '', description: '段階2のクーポンURL', editable: 'FALSE' },
  { key: 'tier3_enabled', value: '', description: '段階3のお礼メールを送るか(true/false)', editable: 'FALSE' },
  { key: 'tier3_subject', value: '', description: '段階3の件名', editable: 'FALSE' },
  { key: 'tier3_body', value: '', description: '段階3の本文', editable: 'FALSE' },
  { key: 'tier3_coupon_url', value: '', description: '段階3のクーポンURL', editable: 'FALSE' },
  { key: 'coupon_api_enabled', value: 'false', description: 'レビューお礼のクーポン自動発行を有効にするか。true のときだけ、api モードに設定された段階で発行する（運営のみ変更。未設定・false は従来のURL登録のみ＝fail-closed）', editable: 'FALSE' },
  { key: 'tier1_coupon_mode', value: '', description: '段階1のクーポン方式（空/url=URL登録、api=自動発行）', editable: 'FALSE' },
  { key: 'tier1_coupon_discount_type', value: '', description: '段階1の自動発行: 割引種別（1=定額 2=定率）', editable: 'FALSE' },
  { key: 'tier1_coupon_discount_value', value: '', description: '段階1の自動発行: 割引値（定額1〜99999円 / 定率1〜99%）', editable: 'FALSE' },
  { key: 'tier1_coupon_valid_days', value: '', description: '段階1の自動発行: 有効日数（1〜90）', editable: 'FALSE' },
  { key: 'tier1_coupon_min_amount', value: '', description: '段階1の自動発行: 最低購入金額（0〜999999。0=条件なし）', editable: 'FALSE' },
  { key: 'tier1_coupon_once', value: '', description: '段階1の自動発行: 1人1回(true/false)', editable: 'FALSE' },
  { key: 'tier2_coupon_mode', value: '', description: '段階2のクーポン方式（空/url=URL登録、api=自動発行）', editable: 'FALSE' },
  { key: 'tier2_coupon_discount_type', value: '', description: '段階2の自動発行: 割引種別（1=定額 2=定率）', editable: 'FALSE' },
  { key: 'tier2_coupon_discount_value', value: '', description: '段階2の自動発行: 割引値', editable: 'FALSE' },
  { key: 'tier2_coupon_valid_days', value: '', description: '段階2の自動発行: 有効日数（1〜90）', editable: 'FALSE' },
  { key: 'tier2_coupon_min_amount', value: '', description: '段階2の自動発行: 最低購入金額（0=条件なし）', editable: 'FALSE' },
  { key: 'tier2_coupon_once', value: '', description: '段階2の自動発行: 1人1回(true/false)', editable: 'FALSE' },
  { key: 'tier3_coupon_mode', value: '', description: '段階3のクーポン方式（空/url=URL登録、api=自動発行）', editable: 'FALSE' },
  { key: 'tier3_coupon_discount_type', value: '', description: '段階3の自動発行: 割引種別（1=定額 2=定率）', editable: 'FALSE' },
  { key: 'tier3_coupon_discount_value', value: '', description: '段階3の自動発行: 割引値', editable: 'FALSE' },
  { key: 'tier3_coupon_valid_days', value: '', description: '段階3の自動発行: 有効日数（1〜90）', editable: 'FALSE' },
  { key: 'tier3_coupon_min_amount', value: '', description: '段階3の自動発行: 最低購入金額（0=条件なし）', editable: 'FALSE' },
  { key: 'tier3_coupon_once', value: '', description: '段階3の自動発行: 1人1回(true/false)', editable: 'FALSE' },
  { key: 'last_review_sync_at', value: '', description: '拡張機能が最後にレビュー取込に成功した日時（JST）', editable: 'FALSE' },
  { key: 'ext_status', value: '', description: '拡張機能の最新状態 ok / not_logged_in / failed', editable: 'FALSE' },
  { key: 'ext_status_at', value: '', description: '拡張機能が最後に状態を送ってきた日時（JST）', editable: 'FALSE' },
  { key: 'ext_version', value: '', description: '拡張機能のバージョン', editable: 'FALSE' },
  { key: 'ext_problem_since', value: '', description: '要対応になった時刻（正常に戻ると空に戻す。メール段階の起点）', editable: 'FALSE' },
  // ---- 送信除外（フォローメールにだけ効く。空＝制限なし＝従来どおり） ----
  { key: 'exclude_item_codes', value: '', description: 'フォローメールを送らない商品管理番号（カンマ区切り・最大200件。注文の1つ目の商品で判定）。空=除外なし', editable: 'FALSE' },
  { key: 'follow_min_amount', value: '', description: 'この金額（円）未満の注文にはフォローメールを送らない（整数0〜9999999）。空・0=制限なし', editable: 'FALSE' },
  { key: 'follow_repeat_suppress_days', value: '', description: '同じお客様（buyer_key）へ直近この日数以内にフォローメールを送信済みなら1通目を送らない（0〜365）。空・0=抑止なし', editable: 'FALSE' },
  // ---- フォローメール 2通目・3通目（既定はすべて空＝1通のみ） ----
  { key: 'follow_step2_enabled', value: '', description: 'フォローメール2通目を送るか(true/false)。空=送らない', editable: 'FALSE' },
  { key: 'follow_step2_days', value: '', description: '2通目を送るまでの日数（発送日から。1通目の日数より大きく60以下）', editable: 'FALSE' },
  { key: 'follow_step2_subject', value: '', description: 'フォローメール2通目の件名', editable: 'FALSE' },
  { key: 'follow_step2_body', value: '', description: 'フォローメール2通目の本文', editable: 'FALSE' },
  { key: 'follow_step3_enabled', value: '', description: 'フォローメール3通目を送るか(true/false)。2通目が有効なときだけ有効にできる。空=送らない', editable: 'FALSE' },
  { key: 'follow_step3_days', value: '', description: '3通目を送るまでの日数（発送日から。2通目の日数より大きく90以下）', editable: 'FALSE' },
  { key: 'follow_step3_subject', value: '', description: 'フォローメール3通目の件名', editable: 'FALSE' },
  { key: 'follow_step3_body', value: '', description: 'フォローメール3通目の本文', editable: 'FALSE' },
  { key: 'follow_steps_since', value: '', description: '2通目以降の対象にする発送日の下限(yyyy-MM-dd)。空なら2通目以降は一切送らない（2通目を初めて有効にした日に自動で入る）', editable: 'FALSE' },
  // ---- フォローメールの日数の起点（既定は空＝発送日が起点・現行どおり） ----
  { key: 'follow_trigger', value: '', description: 'フォローメールの日数の起点。空・ship=発送日から（現行）／delivered=お届け完了（配送完了日。無ければ発送日と都道府県から計算した到着推定日）から', editable: 'FALSE' },
  { key: 'ship_from_prefecture', value: '', description: '発送元の都道府県（47都道府県のいずれか。到着推定日の計算用）。空=全国一律の日数', editable: 'FALSE' },
  // ---- LINE連携（line.gs。line_enabled が 'true' と厳密一致の店舗だけ LINE 関連の処理が動く。既定はすべて無効＝従来どおり） ----
  { key: 'line_enabled', value: 'false', description: 'LINE連携を有効にするか。true のテナントだけ LINE 関連の処理（Webhook受信・連携コード・LINE送信）が動く（未設定・false は何もしない＝fail-closed）', editable: 'FALSE' },
  { key: 'line_follow_mode', value: '', description: 'フォローをLINEでも送るか。空=送らない／both=メールとLINEの両方／line_only=連携済みの人にはLINEだけ', editable: 'FALSE' },
  { key: 'line_follow_text', value: '', description: 'フォローLINEの文面（1〜1000字。変数 buyer_name shop_name ship_date review_url order_history_url）', editable: 'FALSE' },
  { key: 'line_thanks_enabled', value: 'false', description: 'レビューお礼をLINEでも送るか(true/false)', editable: 'FALSE' },
  { key: 'line_thanks_text', value: '', description: 'お礼LINEの文面（1〜1000字。変数に rating coupon_url coupon_valid_until も使える）', editable: 'FALSE' },
  { key: 'line_greeting_text', value: '', description: '友だち追加のあいさつ文（1〜1000字。空ならあいさつを送らない）', editable: 'FALSE' },
  { key: 'line_friend_coupon_url', value: '', description: '友だち追加クーポンのURL（https かつ *.rakuten.co.jp のみ。空欄可。あいさつ文の末尾に付く）', editable: 'FALSE' },
];

const MAX_SENDS_PER_RUN_DEFAULT_ = 50;

/** 1回の実行で送るメール数の上限（settings.max_sends_per_run。未設定・不正（1未満・非数）は既定50） */
function getMaxSendsPerRun_(tenantId) {
  const raw = getTenantSettingValue_(tenantId, 'max_sends_per_run');
  const n = Number(raw);
  if (raw === null || raw === '' || isNaN(n) || n < 1) return MAX_SENDS_PER_RUN_DEFAULT_;
  return Math.floor(n);
}

/**
 * 稼働開始日の入力検証（申込時・active 化時に使う）。空は empty、不正な日付は invalid、今日(JST)より前は past。
 * 既存の保存値は検証しない（新規入力・active 化の前提確認にだけ使う）。
 */
function checkGoLiveDateNotPast_(value) {
  if (!value) return { ok: false, error: 'empty' };
  const d = toJstDateString_(value);
  if (!d) return { ok: false, error: 'invalid' };
  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  if (d < today) return { ok: false, error: 'past', date: d, today: today };
  return { ok: true, date: d };
}

/** クーポン発行の有効化（settings.coupon_enabled が 'true' のときだけ true。未設定・タブ無しは false） */
function isTenantCouponEnabled_(tenantId) {
  return String(getTenantSettingValue_(tenantId, 'coupon_enabled') || '').toLowerCase() === 'true';
}

/**
 * クーポン自動発行（レビューお礼の api モード）が有効か。settings.coupon_api_enabled が 'true' と厳密一致のときだけ true
 * （未設定・タブ無し・'TRUE'・'false' などは false＝fail-closed）。課金は呼び出し時に billingAllows_ で別途確認する。coupon_issue.gs 参照
 */
function isCouponApiActive_(tenantId) {
  return getTenantSettingValue_(tenantId, 'coupon_api_enabled') === 'true';
}

/** レビューお礼メールの対象下限日 'yyyy-MM-dd'。未設定/不正なら null（呼び出し側で全スキップ＝fail-closed） */
function getReviewThanksSince_(tenantId) {
  const raw = getTenantSettingValue_(tenantId, 'review_thanks_since');
  return raw ? toJstDateString_(raw) : null;
}

/** レビューお礼メールの最低評価。未設定/不正なら 3 */
function getReviewThanksMinRating_(tenantId) {
  const raw = getTenantSettingValue_(tenantId, 'review_thanks_min_rating');
  const n = Number(raw);
  return (raw === null || raw === '' || isNaN(n)) ? 3 : n;
}

/**
 * settings タブに無いキーを既定値で追記する（冪等・既存行は触らない）。戻り値: 追加したキー配列。
 * settings タブ自体が無ければ setupTenantConfigSheets_ を先に呼ぶこと。
 */
function ensureTenantSettingsKeys_(tenantId) {
  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('settings');
  if (!sheet) return [];
  const data   = sheet.getDataRange().getValues();
  const header = data[0].map(String);
  const keyIdx = header.indexOf('key');
  const existing = new Set(data.slice(1).map(r => String(r[keyIdx] || '')));
  const added = [];
  TENANT_SETTING_DEFS_.forEach(def => {
    if (existing.has(def.key)) return;
    const value = def.defaultFor ? def.defaultFor(tenantId) : def.value;
    sheet.appendRow([def.key, value, def.description, def.editable]);
    added.push(def.key);
  });
  if (added.length) invalidateTenantConfigCache_(tenantId);
  return added;
}

/** 管理者用：editable_by_tenant に関係なく settings の値を書き換える。無いキーは追加する */
function setTenantSettingValueAdmin_(tenantId, key, value) {
  const ss    = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('settings');
  if (!sheet) return { ok: false, error: 'settings_sheet_missing' };
  const data   = sheet.getDataRange().getValues();
  const header = data[0].map(String);
  const keyIdx = header.indexOf('key'), valueIdx = header.indexOf('value');
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][keyIdx]) === key) {
      sheet.getRange(i + 1, valueIdx + 1).setValue(sheetSafeText_(value));
      invalidateTenantConfigCache_(tenantId);
      return { ok: true };
    }
  }
  const def = TENANT_SETTING_DEFS_.find(d => d.key === key);
  if (!def) return { ok: false, error: 'unknown_key' };
  sheet.appendRow([key, sheetSafeText_(value), def.description, def.editable]);
  invalidateTenantConfigCache_(tenantId);
  return { ok: true };
}
