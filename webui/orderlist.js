// 受注・レビュー一覧の CSV 生成（純粋関数。ブラウザの app.js と Node のテストの両方から使う）。
// rows は GAS の list_orders_reviews の rows（order_number, order_date, ship_date, follow_sent_at, has_review, rating, thanks_sent_at, tier_no ...）。
// 個人情報（購入者名・メールアドレス・住所）は API が返さないので、ここにも出てこない。

/** CSV の1セル: 必ず "..." で囲み、" は "" にする。先頭が = + - @ タブ CR の値は先頭に ' を付けて数式として評価されないようにする */
function ssCsvCell(v) {
  var s = (v === null || v === undefined) ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

var SS_ORDERLIST_COLUMNS = [
  ['注文番号', function (r) { return r.order_number; }],
  ['注文日', function (r) { return r.order_date; }],
  ['発送日', function (r) { return r.ship_date; }],
  ['フォロー送信日時', function (r) { return r.follow_sent_at; }],
  ['レビュー', function (r) { return r.has_review ? 'あり' : 'なし'; }],
  ['★', function (r) { return r.has_review ? r.rating : ''; }],
  ['お礼送信日時', function (r) { return r.thanks_sent_at; }],
  ['クーポン段階', function (r) { return r.tier_no; }],
  ['LINE連携', function (r) { return r.line_linked ? 'あり' : 'なし'; }]
];

/** UTF-8 BOM 付き・改行 CRLF の CSV 文字列を返す */
function ssBuildCsv(rows) {
  var lines = [SS_ORDERLIST_COLUMNS.map(function (c) { return ssCsvCell(c[0]); }).join(',')];
  (rows || []).forEach(function (r) {
    lines.push(SS_ORDERLIST_COLUMNS.map(function (c) { return ssCsvCell(c[1](r)); }).join(','));
  });
  return '﻿' + lines.join('\r\n');
}

if (typeof module !== 'undefined') module.exports = { ssBuildCsv: ssBuildCsv, ssCsvCell: ssCsvCell };
