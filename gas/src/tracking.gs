/**
 * tracking.gs — 配送会社・送り状番号・到着推定日（docs/TRACKING.md）
 *
 * 方針（調査結果は docs/TRACKING.md）:
 *  - 3社（ヤマト・佐川・日本郵便）とも「契約なしで使える公式の追跡 API」が確認できなかったため、配送会社のサイト・API へは一切通信しない。
 *  - 配送完了日は「到着推定日」（発送日＋発送元→届け先の都道府県リードタイム）で代用する。
 *  - 住所・電話番号・届け先の氏名・届け先の都道府県は保存しない。届け先の都道府県は到着推定日の計算にだけ使い、保存するのは日付だけ。
 *  - orders タブには carrier / tracking_number / est_delivery_date / delivered_at を末尾追加する（既存列は変えない）。
 *    delivered_at は今回は誰も書かない（将来、配送会社の API をつないだときの配送完了日時用。列だけ用意）。
 */

const TRACKING_ORDER_COLUMNS_ = ['carrier', 'tracking_number', 'est_delivery_date', 'delivered_at'];

/** 発送元・届け先のどちらかが不明なときのリードタイム（日） */
const TRACKING_DEFAULT_LEAD_DAYS_ = 2;

/**
 * 1回（毎時の実行）あたり・テナントごとの配送会社への問い合わせ上限。全テナント合計ではない。
 * UrlFetch の1日の割当（2万回）に対して十分小さい（30件×24回×テナント数）。現状は取得手段が無く、問い合わせは0件。
 */
const TRACKING_MAX_QUERIES_PER_RUN_ = 30;

/**
 * 配送会社ごとのプロバイダ。available が true で fetch(trackingNumber) が { delivered:true, delivered_at:'yyyy-MM-dd' } を返す実装を
 * 入れたときだけ問い合わせが行われる。現状は3社とも取得手段なし（available:false）＝外部通信は一切しない。
 */
const TRACKING_PROVIDERS_ = {
  yamato:    { label: 'ヤマト運輸', available: false, fetch: null,
               reason: '公式の追跡 API は法人契約（ヤマトビジネスメンバーズ）が必要で、Web の荷物お問い合わせは目的外の自動取得になるため、取得しない' },
  sagawa:    { label: '佐川急便', available: false, fetch: null,
               reason: '問い合わせ API は要契約で、2026-09 の不正アクセス以降は提供が止まっている可能性があり、Web 画面の自動取得もしない' },
  japanpost: { label: '日本郵便', available: false, fetch: null,
               reason: '追跡用の公式 API が確認できず（郵便追跡サービスは Web のみ）、Web 画面の自動取得はしない' },
};

function getTrackingProvider_(carrier) {
  const k = String(carrier === null || carrier === undefined ? '' : carrier);
  return Object.prototype.hasOwnProperty.call(TRACKING_PROVIDERS_, k) ? TRACKING_PROVIDERS_[k] : null;
}

// ===== orders タブの列追加 =====

/** orders タブに配送列が無ければ末尾に追加する（冪等。既存列は変えない）。戻り値: 追加した列名の配列 */
function ensureTrackingColumns_(tenantId) {
  const ss     = getTenantSpreadsheet(tenantId);
  const sheet  = ss.getSheetByName('orders');
  if (!sheet) return [];
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  const header  = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || ''));
  const missing = TRACKING_ORDER_COLUMNS_.filter(c => header.indexOf(c) < 0);
  if (missing.length === 0) return [];
  let realLast = header.length;
  while (realLast > 0 && header[realLast - 1] === '') realLast--;
  sheet.getRange(1, realLast + 1, 1, missing.length).setValues([missing]);
  Logger.log(`ensureTrackingColumns_ [${tenantId}]: 列を追加 ${missing.join(', ')}`);
  return missing;
}

// ===== 配送会社・送り状番号の正規化（純粋関数） =====

/**
 * 配送会社コード・名称から 'yamato' / 'sagawa' / 'japanpost' / 'other' / '' を返す。
 * コードは楽天ペイ受注APIの deliveryCompany の値（1001=ヤマト運輸 / 1002=佐川急便 / 1003=日本郵便）を前提にしている。
 * 名称（deliveryCompanyName）でも判定するのは、コード体系が違っていた場合の保険。
 */
function normalizeCarrier_(code, name) {
  const c = String(code === null || code === undefined ? '' : code).trim();
  const n = String(name === null || name === undefined ? '' : name).trim();
  if (c === '1001' || n.indexOf('ヤマト') >= 0) return 'yamato';
  if (c === '1002' || n.indexOf('佐川') >= 0) return 'sagawa';
  if (c === '1003' || n.indexOf('日本郵便') >= 0 || n.indexOf('ゆうパック') >= 0 || n.indexOf('郵便') >= 0) return 'japanpost';
  if (c !== '' || n !== '') return 'other';
  return '';
}

/** 送り状番号の正規化。前後空白を除き、英数字とハイフンだけで40文字以内のものだけ返す（それ以外は ''） */
function normalizeTrackingNumber_(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  return /^[A-Za-z0-9-]{1,40}$/.test(s) ? s : '';
}

/** 発送情報の選び方: shippingNumber が入っている最初のもの。無ければ先頭。無ければ null */
function pickShippingModel_(pkg) {
  const list = (pkg && pkg.ShippingModelList) || [];
  if (!list.length) return null;
  const withNum = list.find(s => s && String(s.shippingNumber === null || s.shippingNumber === undefined ? '' : s.shippingNumber).trim() !== '');
  return withNum || list[0] || null;
}

// ===== 都道府県別リードタイム（純粋関数） =====
// 厳密な配送日数ではなく目安。離島・山間部・時間指定などは考慮していない（実際より早く計算されることがある）。

const PREF_REGION_ = {
  '北海道': '北海道',
  '青森県': '東北', '岩手県': '東北', '宮城県': '東北', '秋田県': '東北', '山形県': '東北', '福島県': '東北',
  '茨城県': '関東', '栃木県': '関東', '群馬県': '関東', '埼玉県': '関東', '千葉県': '関東', '東京都': '関東', '神奈川県': '関東', '山梨県': '関東',
  '新潟県': '信越', '長野県': '信越',
  '富山県': '北陸', '石川県': '北陸', '福井県': '北陸',
  '岐阜県': '東海', '静岡県': '東海', '愛知県': '東海', '三重県': '東海',
  '滋賀県': '関西', '京都府': '関西', '大阪府': '関西', '兵庫県': '関西', '奈良県': '関西', '和歌山県': '関西',
  '鳥取県': '中国', '島根県': '中国', '岡山県': '中国', '広島県': '中国', '山口県': '中国',
  '徳島県': '四国', '香川県': '四国', '愛媛県': '四国', '高知県': '四国',
  '福岡県': '九州', '佐賀県': '九州', '長崎県': '九州', '熊本県': '九州', '大分県': '九州', '宮崎県': '九州', '鹿児島県': '九州',
  '沖縄県': '沖縄',
};

/** 地方の並び（距離表の行・列の順） */
const TRACKING_REGIONS_ = ['北海道', '東北', '関東', '信越', '北陸', '東海', '関西', '中国', '四国', '九州', '沖縄'];

/**
 * 地方どうしのリードタイム（日）。対角＝同じ地方は1、隣接は1、やや遠いは2、北海道⇔九州と沖縄が絡むものは3、沖縄⇔北海道は4。
 * 行・列の順は TRACKING_REGIONS_（北海道 東北 関東 信越 北陸 東海 関西 中国 四国 九州 沖縄）。対称。
 */
const TRACKING_LEAD_MATRIX_ = [
  //北海 東北 関東 信越 北陸 東海 関西 中国 四国 九州 沖縄
  [1,   1,   2,   2,   2,   2,   2,   2,   2,   3,   4],   // 北海道
  [1,   1,   1,   1,   2,   2,   2,   2,   2,   2,   3],   // 東北
  [2,   1,   1,   1,   2,   1,   2,   2,   2,   2,   3],   // 関東
  [2,   1,   1,   1,   1,   1,   2,   2,   2,   2,   3],   // 信越
  [2,   2,   2,   1,   1,   1,   1,   2,   2,   2,   3],   // 北陸
  [2,   2,   1,   1,   1,   1,   1,   2,   2,   2,   3],   // 東海
  [2,   2,   2,   2,   1,   1,   1,   1,   1,   2,   3],   // 関西
  [2,   2,   2,   2,   2,   2,   1,   1,   1,   1,   3],   // 中国
  [2,   2,   2,   2,   2,   2,   1,   1,   1,   2,   3],   // 四国
  [3,   2,   2,   2,   2,   2,   2,   1,   2,   1,   3],   // 九州
  [4,   3,   3,   3,   3,   3,   3,   3,   3,   3,   1],   // 沖縄
];

/** 「東京」「東京都」「京都」「京都府」「北海道」などから地方名を返す。不明は ''。 */
function regionOfPrefecture_(pref) {
  let s = String(pref === null || pref === undefined ? '' : pref).replace(/[\s　]/g, '');
  if (!s) return '';
  if (Object.prototype.hasOwnProperty.call(PREF_REGION_, s)) return PREF_REGION_[s];
  const keys = Object.keys(PREF_REGION_);
  for (let i = 0; i < keys.length; i++) {
    const full = keys[i];
    if (full === '北海道') continue;
    if (full.slice(0, -1) === s) return PREF_REGION_[full];   // 末尾の 都・府・県 を除いた形（東京・京都・大阪…）
  }
  return '';
}

/** 発送元→届け先のリードタイム（日。1〜4の整数）。どちらかが不明なら TRACKING_DEFAULT_LEAD_DAYS_ */
function estimateLeadDays_(fromPref, toPref) {
  const a = TRACKING_REGIONS_.indexOf(regionOfPrefecture_(fromPref));
  const b = TRACKING_REGIONS_.indexOf(regionOfPrefecture_(toPref));
  if (a < 0 || b < 0) return TRACKING_DEFAULT_LEAD_DAYS_;
  return TRACKING_LEAD_MATRIX_[a][b];
}

/** 'yyyy-MM-dd' に日数を足した 'yyyy-MM-dd'（暦日の計算のみ） */
function addDaysYmd_(ymd, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd));
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(days)));
  const p = n => (n < 10 ? '0' : '') + n;
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

/** 到着推定日 'yyyy-MM-dd'。shipDate（Date/文字列）が不正なら ''。 */
function estimateDeliveryDate_(shipDate, fromPref, toPref) {
  const s = toJstDateString_(shipDate);
  if (!s || !isValidYmdStr_(s)) return '';
  return addDaysYmd_(s, estimateLeadDays_(fromPref, toPref));
}

// ===== follow_trigger（フォローメールの日数の起点） =====

/** settings.follow_trigger。'delivered' のときだけ 'delivered'、未設定・それ以外は 'ship'（現行＝発送日が起点） */
function getFollowTrigger_(tenantId) {
  const v = String(getTenantSettingValue_(tenantId, 'follow_trigger') || '').trim().toLowerCase();
  return v === 'delivered' ? 'delivered' : 'ship';
}

/**
 * フォローメールの「N日経過」の起点日を返す。row は { ship_date, delivered_at, est_delivery_date }。
 *  - trigger が 'delivered': delivered_at → est_delivery_date → ship_date＋既定日数 の順（'yyyy-MM-dd'）。ship_date も不正なら ship_date をそのまま返す。
 *  - それ以外（'ship'・未設定）: ship_date を値・型を変えずに返す（既存の日数計算を1ミリも変えない）。
 */
function followBaseDate_(row, trigger) {
  if (trigger !== 'delivered') return row.ship_date;
  const ok = v => { const s = toJstDateString_(v); return s && isValidYmdStr_(s) ? s : ''; };
  const d = ok(row.delivered_at);
  if (d) return d;
  const e = ok(row.est_delivery_date);
  if (e) return e;
  const s = ok(row.ship_date);
  return s ? addDaysYmd_(s, TRACKING_DEFAULT_LEAD_DAYS_) : row.ship_date;
}

// ===== 配送状況の更新（配送会社の取得手段がある場合だけ動く） =====

/**
 * follow_trigger が 'delivered' のテナントだけ動く。対象は ship_date あり・cancelled でない・tracking_number と carrier があり・delivered_at が空の注文。
 * provider.available が true のものだけ provider.fetch(trackingNumber) を呼ぶ（上限 TRACKING_MAX_QUERIES_PER_RUN_。超えた分は次回）。
 * 現状は3社とも available:false なので外部通信は発生しない。providers はテスト用に差し替えられる。
 * 戻り値: { queried, updated, deferred, unavailable }
 */
function updateTrackingStatuses_(tenantId, providers) {
  const out = { queried: 0, updated: 0, deferred: 0, unavailable: 0 };
  if (getFollowTrigger_(tenantId) !== 'delivered') return out;
  const provs = providers || TRACKING_PROVIDERS_;
  const ss = getTenantSpreadsheet(tenantId);
  const sheet = ss.getSheetByName('orders');
  if (!sheet) return out;
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return out;
  const header = data[0].map(h => String(h || ''));
  const ix = {}; ['order_number', 'ship_date', 'status', 'carrier', 'tracking_number', 'delivered_at'].forEach(c => { ix[c] = header.indexOf(c); });
  if (Object.keys(ix).some(c => ix[c] < 0)) return out;

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (!row[ix.order_number] || !row[ix.ship_date] || row[ix.status] === 'cancelled') continue;
    const tn = String(row[ix.tracking_number] || '').trim(), carrier = String(row[ix.carrier] || '').trim();
    if (!tn || !carrier || row[ix.delivered_at]) continue;
    const p = Object.prototype.hasOwnProperty.call(provs, carrier) ? provs[carrier] : null;
    if (!p || p.available !== true || typeof p.fetch !== 'function') { out.unavailable++; continue; }
    if (out.queried >= TRACKING_MAX_QUERIES_PER_RUN_) { out.deferred++; continue; }
    out.queried++;
    try {
      const r = p.fetch(tn);
      if (r && r.delivered === true && isValidYmdStr_(r.delivered_at)) {
        sheet.getRange(i + 1, ix.delivered_at + 1).setValue(r.delivered_at);
        out.updated++;
      }
    } catch (e) {
      Logger.log(`updateTrackingStatuses_ [${tenantId}] ${row[ix.order_number]}: skip ${e.message}`);
    }
  }
  return out;
}
