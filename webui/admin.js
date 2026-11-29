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

// step-samurai 運営管理画面 — ADMIN_TOKEN 専用。URL・トークンはメモリ上のみ。
const state = { apiUrl: '', token: '', tenants: [], current: null };

async function callApi(action, payload) {
  const res = await fetch(state.apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token: state.token, action, payload: payload || {} }) });
  if (!res.ok) throw new Error(`HTTPエラー: ${res.status}`);
  return res.json();
}
const $ = id => document.getElementById(id);
const show = (id, obj) => { const el = $(id); el.hidden = false; el.textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2); };
const esc = s => String(s ?? '');
// トークンをコピーボタン付きで表示（一度しか表示されないため、消えない・選択できる形にする）
function showToken(resultId, token) {
  const el = $(resultId); el.hidden = false; el.textContent = '';
  const p = document.createElement('div'); p.textContent = 'この表示は再読込まで残ります。必ず控えてください（再表示はできません）';
  const code = document.createElement('code'); code.textContent = token; code.style.display = 'block'; code.style.margin = '0.4rem 0'; code.style.wordBreak = 'break-all'; code.style.userSelect = 'all';
  const btn = document.createElement('button'); btn.textContent = 'コピー'; btn.className = 'secondary';
  btn.addEventListener('click', async () => { try { await navigator.clipboard.writeText(token); btn.textContent = 'コピーしました'; } catch (e) { btn.textContent = '手動で選択してコピーしてください'; } });
  el.append(p, code, btn);
}

// ボタンの処理中表示（多重クリック防止＋スピナー）
function busy(btn, on, label) {
  btn.disabled = on;
  const sp = btn.querySelector('.spinner'), lb = btn.querySelector('.label');
  if (sp) sp.hidden = !on;
  if (lb && label !== undefined) lb.textContent = label;
  if (!sp) btn.classList.toggle('is-busy', on);
}

// ---- login ----
$('login-btn').addEventListener('click', async () => {
  const typed = $('api-url').value.trim(); const conf = String(window.STEP_SAMURAI_API || '');
  state.apiUrl = typed || (conf.startsWith('https://') ? conf : ''); state.token = $('api-token').value.trim();
  $('login-error').hidden = true;
  if (!state.apiUrl) { $('login-error').textContent = 'API のURLが設定されていません（config.js または詳細設定）。'; $('login-error').hidden = false; return; }
  busy($('login-btn'), true, '確認中...'); showOverlay('ログインしています...');
  try {
    const r = await callApi('list_tenants');
    if (!r.ok) { $('login-error').textContent = 'ログイン失敗: ' + r.error; $('login-error').hidden = false; state.token = ''; return; }
    state.tenants = r.tenants; renderTenants(); loadSystem(); loadSyncProblems(); loadLicenseProblems(); loadCouponProblems();
    $('login-screen').hidden = true; $('app-screen').hidden = false;
  } catch (e) { $('login-error').textContent = '通信エラー: ' + e.message; $('login-error').hidden = false; }
  finally { busy($('login-btn'), false, 'ログイン'); hideOverlay(); }
});
$('logout-btn').addEventListener('click', () => { state.apiUrl = state.token = ''; state.tenants = []; $('api-token').value = ''; $('app-screen').hidden = true; $('login-screen').hidden = false; });
$('reload-btn').addEventListener('click', reloadTenants);

const SYNC_CAUSE = { not_logged_in: '未ログイン', failed: '取り込み失敗', stale: '48時間以上なし', never: '未インストール（連絡なし）' };
async function loadSyncProblems() {
  try {
    const r = await callApi('list_sync_problems'); if (!r.ok) return;
    const tb = document.querySelector('#sync-problems-table tbody'); tb.textContent = '';
    r.problems.forEach(p => {
      const tr = document.createElement('tr');
      [p.tenant_id, p.shop_name, SYNC_CAUSE[p.cause] || p.cause, Math.floor(p.elapsed_hours) + '時間' + (p.over_48h ? '（48時間超）' : ''), p.last_review_sync_at || '—'].forEach(v => { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); });
      if (p.over_48h) tr.style.background = '#fdecea';
      if (p.store_mail_stopped) {
        const note = document.createElement('div'); note.className = 'hint'; note.textContent = '店舗宛ての自動メールは停止（14日経過）';
        tr.children[3].appendChild(note);
      }
      tb.appendChild(tr);
    });
    $('sync-problems-card').hidden = r.problems.length === 0;
  } catch (e) { /* 一覧が出せなくても他の画面に影響させない */ }
}
const LICENSE_CAUSE = { auth_error: '認証エラー', expired: '期限切れ', warn: '期限が近い' };
async function loadLicenseProblems() {
  try {
    const r = await callApi('list_license_problems'); if (!r.ok) return;
    const tb = document.querySelector('#license-problems-table tbody'); tb.textContent = '';
    r.problems.forEach(p => {
      const tr = document.createElement('tr');
      const days = p.days_left === null || p.days_left === undefined ? '—' : (p.days_left < 0 ? Math.abs(p.days_left) + '日超過' : 'あと' + p.days_left + '日');
      [p.tenant_id, p.shop_name, (LICENSE_CAUSE[p.cause] || p.cause) + (p.auth_error_since ? '（' + p.auth_error_since + '〜）' : ''), p.expires_at || '未登録', days].forEach(v => { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); });
      if (p.cause === 'auth_error' || p.cause === 'expired') tr.style.background = '#fdecea';
      tb.appendChild(tr);
    });
    $('license-problems-card').hidden = r.problems.length === 0;
  } catch (e) { /* 一覧が出せなくても他の画面に影響させない */ }
}
async function loadCouponProblems() {
  try {
    const r = await callApi('list_coupon_problems'); if (!r.ok) return;
    const tb = document.querySelector('#coupon-problems-table tbody'); tb.textContent = '';
    r.problems.forEach(p => {
      const tr = document.createElement('tr');
      [p.tenant_id, p.shop_name, p.order_number, '段階' + p.tier_no, p.at, p.detail].forEach(v => { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); });
      const td = document.createElement('td'); const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'secondary'; btn.textContent = '再試行';
      btn.addEventListener('click', async () => {
        const out = $('coupon-retry-result'); btn.disabled = true;
        try {
          const rr = await callApi('retry_coupon_issue', { tenant_id: p.tenant_id, order_number: p.order_number });
          out.textContent = rr.ok ? `${p.tenant_id} / ${p.order_number}: 再試行を受け付けました。次の毎時実行で再び発行・送信を試みます。` : `${p.tenant_id} / ${p.order_number}: 再試行できませんでした（${rr.error}）。`;
          out.className = 'msg ' + (rr.ok ? 'ok' : 'err');
          if (rr.ok) loadCouponProblems();
        } catch (e) { out.textContent = '通信に失敗しました: ' + e.message; out.className = 'msg err'; btn.disabled = false; }
      });
      td.appendChild(btn); tr.appendChild(td); tb.appendChild(tr);
    });
    $('coupon-problems-card').hidden = r.problems.length === 0;
  } catch (e) { /* 一覧が出せなくても他の画面に影響させない */ }
}
async function reloadTenants() {
  const r = await callApi('list_tenants'); if (r.ok) { state.tenants = r.tenants; renderTenants(); }
  loadSyncProblems(); loadLicenseProblems(); loadCouponProblems();
  loadSystem();
  if (state.current) selectTenant(state.current.tenant_id);
}
async function loadSystem() {
  try { const r = await callApi('system_status'); if (r.ok) {
    const s = r.status;
    $('system-status').textContent = `暗号化キー(SECRETS_KEY): ${s.secrets_key_set ? '設定済' : '未設定（店舗セルフ登録・運営者登録が失敗します）'}\nグローバル DRY_RUN: ${s.dry_run_global}   TEST_MAIL_TO: ${s.test_mail_to_set ? '設定あり（本番では空に）' : 'なし'}\nトリガー: ${s.triggers.join(', ') || 'なし'}\n稼働テナント: ${s.tenants_active.join(', ') || 'なし'}\n遡及取得中: ${s.backfill_pending.map(p => `${p.tenantId}@${p.cursor}`).join(', ') || 'なし'}`;
  } } catch (e) { $('system-status').textContent = '取得失敗: ' + e.message; }
}

// ---- list ----
function renderTenants() {
  const tbody = document.querySelector('#tenant-table tbody'); tbody.innerHTML = '';
  state.tenants.forEach(t => {
    const tr = document.createElement('tr');
    const cells = [t.tenant_id, t.shop_name, `<span class="badge ${esc(t.status)}">${esc(t.status)}</span>`,
      t.has_credentials ? `<span class="ok">${t.credentials_source === 'self' ? '店舗登録' : (t.credentials_source === 'legacy' ? 'シート' : '運営登録')}</span> 期限 ${esc(String(t.credentials_expiry || '').slice(0, 10) || '-')}` : '<span class="ng">なし</span>',
      t.has_smtp ? '<span class="ok">店舗登録</span>' : (t.tenant_id === 'tokyoflower' ? 'config.php' : '<span class="ng">なし</span>'),
      esc(t.settings.go_live_date || '<span class="ng">未設定</span>'), esc(t.settings.dry_run ?? '-'), t.has_password ? '<span class="ok">設定済</span>' : '<span class="ng">未設定</span>', `${t.active_tokens}件`, t.backfill_cursor ? `実行中 ${esc(t.backfill_cursor)}` : '-',
      ...(() => { const b = t.billing || {}; const cls = b.billing_status === 'active' || b.billing_status === 'trial' ? 'ok' : 'ng';
        return [esc(b.plan || '-'), esc(b.billing_provider || '-'), b.billing_status ? `<span class="${cls}">${esc(b.billing_status)}</span>` : '<span class="ng">未設定</span>', esc(b.trial_end || '-')]; })()];
    cells.forEach(c => { const td = document.createElement('td'); td.innerHTML = c; tr.appendChild(td); });
    const td = document.createElement('td'); const b = document.createElement('button'); b.textContent = '開く'; b.className = 'secondary';
    b.addEventListener('click', () => selectTenant(t.tenant_id)); td.appendChild(b); tr.appendChild(td);
    tbody.appendChild(tr);
  });
}

// ---- create ----
$('create-btn').addEventListener('click', async () => {
  const p = { tenant_id: $('new-id').value.trim(), shop_name: $('new-name').value.trim(), shop_email: $('new-email').value.trim(), cc_email: $('new-cc').value.trim() };
  if (!confirm(`テナント「${p.tenant_id}」を作成します。専用スプレッドシートが新規作成されます。よろしいですか？`)) return;
  $('create-btn').disabled = true;
  try { const r = await callApi('create_tenant', p); show('create-result', r); if (r.ok) await reloadTenants(); }
  catch (e) { show('create-result', '通信エラー: ' + e.message); } finally { $('create-btn').disabled = false; }
});

$('invite-btn').addEventListener('click', async () => {
  const p = { tenant_id: $('new-id').value.trim(), shop_name: $('new-name').value.trim(), shop_email: $('new-email').value.trim(), cc_email: $('new-cc').value.trim() };
  if ($('new-monitor').checked) p.plan = 'monitor';
  if (!confirm(`テナント「${p.tenant_id}」を作成（未作成なら）して招待コードを発行します。${p.plan === 'monitor' ? '\n無料期間: 60日（モニター）' : ''}`)) return;
  $('invite-btn').disabled = true;
  try {
    const r = await callApi('create_invite', p);
    if (r.ok) show('create-result', `招待コード（一度しか表示されません）:\n${r.invite}\n有効期限: ${r.expires_at}\n無料期間: ${r.plan === 'monitor' ? '60日（モニター）' : '30日'}\n\n店舗へ渡すURL（コードを含む）:\n${r.onboard_url}#invite=${r.invite}\n\n※ URL はフラグメント(#)で渡すためサーバのログには残りません。メール本文に直接書かず、安全な経路で渡してください。`);
    else show('create-result', r);
    await reloadTenants();
  } catch (e) { show('create-result', '通信エラー: ' + e.message); } finally { $('invite-btn').disabled = false; }
});

// ---- detail ----
document.querySelectorAll('.tab-btn').forEach(btn => btn.addEventListener('click', () => {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active')); document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  btn.classList.add('active'); $('tab-' + btn.dataset.tab).classList.add('active');
}));

async function selectTenant(id) {
  const t = state.tenants.find(x => x.tenant_id === id); if (!t) return;
  const switched = !state.current || state.current.tenant_id !== id;
  state.current = t; $('detail-id').textContent = `${t.tenant_id}（${t.shop_name}）`; $('detail-card').hidden = false;
  $('status-select').value = t.status;
  $('purge-btn').disabled = t.status !== 'disabled';   // disabled 以外は押せない（サーバ側でも拒否する）
  renderExtStatus(t);
  if (switched) {
    ['cred-result','backfill-result','token-result','status-result','bridge-result','misc-result','pw-result','bill-result','purge-result','ext-result'].forEach(i => { $(i).hidden = true; });
    document.querySelector('#probe-table tbody').innerHTML = '';
  }
  $('detail-terms').textContent = t.terms_version ? `規約同意：v${t.terms_version} / ${String(t.terms_agreed_at || '').replace('T', ' ').slice(0, 16)}` : '規約同意：記録なし';
  renderChecklist(t);
  try { const r = await callApi('get_tenant_settings', { tenant_id: id }); if (r.ok) renderSettings(r.settings); } catch (e) {}
  $('detail-card').scrollIntoView({ behavior: 'smooth' });
}

// レビュー取込トークン（拡張機能用）の状態表示。平文・ハッシュはサーバから来ない（有無・発行日時・最終受信日時のみ）
function renderExtStatus(t) {
  $('ext-status').textContent = t.ext_token_active
    ? '状態: 有効 / 発行: ' + (t.ext_token_issued_at || '-') + ' / 最終受信: ' + (t.ext_last_received_at || '未受信')
    : '状態: 未発行';
  $('ext-revoke-btn').disabled = !t.ext_token_active;
}

function renderChecklist(t) {
  const items = [
    ['店舗から情報を受領（docs/ONBOARDING.md の依頼シート）', true, '手動'],
    ['RMSキー・SMTP が登録済（店舗セルフ登録 or 運営者登録）', t.has_credentials && (t.has_smtp || t.tenant_id === 'tokyoflower'), '「作成して招待コードを発行」または「操作」→ 認証情報'],
    ['RMS 接続チェックが 200', null, '「操作」→ RMS 接続チェック'],
    ['settings.go_live_date を設定', !!t.settings.go_live_date, '「設定」タブ'],
    ['遡及取得（13ヶ月）を開始し完了', t.backfill_cursor ? false : null, '「操作」→ 遡及取得'],
    ['店舗トークンを発行し店舗へ渡す（analytics.html / index.html で確認してもらう）', t.active_tokens > 0, '「操作」→ 店舗トークン'],
    ['拡張用トークンを発行し、拡張機能の案内を送る', !!t.ext_token_active, '「操作」→ レビュー取込トークン'],
    ['テスト送信（index.html のテスト送信、宛先は店舗メール固定）で文面確認', null, '店舗側'],
    ['dry_run を false にし、状態を active に変更', t.status === 'active', '「設定」→「操作」'],
  ];
  $('checklist').innerHTML = '';
  items.forEach(([label, done, how]) => {
    const li = document.createElement('li'); li.className = done === true ? 'done' : done === false ? 'todo' : '';
    li.textContent = `${done === true ? '✔ ' : done === false ? '✘ ' : '・ '}${label}　（${how}）`; $('checklist').appendChild(li);
  });
}

function renderSettings(settings) {
  const c = $('settings-list'); c.innerHTML = '';
  settings.forEach(s => {
    const card = document.createElement('div'); card.className = 'setting-card';
    const k = document.createElement('div'); k.className = 'key'; k.textContent = s.key + (s.editable_by_tenant ? '' : '　[店舗は編集不可]'); card.appendChild(k);
    if (s.description) { const d = document.createElement('div'); d.className = 'desc'; d.textContent = s.description; card.appendChild(d); }
    const row = document.createElement('div'); row.className = 'row';
    const input = document.createElement('input'); input.type = 'text'; input.value = s.value; row.appendChild(input);
    const btn = document.createElement('button'); btn.textContent = '保存';
    btn.addEventListener('click', async () => {
      if ((s.key === 'dry_run' && input.value === 'false') && !confirm('dry_run=false にすると、この店舗のフォローメールが実際のお客様へ送信されます。よろしいですか？')) return;
      btn.disabled = true;
      try { const r = await callApi('set_tenant_setting', { tenant_id: state.current.tenant_id, key: s.key, value: input.value }); btn.textContent = r.ok ? '保存しました' : '失敗: ' + r.error; }
      catch (e) { btn.textContent = '通信エラー'; }
      btn.disabled = false; setTimeout(() => { btn.textContent = '保存'; }, 2500);
    });
    row.appendChild(btn); card.appendChild(row); c.appendChild(card);
  });
}

// ---- ops ----
const tid = () => ({ tenant_id: state.current.tenant_id });
const op = (btnId, action, resultId, extra, confirmMsg) => $(btnId).addEventListener('click', async () => {
  if (confirmMsg && !confirm(confirmMsg)) return;
  busy($(btnId), true);
  try {
    const r = await callApi(action, Object.assign(tid(), extra ? extra() : {}));
    if (action === 'issue_tenant_token' && r.ok) showToken(resultId, r.token);
    else if (action === 'reset_password' && r.ok) showToken(resultId, r.password);
    else if (action === 'issue_ext_token' && r.ok) showToken(resultId, r.token);
    else show(resultId, r.snippet ? r.note + '\n\n' + r.snippet : r);
    if (['set_tenant_status', 'issue_tenant_token', 'revoke_tenant_token', 'issue_ext_token', 'revoke_ext_token', 'backfill_start', 'backfill_reset', 'set_credentials', 'set_smtp', 'set_billing'].includes(action)) await reloadTenants();
  }
  catch (e) { show(resultId, '通信エラー: ' + e.message); } finally { busy($(btnId), false); }
});
// 完全削除: 確認ダイアログで店舗ID を再入力させる。サーバ側も disabled・一致・複製成功を検証する
$('purge-btn').addEventListener('click', async () => {
  const id = state.current.tenant_id;
  if (state.current.status !== 'disabled') { show('purge-result', 'status が disabled の店舗だけ実行できます'); return; }
  const typed = prompt('解約済みテナント「' + id + '」の暗号化データ・ログイン情報・招待・マスター行を削除します（事前に Drive へ複製します）。\n\n実行するには店舗ID「' + id + '」をもう一度入力してください。');
  if (typed === null) return;
  busy($('purge-btn'), true);
  try { const r = await callApi('purge_tenant', { tenant_id: id, confirm_tenant_id: typed.trim() }); show('purge-result', r); if (r.ok) await reloadTenants(); }
  catch (e) { show('purge-result', '通信エラー: ' + e.message); } finally { busy($('purge-btn'), false); $('purge-btn').disabled = !state.current || state.current.status !== 'disabled'; }
});
// 最終削除: purge 済みテナントの PURGED シートと複製2つを Drive のゴミ箱へ移す（完全削除ではない）。店舗ID の再入力が必要
const FINAL_DELETE_ERRORS = { tenant_id_required: '店舗IDを入力してください', confirm_mismatch: '確認用の店舗IDが一致しません', protected_tenant: 'この店舗は保護されているため実行できません',
  tenant_not_purged: 'この店舗はまだ purge されていません（先に purge_tenant を実行してください）', purge_record_not_found: 'purge の実行記録が見つかりません', already_final_deleted: 'すでに最終削除を実行済みです',
  busy: '他の処理が実行中です。しばらくして再試行してください', unauthorized: '管理者トークンが正しくありません' };
const FINAL_DELETE_SKIP = { name_mismatch: 'ファイル名が想定と違うため触りませんでした', not_accessible: 'ファイルを取得できませんでした', already_trashed: 'すでにゴミ箱にあります', id_not_found: 'ファイルIDを特定できませんでした', trash_failed: 'ゴミ箱への移動に失敗しました' };
// reason は 'trash_failed: <例外メッセージ>' の形もある（原因が分かるよう例外文を添える）
const finalDeleteSkipText = r => { r = String(r || ''); const i = r.indexOf(': '); const base = i > 0 ? r.slice(0, i) : r; return (FINAL_DELETE_SKIP[base] || base) + (i > 0 ? ' [' + r.slice(i + 2) + ']' : ''); };
const FINAL_DELETE_TARGET = { purged_sheet: '専用シート（PURGED_）', sheet_backup: '専用シートの複製', master_backup: 'マスター行の複製' };
$('final-btn').addEventListener('click', async () => {
  const id = $('final-id').value.trim(), confirmId = $('final-confirm').value.trim();
  if (!id) { show('final-result', FINAL_DELETE_ERRORS.tenant_id_required); return; }
  if (confirmId !== id) { show('final-result', FINAL_DELETE_ERRORS.confirm_mismatch); return; }
  if (!confirm('purge 済みテナント「' + id + '」の専用シート（PURGED_）と複製2つを Drive のゴミ箱へ移します。\n\nゴミ箱へ移すだけで、最大30日間は Drive のゴミ箱から復元できます。よろしいですか？')) return;
  busy($('final-btn'), true);
  try {
    const r = await callApi('final_delete_tenant', { tenant_id: id, confirm_tenant_id: confirmId });
    if (!r.ok) { show('final-result', '実行できませんでした: ' + (FINAL_DELETE_ERRORS[r.error] || r.error)); return; }
    const lines = ['ゴミ箱へ移したファイル数: ' + r.trashed + ' / 3'];
    (r.skipped || []).forEach(s => lines.push('スキップ: ' + (FINAL_DELETE_TARGET[s.target] || s.target) + '（' + finalDeleteSkipText(s.reason) + '）'));
    if (r.trashed > 0) lines.push('約30日は Drive のゴミ箱から復元できます。');
    show('final-result', lines.join('\n'));
  } catch (e) { show('final-result', '通信エラー: ' + e.message); } finally { busy($('final-btn'), false); }
});
op('cred-btn', 'check_credentials', 'cred-result');
op('pw-reset-btn', 'reset_password', 'pw-result', null, 'この店舗のログインパスワードを再設定します（既存のパスワードとセッションは無効になります）。');
op('backfill-btn', 'backfill_start', 'backfill-result', null, '13ヶ月分の受注を取り込みます（約30分、2分ごとに自動継続）。よろしいですか？');
op('backfill-status-btn', 'backfill_status', 'backfill-result');
op('backfill-reset-btn', 'backfill_reset', 'backfill-result', null, '遡及取得の進捗カーソルを削除します。次回は13ヶ月前からやり直しになります。');
op('token-btn', 'issue_tenant_token', 'token-result', null, '新しい店舗トークンを発行します（既存のトークンはそのまま有効）。');
op('revoke-btn', 'revoke_tenant_token', 'token-result', null, 'この店舗の有効トークンをすべて失効させます。店舗は再ログインできなくなります。');
op('ext-issue-btn', 'issue_ext_token', 'ext-result', null, '拡張機能用のレビュー取込トークンを発行します。すでに発行済みの場合、旧トークンは直ちに無効になり、店舗の拡張機能は新しいトークンの再設定が必要になります。発行した平文は一度しか表示されません。よろしいですか？');
op('ext-revoke-btn', 'revoke_ext_token', 'ext-result', null, 'この店舗の拡張機能用トークンを失効させます。店舗の拡張機能はレビューを送れなくなります（再発行すれば再開できます）。よろしいですか？');
op('status-btn', 'set_tenant_status', 'status-result', () => ({ status: $('status-select').value }), 'テナントの状態を変更します。active にすると毎時パイプラインの対象になります。');
op('bill-btn', 'set_billing', 'bill-result', () => ({ billing_status: $('bill-status').value, billing_provider: $('bill-provider').value, billing_note: $('bill-note').value.trim(),
  freee_invoiced: $('bill-freee').checked, freee_date: $('bill-freee-date').value, freee_invoice_no: $('bill-freee-no').value.trim() }), '課金情報を更新します。past_due / canceled にすると、この店舗の送信・クーポン発行が止まります。');
$('bill-btn').addEventListener('click', () => setTimeout(reloadTenants, 1500));
op('monitor-btn', 'set_billing', 'monitor-result', () => ({ make_monitor: true }), 'この店舗をモニター（無料60日）に切り替えます。無料期間中の店舗だけが対象で、起算済みなら無料期間の終了日が起算日+60日に延長されます（短縮はしません）。よろしいですか？');
op('bridge-btn', 'bridge_config_hint', 'bridge-result');
op('set-cred-btn', 'set_credentials', 'cred-result', () => ({ service_secret: $('set-secret').value.trim(), license_key: $('set-license').value.trim(), license_expiry: $('set-expiry').value }), 'RMS へ接続テストを行い、成功した場合のみ暗号化保存します。');
op('set-smtp-btn', 'set_smtp', 'cred-result', () => ({ smtp_user: $('set-smtp-user').value.trim(), smtp_pass: $('set-smtp-pass').value }));
$('set-cred-btn').addEventListener('click', () => setTimeout(() => { $('set-secret').value = ''; $('set-license').value = ''; }, 3000));
$('set-smtp-btn').addEventListener('click', () => setTimeout(() => { $('set-smtp-pass').value = ''; }, 3000));
op('setup-sheets-btn', 'setup_config_sheets', 'misc-result');
op('columns-btn', 'ensure_columns', 'misc-result');
$('probe-btn').addEventListener('click', async () => {
  $('probe-btn').disabled = true; const tb = document.querySelector('#probe-table tbody'); tb.innerHTML = '<tr><td>実行中...</td></tr>';
  try { const r = await callApi('probe_tenant', tid()); tb.innerHTML = '';
    (r.rows || [[ 'error', r.error ]]).forEach(([k, v]) => { const tr = document.createElement('tr'); [k, v].forEach(x => { const td = document.createElement('td'); td.textContent = String(x); tr.appendChild(td); }); tb.appendChild(tr); });
  } catch (e) { tb.innerHTML = `<tr><td>通信エラー: ${e.message}</td></tr>`; } finally { $('probe-btn').disabled = false; }
});
