// step-samurai 同梱チラシ — バニラJS。API の URL・トークンはモジュールスコープにだけ持つ（ブラウザには保存しない）。
// 画面に出す文字列はすべて textContent。QR は自前の webui/lib/qr.js が作る SVG を DOMParser で要素にして挿入する（リンク先は固定 URL）。
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var state = { apiUrl: '', token: '' };

  // QR のリンク先は固定（楽天の購入履歴トップ。gas/src/mailer.gs の ORDER_HISTORY_TOP_URL_ と同じ）
  var QR_URL = 'https://order.my.rakuten.co.jp/';
  // 初期のお願い文（レビュー投稿を特典の条件にしているように読めない表現。クーポン・プレゼント・特典・割引の語は入れない）
  var DEFAULT_MESSAGE = 'このたびはお買い上げいただき、ありがとうございます。商品はいかがでしたでしょうか。よろしければ、楽天市場のレビューでご感想をお聞かせください。いただいたお声は、商品づくりと店づくりの参考にさせていただきます。お気づきの点がございましたら、レビューの前にどうぞ当店までご連絡ください。';

  function resolveApiUrl() {
    var typed = ($('api-url').value || '').trim(); if (typed) return typed;
    var conf = String(window.STEP_SAMURAI_API || ''); return conf.indexOf('https://') === 0 ? conf : '';
  }
  function showLoginError(msg) { $('login-error').textContent = msg; $('login-error').hidden = false; }

  function renderQr() {
    var host = $('fl-qr'); host.textContent = '';
    var svgText = ssQr.toSvg(QR_URL, { cell: 4, margin: 4 });
    var doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    var svg = document.importNode(doc.documentElement, true);
    svg.removeAttribute('width'); svg.removeAttribute('height');   // 大きさは CSS（用紙サイズごと）で決める
    host.appendChild(svg);
  }

  function renderSheet() {
    $('fl-shop').textContent = $('fl-shop-input').value;
    $('fl-msg').textContent = $('fl-msg-input').value;
  }

  function applySize() {
    var size = $('fl-size').value === 'A5' ? 'A5' : 'A4';
    $('page-size').textContent = '@page { size: ' + size + '; margin: 0; }';
    var sheet = $('fl-sheet'); sheet.classList.remove('a4', 'a5'); sheet.classList.add(size === 'A5' ? 'a5' : 'a4');
  }

  async function login() {
    var lb = $('login-btn'); lb.disabled = true; $('login-error').hidden = true;
    try {
      var apiUrl = resolveApiUrl(); if (!apiUrl) { showLoginError('API のURLが設定されていません（詳細設定で入力してください）。'); return; }
      var tenantId = $('tenant-id').value.trim().toLowerCase(), password = $('password').value;
      if (!tenantId || !password) { showLoginError('店舗IDとパスワードを入力してください。'); return; }
      var res = await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'login', payload: { tenant_id: tenantId, password: password } }) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var r = await res.json();
      if (!r.ok) { showLoginError('店舗IDまたはパスワードが違います。'); return; }
      state.apiUrl = apiUrl; state.token = r.token;
      $('password').value = '';
      $('fl-shop-input').value = r.shop_name ? String(r.shop_name) : '';
      $('fl-msg-input').value = DEFAULT_MESSAGE;
      $('fl-qr-url').value = QR_URL;
      applySize(); renderSheet(); renderQr();
      $('login-screen').hidden = true; $('app-screen').hidden = false;
    } catch (e) {
      showLoginError('通信エラー: ' + e.message + '（APIのURLが正しいか確認してください）');
    } finally { lb.disabled = false; }
  }

  $('login-btn').addEventListener('click', login);
  $('logout-btn').addEventListener('click', function () {
    state.apiUrl = ''; state.token = '';
    $('api-url').value = ''; $('password').value = '';
    $('fl-shop-input').value = ''; $('fl-msg-input').value = '';
    $('fl-shop').textContent = ''; $('fl-msg').textContent = ''; $('fl-qr').textContent = '';
    $('app-screen').hidden = true; $('login-screen').hidden = false;
  });
  $('fl-shop-input').addEventListener('input', renderSheet);
  $('fl-msg-input').addEventListener('input', renderSheet);
  $('fl-size').addEventListener('change', applySize);
  $('fl-print').addEventListener('click', function () { window.print(); });
})();
