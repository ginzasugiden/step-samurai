// step-samurai メール設定（店舗向け）— バニラJS。
// API の URL・トークンはモジュールスコープの変数にのみ保持し、ブラウザには保存しない（app.js / analytics.js と同方針）。
// 画面に出す文字列はすべて textContent で入れる（HTML 文字列を組み立てない）。
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var state = { apiUrl: '', token: '', data: null };

  var ERR = {
    bad_follow_delay: '送るまでの日数は1〜30の整数で入力してください。',
    follow_text_required: 'フォローメールの件名と本文を入力してください。',
    follow_subject_too_long: 'フォローメールの件名は120字以内にしてください。',
    follow_body_too_long: 'フォローメールの本文は5000字以内にしてください。',
    bad_tier_count: '段階の数が正しくありません。', bad_boundary: '段階の区切りが正しくありません（★1〜5が重複・抜けなく、どれか1つの段階に入る必要があります）。',
    bad_coupon_url: 'クーポンURLは https:// で始まる *.rakuten.co.jp のURLだけ登録できます。',
    terms_required: 'クーポンの設定を保存するには、利用規約への同意が必要です（URL登録はv1.3以降、自動発行はv1.4以降）。',
    bad_coupon_mode: 'クーポンの方式が正しくありません。',
    bad_coupon_discount: '割引の種類・値が正しくありません（定額は1〜99999円、定率は1〜99%の整数）。',
    bad_coupon_valid_days: '有効日数は1〜90の整数で入力してください。',
    bad_coupon_min_amount: '最低購入金額は0〜999999の整数で入力してください（0で条件なし）。',
    coupon_api_not_enabled: 'クーポンの自動発行は、運営による有効化が必要です。',
    confirm_required: '確認が必要です。', busy: '他の処理が実行中です。少し待ってからもう一度お試しください。',
    internal_error: '保存に失敗しました。時間をおいてもう一度お試しください。', unauthorized: 'ログインの有効期限が切れました。もう一度ログインしてください。',
    tenant_not_sendable: '現在の店舗の状態ではテスト送信できません。', send_failed: 'テスト送信に失敗しました。', template_missing: 'フォローメールの文面が未登録です。',
    bad_step2_days: '2通目の日数は、1通目の日数より大きく60以下の整数にしてください。', bad_step3_days: '3通目の日数は、2通目の日数より大きく90以下の整数にしてください。',
    step3_requires_step2: '3通目を有効にするには、2通目も有効にしてください。', bad_steps: '2通目・3通目の入力が正しくありません。',
    bad_follow_trigger: '日数の数え方が正しくありません。', bad_prefecture: '発送元の都道府県が正しくありません。',
    bad_item_codes: '商品管理番号は半角英数字と - _ のみ、1つ64文字まで、200件までで入力してください（カンマ区切り）。',
    bad_min_amount: '金額は0〜9999999の整数で入力してください（空欄で制限なし）。', bad_repeat_days: '日数は0〜365の整数で入力してください（空欄で抑止なし）。',
    // LINE連携
    bad_basic_id: 'ベーシックIDは @ から始まる英数字（ハイフン・アンダースコア・ピリオド可）で入力してください。',
    bad_channel_access_token: 'チャネルアクセストークンの形式が正しくありません（50〜400文字の半角英数字・記号）。',
    bad_channel_secret: 'チャネルシークレットの形式が正しくありません（半角16進32文字）。',
    line_auth_failed: 'LINE に接続できませんでした。チャネルアクセストークン（長期）が正しいか、失効していないかをご確認ください。',
    basic_id_mismatch: '入力したベーシックIDと、トークンのLINE公式アカウントが一致しません。',
    not_configured: '先にLINE公式アカウント（トークン・シークレット）を登録してください。',
    bad_follow_mode: 'フォローの送り方が正しくありません。', follow_text_required: 'フォローLINEの文面を入力してください（1〜1000字）。',
    thanks_text_required: 'お礼LINEの文面を入力してください（1〜1000字）。', bad_text: '文面が正しくありません。',
  };
  function errText(r) {
    var e = r && r.error ? String(r.error) : 'internal_error';
    if (e === 'text_too_long') return ({ follow_text: 'フォローLINEの文面', thanks_text: 'お礼LINEの文面', greeting_text: 'あいさつ文' }[r.field] || '文面') + 'は1000字以内にしてください。';
    var ms =/^step(\d)_(text_required|subject_too_long|body_too_long)$/.exec(e);
    if (ms) return ms[1] + '通目の' + ({ text_required: '件名と本文を入力してください。', subject_too_long: '件名は120字以内にしてください。', body_too_long: '本文は5000字以内にしてください。' })[ms[2]];
    var m = /^tier(\d)_(text_required|subject_too_long|body_too_long)$/.exec(e);
    if (m) return '段階' + m[1] + 'の' + ({ text_required: '件名と本文を入力してください。', subject_too_long: '件名は120字以内にしてください。', body_too_long: '本文は5000字以内にしてください。' })[m[2]];
    if (/^(bad_coupon_(mode|discount|valid_days|min_amount)|coupon_api_not_enabled)$/.test(e) && r.tier) return '段階' + r.tier + ': ' + ERR[e];
    return ERR[e] || ('エラー: ' + e);
  }

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function setMsg(id, text, ok) { var m = $(id); m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); }

  async function callApi(action, payload) {
    var res = await fetch(state.apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ token: state.token, action: action, payload: payload || {} }) });
    if (!res.ok) throw new Error('HTTPエラー: ' + res.status);
    return res.json();
  }

  // ===== ログイン（analytics.js と同じ方式） =====
  function resolveApiUrl() {
    var typed = ($('api-url').value || '').trim(); if (typed) return typed;
    var conf = String(window.STEP_SAMURAI_API || ''); return conf.indexOf('https://') === 0 ? conf : '';
  }
  function showLoginError(msg) { $('login-error').textContent = msg; $('login-error').hidden = false; }
  async function loginCommon(getToken) {
    var lb = $('login-btn'); lb.disabled = true; $('login-error').hidden = true;
    try {
      var apiUrl = resolveApiUrl(); if (!apiUrl) { showLoginError('API のURLが設定されていません（詳細設定で入力してください）。'); return; }
      state.apiUrl = apiUrl;
      var token = await getToken(apiUrl); if (!token) return;
      state.token = token;
      var res = await callApi('get_store_settings', {});
      if (!res.ok) { showLoginError('ログインに失敗しました: ' + (res.error || '不明なエラー')); state.token = ''; return; }
      state.data = res;
      $('login-screen').hidden = true; $('app-screen').hidden = false;
      renderAll();
      window.ssStoreInit(callApi, { onTerms: function (agreed) { if (agreed) refresh(); } });
      loadSync(); loadLicense(); loadLine();
      if (location.hash === '#sync') selectTab('sync');
      if (location.hash === '#license') selectTab('license');
    } catch (e) {
      showLoginError('通信エラー: ' + e.message + '（APIのURLが正しいか確認してください）'); state.token = '';
    } finally { lb.disabled = false; }
  }
  $('login-btn').addEventListener('click', function () {
    loginCommon(async function (apiUrl) {
      var tenantId = $('tenant-id').value.trim().toLowerCase(), password = $('password').value;
      if (!tenantId || !password) { showLoginError('店舗IDとパスワードを入力してください。'); return null; }
      var res = await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'login', payload: { tenant_id: tenantId, password: password } }) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var r = await res.json();
      if (!r.ok) { showLoginError('店舗IDまたはパスワードが違います。'); return null; }
      $('password').value = ''; return r.token;
    });
  });
  $('token-login-btn').addEventListener('click', function () {
    loginCommon(async function () { var t = $('api-token').value.trim(); if (!t) { showLoginError('トークンを入力してください。'); return null; } return t; });
  });
  $('logout-btn').addEventListener('click', function () {
    state.apiUrl = ''; state.token = ''; state.data = null; line = null; $('line-token').value = ''; $('line-secret').value = ''; $('api-url').value = ''; $('api-token').value = ''; $('password').value = '';
    var b = document.getElementById('ss-sync-banner'); if (b) b.remove();
    var lb = document.getElementById('ss-license-banner'); if (lb) lb.remove();
    $('app-screen').hidden = true; $('login-screen').hidden = false;
  });

  function selectTab(name) {
    document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === name); });
    document.querySelectorAll('.tab-panel').forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + name); });
  }
  document.querySelectorAll('.tab-btn').forEach(function (b) { b.addEventListener('click', function () { selectTab(b.dataset.tab); }); });

  async function refresh() { var r = await callApi('get_store_settings', {}); if (r.ok) { state.data = r; renderAll(); } }

  // ===== 変数一覧 =====
  function renderVars() {
    document.querySelectorAll('.vars-list').forEach(function (box) {
      box.textContent = '';
      (state.data.variables || []).forEach(function (v) { box.appendChild(el('code', null, '{{' + v + '}}')); });
    });
  }

  // ===== フォローメール =====
  function renderFollow() {
    var f = state.data.follow || {};
    $('f-delay').value = f.delay_days || '';
    $('f-subject').value = f.subject || ''; $('f-body').value = f.body || '';
    document.querySelectorAll('input[name="f-trigger"]').forEach(function (r) { r.checked = r.value === (f.trigger === 'delivered' ? 'delivered' : 'ship'); });
    var sel = $('f-from-pref'); sel.textContent = '';
    var none = document.createElement('option'); none.value = ''; none.textContent = '（未設定：全国一律）'; sel.appendChild(none);
    (f.prefectures || []).forEach(function (p) { var o = document.createElement('option'); o.value = p; o.textContent = p; sel.appendChild(o); });
    sel.value = f.ship_from_prefecture || '';
  }
  function followPayload() {
    var d = Number($('f-delay').value);
    var chk = document.querySelector('input[name="f-trigger"]:checked');
    return { delay_days: d, subject: $('f-subject').value, body: $('f-body').value, steps: stepsPayload(),
      trigger: chk ? chk.value : 'ship', ship_from_prefecture: $('f-from-pref').value };
  }

  // ----- 2通目・3通目（折りたたみ。有効チェック・日数・件名・本文・プレビュー・テスト送信） -----
  function stepCard(n) { return document.querySelector('.step-card[data-step="' + n + '"]'); }
  function stepInputs(n) {
    var c = stepCard(n);
    return { enabled: c.querySelector('.s-enabled'), days: c.querySelector('.s-days'), subject: c.querySelector('.s-subject'), body: c.querySelector('.s-body') };
  }
  function stepsPayload() {
    var out = {};
    [2, 3].forEach(function (n) {
      var i = stepInputs(n), d = (state.data.follow.step_defaults || {})[n] || { subject: '', body: '' };
      var enabled = i.enabled.checked, subject = i.subject.value, body = i.body.value;
      // 無効のまま、初期文面から触っていないなら空で保存する（初期文面は画面の見本。保存しても有効にならない限り送られない）
      if (!enabled && subject === d.subject && body === d.body) { subject = ''; body = ''; }
      out[n] = { enabled: enabled, days: i.days.value.trim(), subject: subject, body: body };
    });
    return out;
  }
  function renderSteps() {
    var f = state.data.follow || {}, steps = f.steps || {}, defs = f.step_defaults || {};
    $('f-steps-since').textContent = f.steps_since || '未設定（2通目を有効にして保存すると、その日が入ります）';
    var host = $('f-steps'); host.textContent = '';
    [2, 3].forEach(function (n) {
      var s = steps[n] || {}, d = defs[n] || { subject: '', body: '' };
      var det = el('details', 'step-card'); det.setAttribute('data-step', String(n)); if (s.enabled) det.open = true;
      det.appendChild(el('summary', null, n + '通目' + (s.enabled ? '（有効）' : '（無効）')));
      var line = el('label', 'enabled-line'); var cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 's-enabled'; cb.checked = !!s.enabled;
      line.appendChild(cb); line.appendChild(document.createTextNode(' ' + n + '通目を送る')); det.appendChild(line);
      det.appendChild(el('label', null, n + '通目を送るまでの日数（出荷日から。' + (n === 2 ? '1通目の日数より大きく60以下' : '2通目の日数より大きく90以下') + '）'));
      var days = document.createElement('input'); days.type = 'number'; days.min = '1'; days.max = n === 2 ? '60' : '90'; days.step = '1'; days.className = 's-days'; days.value = s.days || ''; det.appendChild(days);
      det.appendChild(el('label', null, '件名（120字以内）'));
      var sub = document.createElement('input'); sub.type = 'text'; sub.maxLength = 120; sub.className = 's-subject'; sub.value = s.subject || d.subject; det.appendChild(sub);
      det.appendChild(el('label', null, '本文（5000字以内）'));
      var body = document.createElement('textarea'); body.rows = 8; body.maxLength = 5000; body.className = 's-body'; body.value = s.body || d.body; det.appendChild(body);
      var row = el('div', 'row'), pv = el('button', 'secondary', 'プレビュー'), ts = el('button', 'secondary', 'テスト送信（店舗の登録メール宛て）');
      pv.type = 'button'; ts.type = 'button'; row.appendChild(pv); row.appendChild(ts); det.appendChild(row);
      var out = el('pre', 'pv'); out.hidden = true; det.appendChild(out);
      var msg = el('p', 'msg'); msg.setAttribute('role', 'status'); det.appendChild(msg);
      var setM = function (text, ok) { msg.textContent = text; msg.className = 'msg ' + (ok ? 'ok' : 'err'); };
      cb.addEventListener('change', function () {
        if (cb.checked && !days.value) {   // 日数が空なら見本の値を入れる（1通目の日数から見た目安）
          var d1 = Number($('f-delay').value) || 0;
          days.value = String(Math.min(n === 2 ? 60 : 90, n === 2 ? d1 + 7 : (Number(stepInputs(2).days.value) || d1) + 7));
        }
      });
      var draft = function () { return { subject: sub.value, body: body.value }; };
      pv.addEventListener('click', function () {
        callApi('preview_store_mail', { type: 'follow' + n, draft: draft() }).then(function (r) {
          if (!r.ok) { setM(errText(r), false); return; }
          out.textContent = '件名: ' + r.subject + '\n\n' + r.body; out.hidden = false; setM('サンプルデータで組み立てたプレビューです（未保存の入力内容で表示）。', true);
        }).catch(function (e) { setM('通信に失敗しました: ' + e.message, false); });
      });
      ts.addEventListener('click', function () {
        callApi('send_store_test_mail', { type: 'follow' + n, draft: draft() }).then(function (r) {
          if (!r.ok) { setM(errText(r), false); return; }
          setM(r.dry_run ? 'テスト送信の確認のみ行いました（この店舗は送信停止中のため、実際には送っていません）。' : (r.to + ' にテストメールを送りました。'), true);
        }).catch(function (e) { setM('通信に失敗しました: ' + e.message, false); });
      });
      host.appendChild(det);
    });
  }

  // ----- 送信除外 -----
  function renderExclusion() {
    var x = state.data.exclusion || {};
    $('e-items').value = x.item_codes || ''; $('e-min').value = x.min_amount ? String(x.min_amount) : ''; $('e-repeat').value = x.repeat_suppress_days ? String(x.repeat_suppress_days) : '';
  }
  $('e-save').addEventListener('click', async function () {
    try {
      var r = await callApi('save_store_settings', { exclusion: { item_codes: $('e-items').value, min_amount: $('e-min').value.trim(), repeat_suppress_days: $('e-repeat').value.trim() } });
      if (!r.ok) { setMsg('e-msg', errText(r), false); return; }
      setMsg('e-msg', '保存しました。', true); refresh();
    } catch (e) { netErr('e-msg')(e); }
  });
  async function previewMail(type, tierNo, draft, boxId, msgId) {
    var r = await callApi('preview_store_mail', { type: type, tier_no: tierNo, draft: draft });
    var box = $(boxId) || boxId;
    if (!r.ok) { setMsg(msgId, errText(r), false); return; }
    box.textContent = '件名: ' + r.subject + '\n\n' + r.body; box.hidden = false; setMsg(msgId, 'サンプルデータで組み立てたプレビューです（未保存の入力内容で表示）。', true);
  }
  async function testMail(type, tierNo, draft, msgId) {
    var r = await callApi('send_store_test_mail', { type: type, tier_no: tierNo, draft: draft });
    if (!r.ok) { setMsg(msgId, errText(r), false); return; }
    setMsg(msgId, r.dry_run ? 'テスト送信の確認のみ行いました（この店舗は送信停止中のため、実際には送っていません）。' : (r.to + ' にテストメールを送りました。'), true);
  }
  $('f-preview').addEventListener('click', function () { var p = followPayload(); previewMail('follow', null, { subject: p.subject, body: p.body }, 'f-pv', 'f-msg').catch(netErr('f-msg')); });
  $('f-test').addEventListener('click', function () { var p = followPayload(); testMail('follow', null, { subject: p.subject, body: p.body }, 'f-msg').catch(netErr('f-msg')); });
  async function saveFollow() {
    try {
      var r = await callApi('save_store_settings', { follow: followPayload() });
      if (!r.ok) { setMsg('f-msg', errText(r), false); return; }
      setMsg('f-msg', '保存しました。' + (r.warnings && r.warnings.length ? ' 注意: ' + r.warnings.join('、') : ''), true); refresh();
    } catch (e) { netErr('f-msg')(e); }
  }
  $('f-save').addEventListener('click', saveFollow);
  $('f-save2').addEventListener('click', saveFollow);
  function netErr(id) { return function (e) { setMsg(id, '通信に失敗しました: ' + e.message, false); }; }

  // ===== レビューお礼 =====
  var review = { count: 2, b1: 3, b2: null, tiers: {} };   // 画面上の編集中の値

  function rangesOf(count, b1, b2) {
    if (count === 1) return [{ tier: 1, from: 5, to: 1 }];
    if (count === 2) return [{ tier: 1, from: 5, to: b1 }, { tier: 2, from: b1 - 1, to: 1 }];
    return [{ tier: 1, from: 5, to: b1 }, { tier: 2, from: b1 - 1, to: b2 }, { tier: 3, from: b2 - 1, to: 1 }];
  }
  function fillSelect(sel, from, to, cur, labelFn) {
    sel.textContent = '';
    for (var v = from; v <= to; v++) { var o = el('option', null, labelFn(v)); o.value = String(v); sel.appendChild(o); }
    if (cur >= from && cur <= to) sel.value = String(cur); else if (to >= from) sel.value = String(to >= 3 && from <= 3 ? 3 : from);
  }
  function syncBoundaryControls() {
    review.count = Number($('r-count').value);
    $('r-b1').parentNode.style.display = review.count >= 2 ? '' : 'none';
    $('r-b2-wrap').style.display = review.count === 3 ? '' : 'none';
    if (review.count === 2) fillSelect($('r-b1'), 2, 5, review.b1 || 3, function (v) { return '★5〜★' + v + (v === 5 ? '（★5だけ）' : ''); });
    if (review.count === 3) {
      fillSelect($('r-b1'), 3, 5, Math.max(3, review.b1 || 4), function (v) { return '★5〜★' + v; });
      var b1 = Number($('r-b1').value);
      fillSelect($('r-b2'), 2, b1 - 1, review.b2 || (b1 - 1), function (v) { return '★' + (b1 - 1) + '〜★' + v; });
    }
    review.b1 = review.count >= 2 ? Number($('r-b1').value) : null;
    review.b2 = review.count === 3 ? Number($('r-b2').value) : null;
  }
  function collectTierInputs() {
    [1, 2, 3].forEach(function (n) {
      var card = document.querySelector('.tier-card[data-tier="' + n + '"]'); if (!card) return;
      var mode = card.querySelector('.t-cmode:checked');
      review.tiers[n] = { enabled: card.querySelector('.t-enabled').checked, subject: card.querySelector('.t-subject').value, body: card.querySelector('.t-body').value, coupon_url: card.querySelector('.t-coupon').value,
        coupon: { mode: mode ? mode.value : 'url', discount_type: card.querySelector('.t-ctype').value, discount_value: card.querySelector('.t-cvalue').value.trim(),
          valid_days: card.querySelector('.t-cdays').value.trim(), min_amount: card.querySelector('.t-cmin').value.trim(), once: card.querySelector('.t-conce').checked } };
    });
  }
  function couponDefaults(c) {
    c = c || {};
    return { mode: c.mode === 'api' ? 'api' : 'url', discount_type: c.discount_type ? String(c.discount_type) : '1', discount_value: c.discount_value ? String(c.discount_value) : '',
      valid_days: c.valid_days ? String(c.valid_days) : '30', min_amount: c.min_amount ? String(c.min_amount) : '0', once: c.once === false ? false : true };
  }
  function apiEnabled() { return !!(state.data && state.data.coupon_api && state.data.coupon_api.enabled); }
  function renderDiagram() {
    var box = $('r-diagram'); box.textContent = '';
    var rs = rangesOf(review.count, review.b1, review.b2);
    for (var star = 5; star >= 1; star--) {
      var r = rs.filter(function (x) { return star <= x.from && star >= x.to; })[0];
      var t = review.tiers[r.tier] || {};
      var row = el('div', 'dg-row t' + r.tier);
      row.appendChild(el('span', 'dg-star', '★'.repeat(star) + '☆'.repeat(5 - star)));
      row.appendChild(el('span', t.enabled ? '' : 'dg-send-off', '段階' + r.tier + (t.enabled ? '' : '（送らない）')));
      var isApi = !!(t.coupon && t.coupon.mode === 'api');
      var has = isApi || !!(t.coupon_url && t.coupon_url.trim());
      row.appendChild(el('span', 'dg-coupon ' + (has ? 'has' : 'none'), t.enabled ? (isApi ? 'クーポンあり（自動発行）' : (has ? 'クーポンあり' : 'クーポンなし')) : '—'));
      box.appendChild(row);
    }
  }
  function renderTiers() {
    var host = $('r-tiers'); host.textContent = '';
    var rs = rangesOf(review.count, review.b1, review.b2);
    var couponOk = state.data.terms && state.data.terms.coupon_ok;
    [1, 2, 3].forEach(function (n) {
      var used = n <= review.count; var t = review.tiers[n] || { enabled: false, subject: '', body: '', coupon_url: '', coupon: couponDefaults(null) };
      var card = el('div', 'tier-card' + (used ? '' : ' unused')); card.setAttribute('data-tier', String(n));
      var rg = rs.filter(function (x) { return x.tier === n; })[0];
      card.appendChild(el('h3', null, '段階' + n + (rg ? '（★' + rg.from + (rg.from === rg.to ? '' : '〜★' + rg.to) + '）' : '（使用していません。入力内容は保持されます）')));
      var line = el('label', 'enabled-line'); var cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 't-enabled'; cb.checked = !!t.enabled; cb.disabled = !used;
      line.appendChild(cb); line.appendChild(document.createTextNode(' この段階のお礼メールを送る')); card.appendChild(line);
      var l1 = el('label', null, '件名（120字以内）'); card.appendChild(l1);
      var sub = document.createElement('input'); sub.type = 'text'; sub.maxLength = 120; sub.className = 't-subject'; sub.value = t.subject; sub.disabled = !used; card.appendChild(sub);
      card.appendChild(el('label', null, '本文（5000字以内）'));
      var body = document.createElement('textarea'); body.rows = 9; body.maxLength = 5000; body.className = 't-body'; body.value = t.body; body.disabled = !used; card.appendChild(body);
      card.appendChild(el('div', 'coupon-note', '★の数によってクーポンの有無や内容を変えると、楽天市場のレビューガイドラインに抵触するおそれがあります。設定内容は店舗様の責任で管理してください。'));
      // ---- クーポン: URLを登録する（現行）／自動で発行する ----
      var cp = couponDefaults(t.coupon), canApi = apiEnabled();
      card.appendChild(el('label', null, 'クーポン'));
      var modeBox = el('div', 'coupon-mode');
      var mkRadio = function (value, text, disabled) {
        var lb = el('label', 'enabled-line'); var r = document.createElement('input'); r.type = 'radio'; r.name = 'cmode' + n; r.value = value; r.className = 't-cmode';
        r.checked = cp.mode === value; r.disabled = !used || !!disabled; lb.appendChild(r); lb.appendChild(document.createTextNode(' ' + text)); modeBox.appendChild(lb); return r;
      };
      var rUrl = mkRadio('url', 'クーポンURLを登録する（現行）', false);
      var rApi = mkRadio('api', '自動で発行する', !canApi && cp.mode !== 'api');
      card.appendChild(modeBox);
      if (!canApi) card.appendChild(el('div', 'hint', '自動発行は準備中です（運営による有効化が必要です）'));
      var urlBox = el('div', 'coupon-url-box');
      urlBox.appendChild(el('label', null, 'クーポンURL（任意。https://…rakuten.co.jp のURLのみ。空欄ならクーポンの行は送りません）'));
      var cu = document.createElement('input'); cu.type = 'url'; cu.maxLength = 500; cu.className = 't-coupon'; cu.value = t.coupon_url; cu.disabled = !used || !couponOk; cu.placeholder = 'https://coupon.rakuten.co.jp/...'; urlBox.appendChild(cu);
      card.appendChild(urlBox);
      var apiBox = el('div', 'coupon-api-box');
      var mkField = function (labelText, input) { apiBox.appendChild(el('label', null, labelText)); apiBox.appendChild(input); return input; };
      var selType = document.createElement('select'); selType.className = 't-ctype';
      [['1', '定額（円引き）'], ['2', '定率（%引き）']].forEach(function (p) { var o = el('option', null, p[1]); o.value = p[0]; selType.appendChild(o); });
      selType.value = cp.discount_type; selType.disabled = !used; mkField('割引の種類', selType);
      var numField = function (cls, value, min, max) { var i = document.createElement('input'); i.type = 'number'; i.min = String(min); i.max = String(max); i.step = '1'; i.inputMode = 'numeric'; i.className = cls; i.value = value; i.disabled = !used; return i; };
      mkField('割引の値（定額: 1〜99999円 / 定率: 1〜99%）', numField('t-cvalue', cp.discount_value, 1, 99999));
      mkField('有効日数（1〜90日。発行時刻の約65分後から数えます）', numField('t-cdays', cp.valid_days, 1, 90));
      mkField('利用条件: 最低購入金額（円。0＝条件なし）', numField('t-cmin', cp.min_amount, 0, 999999));
      var onceLine = el('label', 'enabled-line'); var onceCb = document.createElement('input'); onceCb.type = 'checkbox'; onceCb.className = 't-conce'; onceCb.checked = !!cp.once; onceCb.disabled = !used;
      onceLine.appendChild(onceCb); onceLine.appendChild(document.createTextNode(' 1人1回まで利用できる')); apiBox.appendChild(onceLine);
      apiBox.appendChild(el('div', 'hint', '発行したクーポンは、メール送信の約1時間後から使えます（楽天の仕様で開始時刻を1時間以上先にする必要があるため）。'));
      apiBox.appendChild(el('div', 'hint', '1通のお礼メールにつき1枚（先着1名分）のクーポンを発行します。'));
      apiBox.appendChild(el('div', 'hint', '発行に失敗した場合、その注文のお礼メールは送られず、運営に通知されます。'));
      apiBox.appendChild(el('div', 'hint', '本文では {{coupon_url}}（発行されたクーポンのURL）と {{coupon_valid_until}}（有効期限）が使えます。'));
      card.appendChild(apiBox);
      var syncMode = function () { var api = rApi.checked; urlBox.hidden = api; apiBox.hidden = !api; };
      syncMode();
      [rUrl, rApi].forEach(function (r) { r.addEventListener('change', function () { syncMode(); collectTierInputs(); renderDiagram(); }); });
      if (used) {
        var row = el('div', 'row');
        var pv = el('button', 'secondary', 'プレビュー'), ts = el('button', 'secondary', 'テスト送信（店舗の登録メール宛て）');
        row.appendChild(pv); row.appendChild(ts); card.appendChild(row);
        var out = el('pre', 'pv'); out.hidden = true; card.appendChild(out);
        var msg = el('p', 'msg'); msg.setAttribute('role', 'status'); card.appendChild(msg);
        var setM = function (m) { return function (text, ok) { m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); }; }(msg);
        var draft = function () { collectTierInputs(); var x = review.tiers[n]; return { subject: x.subject, body: x.body, coupon_url: x.coupon_url, coupon: { mode: x.coupon.mode } }; };
        pv.addEventListener('click', function () {
          callApi('preview_store_mail', { type: 'review', tier_no: n, draft: draft() }).then(function (r) {
            if (!r.ok) { setM(errText(r), false); return; }
            out.textContent = '件名: ' + r.subject + '\n\n' + r.body; out.hidden = false; setM('サンプルデータ（★' + (rg ? rg.from : 5) + '）で組み立てたプレビューです。', true);
          }).catch(function (e) { setM('通信に失敗しました: ' + e.message, false); });
        });
        ts.addEventListener('click', function () {
          callApi('send_store_test_mail', { type: 'review', tier_no: n, draft: draft() }).then(function (r) {
            if (!r.ok) { setM(errText(r), false); return; }
            setM(r.dry_run ? 'テスト送信の確認のみ行いました（この店舗は送信停止中のため、実際には送っていません）。' : (r.to + ' にテストメールを送りました。'), true);
          }).catch(function (e) { setM('通信に失敗しました: ' + e.message, false); });
        });
      }
      card.querySelectorAll('input, textarea').forEach(function (i) { i.addEventListener('input', function () { collectTierInputs(); renderDiagram(); }); });
      host.appendChild(card);
    });
  }
  function renderReview() {
    var rv = state.data.review || {};
    review.count = rv.tier_count || 2; review.b1 = rv.b1 || 3; review.b2 = rv.b2 || null;
    review.tiers = {}; [1, 2, 3].forEach(function (n) { var t = (rv.tiers || {})[n] || {}; review.tiers[n] = { enabled: !!t.enabled, subject: t.subject || '', body: t.body || '', coupon_url: t.coupon_url || '', coupon: couponDefaults(t.coupon) }; });
    $('r-count').value = String(review.count); syncBoundaryControls();
    $('unconfigured-note').hidden = !!rv.configured;
    $('terms-note').hidden = !!(state.data.terms && state.data.terms.coupon_ok);
    // クーポン自動発行（方式=自動発行の段階がある・または自動発行が使える店舗）は規約 v1.4 が必要
    var anyApi = [1, 2, 3].some(function (n) { return review.tiers[n] && review.tiers[n].coupon && review.tiers[n].coupon.mode === 'api'; });
    $('terms-api-note').hidden = !((apiEnabled() || anyApi) && state.data.terms && !state.data.terms.coupon_api_ok);
    renderTiers(); renderDiagram();
  }
  $('r-count').addEventListener('change', function () { collectTierInputs(); syncBoundaryControls(); renderTiers(); renderDiagram(); });
  $('r-b1').addEventListener('change', function () { collectTierInputs(); review.b1 = Number($('r-b1').value); review.b2 = null; syncBoundaryControls(); renderTiers(); renderDiagram(); });
  $('r-b2').addEventListener('change', function () { collectTierInputs(); review.b2 = Number($('r-b2').value); renderTiers(); renderDiagram(); });
  // 規約（v1.4）に同意する（既存の同意モーダルを再利用）。同意すると現行の版（v1.4）で記録される
  function openTerms() { window.ssShowTermsModal(callApi, function (agreed) { if (agreed) { refresh(); loadLine(); } }); }
  $('terms-open').addEventListener('click', openTerms);
  $('terms-api-open').addEventListener('click', openTerms);
  $('line-terms-open').addEventListener('click', openTerms);

  async function saveReview(confirmed) {
    collectTierInputs(); syncBoundaryControls();
    var tiers = {};
    for (var n = 1; n <= review.count; n++) {
      var tt = review.tiers[n];
      // 自動発行が使えない店舗が URL 登録のまま保存するときは coupon を送らない（既存値を変えない）
      var c = tt.coupon;
      tiers[n] = { enabled: tt.enabled, subject: tt.subject, body: tt.body, coupon_url: tt.coupon_url };
      if (apiEnabled() || c.mode === 'api') tiers[n].coupon = c.mode === 'api' ? c : { mode: 'url' };
    }
    var payload = { review: { tier_count: review.count, b1: review.b1, b2: review.b2, tiers: tiers } };
    if (confirmed) payload.confirm_diff_coupon = true;
    var r = await callApi('save_store_settings', payload);
    if (!r.ok && r.error === 'confirm_required') {
      if (window.confirm('段階（★の数）ごとにクーポンの有無や内容が異なる設定になっています。\n\n楽天市場のレビューガイドラインに抵触するおそれがあります。設定内容は店舗様の責任で管理していただくことに同意して、保存しますか？\n\n（同意した日時と同意した店舗が記録されます）')) return saveReview(true);
      setMsg('r-msg', '保存をキャンセルしました。', false); return;
    }
    if (!r.ok) { setMsg('r-msg', errText(r), false); return; }
    setMsg('r-msg', '保存しました。' + (r.warnings && r.warnings.length ? ' 注意（未定義の変数）: ' + r.warnings.join('、') : ''), true);
    refresh();
  }
  $('r-save').addEventListener('click', function () { saveReview(false).catch(netErr('r-msg')); });

  // ===== LINE =====
  // トークン・シークレットは API から返らない（登録済みかどうかだけ）。入力欄は保存後に空にする。DOM は textContent / value だけで更新する。
  var line = null;
  function fillVars(id, names) { var box = $(id); box.textContent = ''; (names || []).forEach(function (v) { box.appendChild(el('code', null, '{{' + v + '}}')); box.appendChild(document.createTextNode(' ')); }); }
  function renderLine() {
    var d = line; if (!d) return;
    $('line-month').textContent = d.enabled
      ? ('今月のLINE送信数: ' + d.month_sent + '通 ／ 連携済みのお客様: ' + d.linked_users + '人')
      : 'LINE連携は有効になっていません（今月の送信数: 0通）。';
    $('line-cred-state').textContent = d.configured ? ('登録済み（ベーシックID: ' + d.basic_id + '）。トークン・シークレットは表示されません。変更する場合は、もう一度すべて入力して登録してください。') : '未登録です。';
    $('line-basic-id').value = d.basic_id || '';
    $('line-token').value = ''; $('line-secret').value = '';
    $('line-webhook-url').value = d.webhook_url || '';
    $('line-webhook-note').hidden = !!d.webhook_url; $('line-webhook-copy').disabled = !d.webhook_url;
    $('line-enabled').checked = !!d.enabled;
    document.querySelectorAll('input[name="line-follow-mode"]').forEach(function (r) { r.checked = r.value === (d.follow_mode || ''); });
    var df = d.defaults || {};
    $('line-follow-text').value = d.follow_text || df.follow_text || '';
    $('line-thanks-enabled').checked = !!d.thanks_enabled;
    $('line-thanks-text').value = d.thanks_text || df.thanks_text || '';
    $('line-greeting-text').value = d.greeting_text || '';
    $('line-coupon-url').value = d.friend_coupon_url || '';
    fillVars('line-follow-vars', d.variables); fillVars('line-thanks-vars', d.thanks_variables);
    $('line-terms-note').hidden = !!d.terms_ok;
  }
  async function loadLine() {
    try { var r = await callApi('get_line_settings', {}); if (r && r.ok) { line = r; renderLine(); } } catch (e) { /* LINE の状態が出せなくても他は使える */ }
  }
  $('line-cred-save').addEventListener('click', async function () {
    var btn = $('line-cred-save'); btn.disabled = true;
    try {
      var r = await callApi('save_line_credentials', { basic_id: $('line-basic-id').value.trim(), channel_access_token: $('line-token').value.trim(), channel_secret: $('line-secret').value.trim() });
      $('line-token').value = ''; $('line-secret').value = '';   // 成功・失敗にかかわらず入力欄は空にする
      if (!r.ok) { setMsg('line-cred-msg', errText(r), false); return; }
      setMsg('line-cred-msg', '登録しました。接続できました（アカウント名: ' + (r.display_name || '不明') + '）。', true);
      loadLine();
    } catch (e) { netErr('line-cred-msg')(e); } finally { btn.disabled = false; }
  });
  $('line-test').addEventListener('click', async function () {
    var btn = $('line-test'); btn.disabled = true;
    try {
      var r = await callApi('test_line_connection', {});
      if (!r.ok) { setMsg('line-cred-msg', errText(r), false); return; }
      setMsg('line-cred-msg', '接続できました（アカウント名: ' + (r.display_name || '不明') + '、ベーシックID: ' + (r.basic_id || '') + '）。メッセージは送っていません。', true);
    } catch (e) { netErr('line-cred-msg')(e); } finally { btn.disabled = false; }
  });
  $('line-webhook-copy').addEventListener('click', function () {
    var inp = $('line-webhook-url'); inp.select();
    try { if (navigator.clipboard) navigator.clipboard.writeText(inp.value); else document.execCommand('copy'); setMsg('line-cred-msg', 'Webhook URL をコピーしました。', true); } catch (e) { setMsg('line-cred-msg', 'コピーできませんでした。手動で選択してコピーしてください。', false); }
  });
  $('line-save').addEventListener('click', async function () {
    try {
      var mode = document.querySelector('input[name="line-follow-mode"]:checked');
      var r = await callApi('save_line_settings', { enabled: $('line-enabled').checked, follow_mode: mode ? mode.value : '', follow_text: $('line-follow-text').value,
        thanks_enabled: $('line-thanks-enabled').checked, thanks_text: $('line-thanks-text').value, greeting_text: $('line-greeting-text').value, friend_coupon_url: $('line-coupon-url').value.trim() });
      if (!r.ok) {
        setMsg('line-msg', r.error === 'terms_required' ? 'LINE連携を有効にするには、利用規約（v1.4）への同意が必要です。' : errText(r), false);
        return;
      }
      setMsg('line-msg', '保存しました。', true); loadLine();
    } catch (e) { netErr('line-msg')(e); }
  });

  // ===== 取り込み状況 =====
  var CAUSE = { not_logged_in: 'RMS にログインしていません', failed: '取り込みに失敗しています', stale: '長時間、取り込みが行われていません', never: '拡張機能からまだ一度も連絡がありません' };
  async function loadSync() {
    try {
      var s = await callApi('get_sync_status', {});
      var card = $('sync-card'); card.textContent = '';
      if (!s.ok) { card.appendChild(el('p', null, '状態を取得できませんでした。')); return; }
      if (!s.has_ext) { card.className = 'sync-card'; card.appendChild(el('p', null, 'この店舗では、拡張機能によるレビュー自動取り込みは使われていません。')); return; }
      var bad = s.state === 'action';
      card.className = 'sync-card ' + (bad ? 'bad' : 'ok');
      card.appendChild(el('div', 'big', bad ? '要対応：' + (CAUSE[s.cause] || '取り込みが止まっています') : '正常に取り込めています'));
      card.appendChild(el('div', null, '最後に取り込めた日時: ' + (s.last_review_sync_at || 'まだありません') + '（日本時間）'));
      card.appendChild(el('div', null, '拡張機能のバージョン: ' + (s.version || '不明')));
      if (s.age_hours !== null && s.age_hours !== undefined) card.appendChild(el('div', null, '経過時間: 約' + Math.floor(s.age_hours) + '時間'));
      if (s.over_48h) card.appendChild(el('div', 'msg err', '警告：48時間を超えて取り込めていません。下の手順をお試しください。'));
    } catch (e) { /* 状態が出せなくても他は使える */ }
  }

  // ===== 楽天APIキーの期限 =====
  var LSTATE = { auth_error: '要対応：楽天APIの認証に失敗しています', expired: '要対応：有効期限が切れています', warn: '要対応：有効期限が近づいています', ok: '期限に余裕があります', unknown: '有効期限が未登録です' };
  ERR.invalid_date = '日付は実在する年月日で入力してください。'; ERR.save_failed = '保存に失敗しました。時間をおいてもう一度お試しください。';
  async function loadLicense() {
    try {
      var s = await callApi('get_license_status', {});
      var card = $('license-card'); card.textContent = '';
      if (!s.ok) { card.appendChild(el('p', null, '状態を取得できませんでした。')); return; }
      card.className = 'sync-card ' + (s.banner ? 'bad' : (s.state === 'ok' ? 'ok' : ''));
      card.appendChild(el('div', 'big', LSTATE[s.state] || '状態を確認できません'));
      card.appendChild(el('div', null, '有効期限: ' + (s.expires_at || '未登録')));
      if (s.days_left !== null && s.days_left !== undefined) card.appendChild(el('div', null, s.days_left >= 0 ? '残り: ' + s.days_left + '日' : '期限から ' + (-s.days_left) + '日が過ぎています'));
      if (s.auth_error_since) card.appendChild(el('div', 'msg err', '楽天APIの認証エラーが続いています（' + s.auth_error_since + ' から）。新しい licenseKey を「認証情報」で登録してください。'));
      $('l-date').value = s.expires_at || '';
    } catch (e) { /* 状態が出せなくても他は使える */ }
  }
  $('l-save').addEventListener('click', async function () {
    try {
      var r = await callApi('set_license_expiry', { license_expires_at: $('l-date').value });
      if (!r.ok) { setMsg('l-msg', errText(r), false); return; }
      setMsg('l-msg', r.license_expires_at ? '保存しました。' : '期限の登録を削除しました。', true);
      loadLicense();
      if (window.ssStoreInit) window.ssStoreInit(callApi, { skipTerms: true });   // 上部の帯も更新する
    } catch (e) { netErr('l-msg')(e); }
  });

  function renderAll() { renderVars(); renderFollow(); renderSteps(); renderExclusion(); renderReview(); }
  if (location.hash === '#sync') { /* ログイン後に切り替える */ }
})();
