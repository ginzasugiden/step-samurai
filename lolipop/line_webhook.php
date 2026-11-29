<?php
/**
 * line_webhook.php — LINE Messaging API の Webhook 受信 → 署名検証 → step-samurai GAS WebApp へ転送（ロリポップ用）
 *
 * 配置: fincode_webhook.php / smtp_bridge.php と同じディレクトリ（同じ config.php を使う）。サーバへのアップロードは人間ゲート
 * （リポジトリにはコミットのみ）。GAS 側は、店舗の settings.line_enabled が 'true' で、BRIDGE_TOKEN が設定済みのときだけ受け付ける
 * （それ以外は line_disabled / not_configured で拒否＝fail-closed）。
 *
 * ■ LINE に登録する Webhook URL の形（店舗ごと。tenant_id は step-samurai の店舗ID）
 *     https://<ロリポップの設置先>/line_webhook.php?t=<tenant_id>
 *   tenant_id は ^[a-z0-9][a-z0-9_-]{2,29}$。GAS の Script Properties LINE_WEBHOOK_BASE_URL に <ロリポップの設置先>（例 https://example.jp/step-samurai）を
 *   登録すると、店舗の設定画面（メール設定の LINE タブ）にこの URL が表示される。
 *
 * ■ 処理の流れ
 *  1. POST 以外は 405。設定不足は 503（fail-closed）。t が不正なら 400。X-Line-Signature が無ければ 401。
 *  2. チャネルシークレットを取得: ローカルのキャッシュ（line_cache_dir/<tenant>.php。有効 600 秒）→ 無ければ GAS（action=line_channel_secret）。
 *     取得できなければ 503。キャッシュは 0600、ディレクトリは 0700 ＋ .htaccess で外部からのアクセスを拒否する。
 *  3. 署名検証: base64( HMAC-SHA256( 生のリクエストボディ, チャネルシークレット ) ) と X-Line-Signature を hash_equals で比較。
 *     不一致のときはキャッシュを捨てて GAS から1回だけ取り直して再検証（シークレット更新直後のため。キャッシュ作成から30秒以内は取り直さない）。
 *     それでも不一致なら 401（ログは 'rejected: bad_signature tenant=…' のみ。ボディ・署名・シークレットは書かない）。
 *  4. OK なら即 200（空ボディ）を返して接続を閉じ、GAS へ action=line_webhook（bridge_token, tenant_id, destination, events）を転送する。
 *     失敗はログに event 数と HTTP コードだけ残す（LINE は応答済みなので再送されない）。events が空（LINE の「検証」ボタン）なら転送しない。
 *
 * ■ config.php に必要なキー（bridge/config.example.php 参照。値はリポジトリに置かない）
 *    gas_webapp_url   … GAS WebApp の URL（既存デプロイの /exec）
 *    gas_bridge_token … GAS Script Property BRIDGE_TOKEN と同じ値
 *    line_log_file    … 拒否・転送失敗のログ（任意。既定 __DIR__/line_webhook.log。*.log は .gitignore 済み）
 *    line_cache_dir   … チャネルシークレットのキャッシュ置き場（任意。既定 __DIR__/line_cache。Web から見える場所に置かない方がよい）
 *
 * ■ 注意: ログ・キャッシュ以外にシークレットを保存しない。ボディ（購入者の LINE のメッセージ）もログに書かない。
 *   この PC には PHP が無く、実行確認はできていない（構文は目視確認）。設置後は LINE Developers の「検証」ボタンと、テスト用の友だち追加で確認する。
 */

$config = @include __DIR__ . '/config.php';
$logFile = (is_array($config) && !empty($config['line_log_file'])) ? $config['line_log_file'] : __DIR__ . '/line_webhook.log';
$cacheDir = (is_array($config) && !empty($config['line_cache_dir'])) ? $config['line_cache_dir'] : __DIR__ . '/line_cache';

function lw_log($logFile, $msg) {
    @file_put_contents($logFile, date('Y-m-d H:i:s') . ' ' . $msg . "\n", FILE_APPEND | LOCK_EX);
}

/** キャッシュ置き場を用意する（0700 ＋ .htaccess で全拒否）。作れなければ false（キャッシュ無しで動く） */
function lw_cache_prepare($dir) {
    if (!is_dir($dir)) {
        if (!@mkdir($dir, 0700, true) && !is_dir($dir)) { return false; }
    }
    @chmod($dir, 0700);
    $ht = $dir . '/.htaccess';
    if (!file_exists($ht)) {
        @file_put_contents($ht, "Order allow,deny\nDeny from all\n<IfModule mod_authz_core.c>\nRequire all denied\n</IfModule>\n");
    }
    return true;
}

/** キャッシュを読む。戻り値は ['secret' => string, 'fetched_at' => int] か null（期限切れ・不正も null） */
function lw_cache_read($dir, $tenant) {
    $file = $dir . '/' . $tenant . '.php';
    if (!is_file($file)) { return null; }
    $d = @include $file;
    if (!is_array($d) || empty($d['secret']) || !is_string($d['secret']) || empty($d['expires']) || (int)$d['expires'] <= time()) { return null; }
    return ['secret' => $d['secret'], 'fetched_at' => (int)($d['fetched_at'] ?? 0)];
}

function lw_cache_write($dir, $tenant, $secret) {
    if (!lw_cache_prepare($dir)) { return; }
    $file = $dir . '/' . $tenant . '.php';
    $tmp = $file . '.' . getmypid() . '.tmp';
    $data = ['secret' => $secret, 'fetched_at' => time(), 'expires' => time() + 600];
    if (@file_put_contents($tmp, '<?php return ' . var_export($data, true) . ";\n", LOCK_EX) === false) { return; }
    @chmod($tmp, 0600);
    @rename($tmp, $file);
}

function lw_cache_drop($dir, $tenant) {
    @unlink($dir . '/' . $tenant . '.php');
}

/** GAS WebApp へ POST する。GAS は 302 でリダイレクトするため followlocation=true（Content-Type は text/plain）。戻り値は ['code' => int, 'json' => array|null] */
function lw_gas_post($config, $action, $payload) {
    $body = json_encode(['action' => $action, 'payload' => $payload], JSON_UNESCAPED_UNICODE);
    $ch = curl_init((string)$config['gas_webapp_url']);
    curl_setopt_array($ch, [
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => $body,
        CURLOPT_HTTPHEADER     => ['Content-Type: text/plain; charset=UTF-8'],
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_TIMEOUT        => 30,
    ]);
    $res  = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    $json = null;
    if ($res !== false) { $j = json_decode($res, true); if (is_array($j)) { $json = $j; } }
    return ['code' => $code, 'json' => $json];
}

/** GAS からチャネルシークレットを取得してキャッシュする。取得できなければ null（ログには GAS のエラー名と HTTP コードだけ） */
function lw_fetch_secret($config, $cacheDir, $logFile, $tenant) {
    $r = lw_gas_post($config, 'line_channel_secret', ['bridge_token' => (string)$config['gas_bridge_token'], 'tenant_id' => $tenant]);
    $j = $r['json'];
    if (!is_array($j) || empty($j['ok']) || empty($j['channel_secret']) || !is_string($j['channel_secret'])) {
        $err = (is_array($j) && isset($j['error']) && is_string($j['error'])) ? substr($j['error'], 0, 40) : 'no_response';
        lw_log($logFile, 'secret_unavailable tenant=' . $tenant . ' http=' . $r['code'] . ' error=' . $err);
        return null;
    }
    lw_cache_write($cacheDir, $tenant, $j['channel_secret']);
    return $j['channel_secret'];
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') { http_response_code(405); exit; }

// fail-closed: 設定不足なら受信しない
if (!is_array($config) || empty($config['gas_webapp_url']) || empty($config['gas_bridge_token'])) {
    lw_log($logFile, 'rejected: not_configured');
    http_response_code(503);
    exit;
}

// 店舗ID（?t=）
$tenant = isset($_GET['t']) ? (string)$_GET['t'] : '';
if (!preg_match('/^[a-z0-9][a-z0-9_-]{2,29}$/', $tenant)) {
    lw_log($logFile, 'rejected: bad_tenant');
    http_response_code(400);
    exit;
}

// 生のボディと署名ヘッダ（署名は生バイト列に対して計算されるため、json_decode する前の値を使う）
$raw = file_get_contents('php://input');
$sig = isset($_SERVER['HTTP_X_LINE_SIGNATURE']) ? (string)$_SERVER['HTTP_X_LINE_SIGNATURE'] : '';
if ($sig === '' || $raw === false) {
    lw_log($logFile, 'rejected: no_signature tenant=' . $tenant);
    http_response_code(401);
    exit;
}
if (strlen($raw) > 1048576) {
    lw_log($logFile, 'rejected: too_large tenant=' . $tenant);
    http_response_code(413);
    exit;
}

// チャネルシークレット（キャッシュ → GAS）
$fromCache = false;
$fetchedAt = 0;
$cached = lw_cache_read($cacheDir, $tenant);
if ($cached !== null) {
    $secret = $cached['secret'];
    $fetchedAt = $cached['fetched_at'];
    $fromCache = true;
} else {
    $secret = lw_fetch_secret($config, $cacheDir, $logFile, $tenant);
    $fetchedAt = time();
}
if ($secret === null) {
    http_response_code(503);
    exit;
}

// 署名検証（base64( HMAC-SHA256( 生ボディ, チャネルシークレット ) ) を定数時間比較）
$expected = base64_encode(hash_hmac('sha256', $raw, $secret, true));
$valid = hash_equals($expected, $sig);

if (!$valid && $fromCache && (time() - $fetchedAt) >= 30) {
    // シークレット更新直後の可能性: キャッシュを捨てて GAS から1回だけ取り直して再検証
    lw_cache_drop($cacheDir, $tenant);
    $secret = lw_fetch_secret($config, $cacheDir, $logFile, $tenant);
    if ($secret === null) {
        http_response_code(503);
        exit;
    }
    $expected = base64_encode(hash_hmac('sha256', $raw, $secret, true));
    $valid = hash_equals($expected, $sig);
}

if (!$valid) {
    lw_log($logFile, 'rejected: bad_signature tenant=' . $tenant);
    http_response_code(401);
    exit;
}

// 署名OK: 即 200（空ボディ）を返して接続を閉じ、転送は応答後に行う
ignore_user_abort(true);
http_response_code(200);
header('Content-Length: 0');
header('Connection: close');
if (function_exists('fastcgi_finish_request')) {
    fastcgi_finish_request();
} else {
    @ob_flush(); @flush();
}

$body = json_decode($raw, true);
$events = (is_array($body) && isset($body['events']) && is_array($body['events'])) ? $body['events'] : [];
$destination = (is_array($body) && isset($body['destination']) && is_string($body['destination'])) ? $body['destination'] : '';
if (count($events) === 0) { exit; }   // LINE Developers の「検証」ボタン等。転送するものが無い

$r = lw_gas_post($config, 'line_webhook', [
    'bridge_token' => (string)$config['gas_bridge_token'],
    'tenant_id'    => $tenant,
    'destination'  => $destination,
    'events'       => $events,
]);
if (!is_array($r['json']) || empty($r['json']['ok'])) {
    // 応答済みのため LINE の再送は来ない。件数と HTTP コードと GAS のエラー名だけ残す（ボディ・署名・シークレットは書かない）
    $gerr = (is_array($r['json']) && isset($r['json']['error']) && is_string($r['json']['error'])) ? substr($r['json']['error'], 0, 40) : 'no_response';
    lw_log($logFile, 'forward_failed tenant=' . $tenant . ' events=' . count($events) . ' http=' . $r['code'] . ' error=' . $gerr);
}
