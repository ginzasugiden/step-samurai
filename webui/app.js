// ===== 全画面オーバーレイ（処理中表示）=====
function showOverlay(msg) {
  let el = document.getElementById('ss-overlay');
  if (!el) {
    el = document.createElement('div'); el.id = 'ss-overlay';
    const sp = document.createElement('div'); sp.className = 'big-spinner';
    const tx = document.createElement('div'); tx.className = 'overlay-text';
    el.append(sp, tx); document.body.appendChild(el);
  }
  el.querySelector('.overlay-text').textContent = msg || '処理中...';
  el.hidden = false;
}
function hideOverlay() { const el = document.getElementById('ss-overlay'); if (el) el.hidden = true; }
// ブラウザのパスワード自動入力を無効化（同一ドメインに保存された別画面の値が入る事故を防ぐ）
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('input[type="password"]').forEach(i => { i.setAttribute('autocomplete', 'new-password'); i.setAttribute('data-lpignore', 'true'); i.value = ''; });
});

// step-samurai 管理画面 — バニラJS（ビルド工程なし）
// APIのURL・トークンはこのモジュールスコープの変数にのみ保持する。
// localStorage/sessionStorage/cookie等への保存は行わない（ページを閉じると消える）。

const state = {
  apiUrl: '',
  token: '',
  settings: [],
  templates: [],
};

// ===== API呼び出し =====
// GAS WebAppはCORSプリフライト(OPTIONS)に応答できないため、
// Content-Type: text/plain で送りプリフライトを発生させない。
async function callApi(action, payload) {
  const res = await fetch(state.apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token: state.token, action, payload: payload || {} }),
  });
  if (!res.ok) {
    throw new Error(`HTTPエラー: ${res.status}`);
  }
  return res.json();
}

// ===== ログイン =====

const loginScreen = document.getElementById('login-screen');
const appScreen   = document.getElementById('app-screen');
const loginError  = document.getElementById('login-error');

// API URL: 詳細設定の入力があればそれ、無ければ config.js の既定値
function resolveApiUrl() {
  const typed = (document.getElementById('api-url').value || '').trim();
  if (typed) return typed;
  const conf = String(window.STEP_SAMURAI_API || '');
  return conf.startsWith('https://') ? conf : '';
}

async function loginCommon(getToken) {
  const lb = document.getElementById('login-btn'); lb.disabled = true; lb.classList.add('is-busy'); showOverlay('ログインしています...');
  loginError.hidden = true;
  try {
    const apiUrl = resolveApiUrl();
    if (!apiUrl) { showLoginError('API のURLが設定されていません（詳細設定で入力してください）。'); return; }
    state.apiUrl = apiUrl;
    const token = await getToken(apiUrl);
    if (!token) return;
    state.token = token;
    const res = await callApi('get_settings', {});
    if (!res.ok) { showLoginError('ログインに失敗しました: ' + (res.error || '不明なエラー')); state.token = ''; return; }
    state.settings = res.settings || [];
    await loadAll();
    loginScreen.hidden = true;
    appScreen.hidden = false;
    loadLineMonthNote();
    if (window.ssStoreInit) window.ssStoreInit(callApi);   // 取り込み停止の赤い帯・規約の同意確認（storecommon.js。モーダルは v1.3 以上に同意済みなら出さない）
  } catch (e) {
    showLoginError('通信エラー: ' + e.message + '（APIのURLが正しいか確認してください）');
    state.token = '';
  } finally { lb.disabled = false; lb.classList.remove('is-busy'); hideOverlay(); }
}

// 店舗ID＋パスワード（既定）
document.getElementById('login-btn').addEventListener('click', () => loginCommon(async (apiUrl) => {
  const tenantId = document.getElementById('tenant-id').value.trim().toLowerCase();
  const password = document.getElementById('password').value;
  if (!tenantId || !password) { showLoginError('店舗IDとパスワードを入力してください。'); return null; }
  const res = await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'login', payload: { tenant_id: tenantId, password } }) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const r = await res.json();
  if (!r.ok) { showLoginError('店舗IDまたはパスワードが違います。'); return null; }
  document.getElementById('password').value = '';
  return r.token;
}));

// アクセストークン（従来・運営者や自動化向け）
document.getElementById('token-login-btn').addEventListener('click', () => loginCommon(async () => {
  const token = document.getElementById('api-token').value.trim();
  if (!token) { showLoginError('トークンを入力してください。'); return null; }
  return token;
}));

function showLoginError(msg) {
  loginError.textContent = msg;
  loginError.hidden = false;
}

document.getElementById('logout-btn').addEventListener('click', () => {
  state.apiUrl = '';
  state.token = '';
  state.settings = [];
  state.templates = [];
  orderListRows = [];
  document.querySelector('#ol-table tbody').textContent = '';
  document.getElementById('ol-csv-btn').disabled = true;
  document.getElementById('line-month-note').hidden = true;
  document.getElementById('api-url').value = '';
  document.getElementById('api-token').value = '';
  document.getElementById('password').value = '';
  appScreen.hidden = true;
  loginScreen.hidden = false;
});

// ===== タブ切り替え =====

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
  });
});

// ===== データ読み込み =====

async function loadAll() {
  renderSettings(state.settings);

  try {
    const tplRes = await callApi('get_templates', {});
    if (tplRes.ok) {
      state.templates = tplRes.templates || [];
      renderTemplates(state.templates);
    }
  } catch (e) { /* 文面タブ表示は失敗してもログイン自体は継続させる */ }

  try {
    const cs = await callApi('get_credentials_status', {});
    document.getElementById('cred-status').textContent = cs.ok
      ? `楽天API: ${cs.rms.registered ? '登録済（店舗ID ' + (cs.rms.sid || '-') + '、期限 ' + (cs.rms.expiry || '未設定') + '、更新 ' + cs.rms.updated_at + '）' : (cs.rms.legacy ? '運営者側で登録済' : '未登録')}\nSMTP: ${cs.smtp.registered ? '登録済（ID ' + cs.smtp.smtp_user_masked + '、更新 ' + cs.smtp.updated_at + '）' : '未登録（運営者側の設定を使用）'}`
      : '取得できませんでした';
  } catch (e) { /* 認証情報表示は失敗してもログイン自体は継続させる */ }

  await loadExcluded();

  try {
    const histRes = await callApi('get_history', {});
    if (histRes.ok) {
      renderHistory(histRes.history);
    }
  } catch (e) { /* 履歴タブ表示は失敗してもログイン自体は継続させる */ }
}

// ===== 除外注文タブ =====
// 操作対象はログイン中の店舗のみ（サーバ側がトークンから店舗を決める。ここから店舗IDは送らない）。表示は textContent のみ（HTML 挿入しない）。

const EXCLUDED_ERRORS = { invalid_order_number: '注文番号の形式が正しくありません（例: 123456-20260101-0123456789）', too_many_excluded_orders: '登録できる件数の上限（500件）に達しています', busy: '他の操作と重なりました。少し待ってもう一度お試しください', unauthorized: 'ログインの有効期限が切れました。再ログインしてください' };

function renderExcluded(orders) {
  const tbody = document.querySelector('#excluded-table tbody');
  tbody.textContent = '';
  if (!orders.length) { const tr = document.createElement('tr'), td = document.createElement('td'); td.colSpan = 2; td.textContent = '登録されている除外注文はありません'; tr.appendChild(td); tbody.appendChild(tr); return; }
  orders.forEach(on => {
    const tr = document.createElement('tr'), td = document.createElement('td'), act = document.createElement('td'), btn = document.createElement('button');
    td.textContent = on; btn.textContent = '除外を解除'; btn.className = 'secondary';
    btn.addEventListener('click', () => changeExcluded('remove_excluded_order', on, btn));
    act.appendChild(btn); tr.append(td, act); tbody.appendChild(tr);
  });
}

function setExcludedMsg(text) { const el = document.getElementById('excluded-msg'); el.textContent = text || ''; el.hidden = !text; }

async function loadExcluded() {
  try { const r = await callApi('get_excluded_orders', {}); if (r.ok) renderExcluded(r.orders || []); } catch (e) { /* 取得に失敗してもログインは継続 */ }
}

async function changeExcluded(action, orderNumber, btn) {
  btn.disabled = true; setExcludedMsg('');
  try {
    const r = await callApi(action, { order_number: orderNumber });
    if (r.ok) { renderExcluded(r.orders || []); if (action === 'add_excluded_order') document.getElementById('excluded-input').value = ''; setExcludedMsg(action === 'add_excluded_order' ? '追加しました' : '解除しました'); }
    else setExcludedMsg(EXCLUDED_ERRORS[r.error] || ('失敗しました: ' + r.error));
  } catch (e) { setExcludedMsg('通信エラー: ' + e.message); } finally { btn.disabled = false; }
}

document.getElementById('excluded-add-btn').addEventListener('click', () => {
  const v = document.getElementById('excluded-input').value.trim();
  if (!v) { setExcludedMsg('注文番号を入力してください'); return; }
  changeExcluded('add_excluded_order', v, document.getElementById('excluded-add-btn'));
});

// 今月のLINE送信数（LINE連携を有効にしている店舗だけ表示。取得に失敗しても他の画面には影響させない）
async function loadLineMonthNote() {
  const note = document.getElementById('line-month-note');
  note.hidden = true;
  try {
    const r = await callApi('get_line_settings', {});
    if (!r || !r.ok || !r.enabled) return;
    note.textContent = `今月のLINE送信数: ${r.month_sent}通 ／ LINE連携済みのお客様: ${r.linked_users}人（設定は「メール設定」のLINEタブ）`;
    note.hidden = false;
  } catch (e) { /* 表示できなくても他は使える */ }
}

// ===== 受注・レビュー一覧タブ =====
// 期間・レビュー有無を指定して list_orders_reviews を呼ぶ（読み取りのみ。個人情報は返らない）。表示は textContent のみ。CSV は orderlist.js の ssBuildCsv で端末内だけで作る。

const ORDERLIST_ERRORS = { invalid_period: '期間が正しくありません', period_too_long: '期間が長すぎます（最大400日）', invalid_filter: 'レビューの絞り込みが正しくありません', unauthorized: 'ログインの有効期限が切れました。再ログインしてください' };
let orderListRows = [];

function ymdLocal(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

function initOrderListDates() {
  const to = new Date(), from = new Date(); from.setDate(from.getDate() - 89);
  if (!document.getElementById('ol-to').value) document.getElementById('ol-to').value = ymdLocal(to);
  if (!document.getElementById('ol-from').value) document.getElementById('ol-from').value = ymdLocal(from);
}

function renderOrderList(rows) {
  const tbody = document.querySelector('#ol-table tbody');
  tbody.textContent = '';
  rows.forEach(r => {
    const tr = document.createElement('tr');
    [r.order_number, r.order_date, r.ship_date, r.follow_sent_at, r.has_review ? 'あり' : 'なし', r.has_review ? r.rating : '', r.thanks_sent_at, r.tier_no, r.line_linked ? 'あり' : 'なし'].forEach(v => {
      const td = document.createElement('td'); td.textContent = v === undefined || v === null ? '' : String(v); tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
}

async function loadOrderList() {
  const msg = document.getElementById('ol-msg'), btn = document.getElementById('ol-show-btn'), csvBtn = document.getElementById('ol-csv-btn');
  btn.disabled = true; msg.textContent = '読み込み中...';
  try {
    const res = await callApi('list_orders_reviews', { from: document.getElementById('ol-from').value, to: document.getElementById('ol-to').value, review: document.getElementById('ol-review').value });
    if (!res.ok) { msg.textContent = ORDERLIST_ERRORS[res.error] || ('失敗しました: ' + res.error); return; }
    orderListRows = res.rows || [];
    renderOrderList(orderListRows);
    csvBtn.disabled = orderListRows.length === 0;
    msg.textContent = `${res.from} 〜 ${res.to}：${res.total}件` + (res.truncated ? `（新しい注文から ${orderListRows.length}件だけ表示しています。期間を狭めてください）` : '');
  } catch (e) { msg.textContent = '通信エラー: ' + e.message; } finally { btn.disabled = false; }
}

document.getElementById('ol-show-btn').addEventListener('click', loadOrderList);
document.getElementById('ol-csv-btn').addEventListener('click', () => {
  if (!orderListRows.length) return;
  const blob = new Blob([ssBuildCsv(orderListRows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `orders_reviews_${document.getElementById('ol-from').value}_${document.getElementById('ol-to').value}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
});
document.querySelector('.tab-btn[data-tab="orderlist"]').addEventListener('click', () => { initOrderListDates(); });

// ===== 設定タブ =====

const LEGACY_READONLY_SETTING_KEYS = ['review_thanks_min_rating'];   // gas/src/config.gs STORE_READONLY_SETTING_KEYS_ と同じ

function renderSettings(settings) {
  const container = document.getElementById('settings-list');
  container.innerHTML = '';

  settings.forEach(s => {
    const card = document.createElement('div');
    card.className = 'setting-card';

    const keyLine = document.createElement('div');
    keyLine.className = 'key';
    keyLine.textContent = s.key;
    if (!s.editable_by_tenant) {
      const badge = document.createElement('span');
      badge.className = 'readonly-badge';
      badge.textContent = '編集不可';
      keyLine.appendChild(badge);
    }
    card.appendChild(keyLine);

    if (s.description) {
      const desc = document.createElement('div');
      desc.className = 'desc';
      desc.textContent = s.description;
      card.appendChild(desc);
    }

    const row = document.createElement('div');
    row.className = 'row';

    // 旧方式（参考表示のみ）のキーは入力欄を出さず、値の表示と新しい編集場所への案内だけにする
    if (LEGACY_READONLY_SETTING_KEYS.indexOf(s.key) >= 0) {
      const val = document.createElement('span');
      val.className = 'readonly-value';
      val.textContent = '現在の値: ' + s.value;
      row.appendChild(val);
      const guide = document.createElement('a');
      guide.href = 'settings.html';
      guide.textContent = '★の区切りはメール設定（settings.html）で編集します';
      guide.style.marginLeft = '0.75rem';
      row.appendChild(guide);
      card.appendChild(row);
      container.appendChild(card);
      return;
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.value = s.value;
    input.disabled = !s.editable_by_tenant;
    row.appendChild(input);

    if (s.editable_by_tenant) {
      const saveBtn = document.createElement('button');
      saveBtn.textContent = '保存';
      saveBtn.addEventListener('click', async () => {
        saveBtn.textContent = '保存中...';
        saveBtn.disabled = true;
        try {
          const res = await callApi('update_setting', { key: s.key, value: input.value });
          saveBtn.disabled = false;
          saveBtn.textContent = res.ok ? '保存しました' : ('失敗: ' + res.error);
          setTimeout(() => { saveBtn.textContent = '保存'; }, 2000);
        } catch (e) {
          saveBtn.disabled = false;
          saveBtn.textContent = '通信エラー';
        }
      });
      row.appendChild(saveBtn);
    }

    card.appendChild(row);
    container.appendChild(card);
  });
}

// ===== 文面タブ =====

function renderTemplates(templates) {
  const container = document.getElementById('templates-list');
  container.innerHTML = '';

  templates.forEach(t => {
    const card = document.createElement('div');
    card.className = 'template-card';

    const title = document.createElement('h3');
    title.textContent = t.template_id + (t.updated_at ? `（最終更新: ${t.updated_at}）` : '');
    card.appendChild(title);

    const subjectLabel = document.createElement('div');
    subjectLabel.className = 'field-label';
    subjectLabel.textContent = '件名';
    card.appendChild(subjectLabel);

    const subjectInput = document.createElement('input');
    subjectInput.type = 'text';
    subjectInput.value = t.subject;
    card.appendChild(subjectInput);

    const bodyLabel = document.createElement('div');
    bodyLabel.className = 'field-label';
    bodyLabel.textContent = '本文';
    card.appendChild(bodyLabel);

    const bodyTextarea = document.createElement('textarea');
    bodyTextarea.className = 'body-field';
    bodyTextarea.value = t.body;
    card.appendChild(bodyTextarea);

    const msgBox = document.createElement('div');
    card.appendChild(msgBox);

    const saveBtn = document.createElement('button');
    saveBtn.textContent = '保存';
    saveBtn.addEventListener('click', async () => {
      msgBox.innerHTML = '';
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中...';
      try {
        const res = await callApi('update_template', {
          template_id: t.template_id,
          subject: subjectInput.value,
          body: bodyTextarea.value,
        });
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
        if (!res.ok) {
          const err = document.createElement('div');
          err.className = 'warning';
          err.textContent = '保存失敗: ' + res.error;
          msgBox.appendChild(err);
          return;
        }
        const ok = document.createElement('div');
        ok.className = 'saved-msg';
        ok.textContent = '保存しました';
        msgBox.appendChild(ok);
        if (res.warnings && res.warnings.length > 0) {
          const warn = document.createElement('div');
          warn.className = 'warning';
          warn.textContent = '未知のプレースホルダが含まれています: ' + res.warnings.map(w => `{{${w}}}`).join(', ');
          msgBox.appendChild(warn);
        }
      } catch (e) {
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
        const err = document.createElement('div');
        err.className = 'warning';
        err.textContent = '通信エラー: ' + e.message;
        msgBox.appendChild(err);
      }
    });
    card.appendChild(saveBtn);

    container.appendChild(card);
  });
}

// ===== テスト送信タブ =====

document.getElementById('send-test-btn').addEventListener('click', async () => {
  const btn = document.getElementById('send-test-btn');
  const resultBox = document.getElementById('test-result');
  btn.disabled = true;
  btn.textContent = '送信中...';
  resultBox.hidden = false;
  resultBox.textContent = '...';

  try {
    const res = await callApi('send_test_mail', {});
    resultBox.textContent = (res && res.ok === false && res.error === 'tenant_not_sendable')
      ? (res.message || '停止中のためテスト送信できません')
      : JSON.stringify(res, null, 2);
  } catch (e) {
    resultBox.textContent = '通信エラー: ' + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'フォローメールのテスト送信を実行';
  }
});

// ===== 履歴タブ =====

function renderHistory(history) {
  renderTable('sends-table', history.sends || []);
  renderTable('coupons-table', history.coupons || []);
}

function renderTable(tableId, rows) {
  const table = document.getElementById(tableId);
  const thead = table.querySelector('thead');
  const tbody = table.querySelector('tbody');
  thead.innerHTML = '';
  tbody.innerHTML = '';

  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td>データがありません</td></tr>';
    return;
  }

  const columns = Object.keys(rows[0]);
  const headRow = document.createElement('tr');
  columns.forEach(c => {
    const th = document.createElement('th');
    th.textContent = c;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);

  rows.forEach(row => {
    const tr = document.createElement('tr');
    columns.forEach(c => {
      const td = document.createElement('td');
      td.textContent = row[c] === undefined || row[c] === null ? '' : String(row[c]);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
}


// ===== レビュー取込タブ =====

let reviewCsvText = '';

function readFileAsText(file, encoding) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('ファイルを読めませんでした'));
    r.readAsText(file, encoding);
  });
}

// RMS の CSV は Shift_JIS のことが多い。まず UTF-8 で読み、置換文字(U+FFFD)が多ければ Shift_JIS で読み直す
async function readCsvSmart(file) {
  const utf8 = await readFileAsText(file, 'utf-8');
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad > 0 && bad > utf8.length / 200) return readFileAsText(file, 'shift_jis');
  return utf8;
}

document.getElementById('review-preview-btn').addEventListener('click', async () => {
  const file = document.getElementById('review-file').files[0];
  const box = document.getElementById('review-result');
  const importBtn = document.getElementById('review-import-btn');
  importBtn.disabled = true;
  if (!file) { box.hidden = false; box.textContent = 'CSVファイルを選択してください。'; return; }
  box.hidden = false; box.textContent = '解析中...';
  try {
    reviewCsvText = await readCsvSmart(file);
    const res = await callApi('import_reviews_preview', { csv: reviewCsvText });
    if (!res.ok) { box.textContent = '解析できませんでした: ' + res.error + (res.missing ? '（見つからない列: ' + res.missing.join(', ') + '）' : '') + (res.header ? '\n先頭行: ' + res.header.join(' | ') : ''); return; }
    box.textContent = `読み取り ${res.parsed_rows}行 / 取込対象 ${res.valid_rows}件\n列の対応: ${JSON.stringify(res.column_map)}\n先頭:\n` + res.sample.map(s => `  ${s.order_number}  ★${s.rating}  ${s.posted_at}`).join('\n');
    importBtn.disabled = res.valid_rows === 0;
  } catch (e) { box.textContent = '通信エラー: ' + e.message; }
});

document.getElementById('review-import-btn').addEventListener('click', async () => {
  const box = document.getElementById('review-result');
  const btn = document.getElementById('review-import-btn');
  btn.disabled = true; btn.textContent = '取込中...';
  try {
    const res = await callApi('import_reviews', { csv: reviewCsvText });
    box.textContent = res.ok ? `取込完了: 追加 ${res.inserted}件 / 更新 ${res.updated}件（注文との紐づけ ${res.linked ? '更新済' : '未更新'}）` : '取込失敗: ' + res.error;
  } catch (e) { box.textContent = '通信エラー: ' + e.message; }
  finally { btn.textContent = '取り込む'; }
});


// ===== 認証情報タブ =====

document.getElementById('cred-update-btn').addEventListener('click', async () => {
  const box = document.getElementById('cred-result'); box.hidden = false; box.textContent = '楽天に接続テスト中...';
  try {
    const res = await callApi('update_credentials', { service_secret: document.getElementById('cred-secret').value.trim(), license_key: document.getElementById('cred-license').value.trim(), license_expiry: document.getElementById('cred-expiry').value });
    box.textContent = res.ok ? `更新しました（期限 ${res.expiry || '未設定'}）` : (res.error === 'rms_auth_failed' ? `楽天への接続に失敗しました（HTTP ${res.http_code} ${res.rms_message || ''}）。保存していません。` : '失敗: ' + res.error);
    if (res.ok) { document.getElementById('cred-secret').value = ''; document.getElementById('cred-license').value = ''; }
  } catch (e) { box.textContent = '通信エラー: ' + e.message; }
});

document.getElementById('smtp-update-btn').addEventListener('click', async () => {
  const box = document.getElementById('cred-result'); box.hidden = false; box.textContent = '更新中...';
  try {
    const res = await callApi('update_smtp', { smtp_user: document.getElementById('smtp-user').value.trim(), smtp_pass: document.getElementById('smtp-pass').value });
    box.textContent = res.ok ? `更新しました（ID ${res.smtp_user_masked}）` : '失敗: ' + res.error;
    if (res.ok) document.getElementById('smtp-pass').value = '';
  } catch (e) { box.textContent = '通信エラー: ' + e.message; }
});


// ===== パスワード変更 =====
document.getElementById('pw-change-btn').addEventListener('click', async () => {
  const box = document.getElementById('cred-result'); box.hidden = false; box.textContent = '変更中...';
  try {
    const res = await callApi('change_password', { current_password: document.getElementById('pw-current').value, new_password: document.getElementById('pw-new').value });
    box.textContent = res.ok ? '変更しました。再度ログインしてください。' : ({ password_too_short: '8文字以上にしてください', current_password_wrong: '現在のパスワードが違います' }[res.error] || '失敗: ' + res.error);
    if (res.ok) setTimeout(() => document.getElementById('logout-btn').click(), 1500);
  } catch (e) { box.textContent = '通信エラー: ' + e.message; }
});
