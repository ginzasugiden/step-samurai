# step-samurai（ステップ侍）— 開発・運用ルール（CLAUDE.md）

GAS（`gas/src/*.gs`, clasp）＋ 管理画面（`webui/`）＋ SMTP ブリッジ（`bridge/`）。テナントごとの Google スプレッドシートを DB として使う。

## コマンド
```bash
for f in tests/*.js; do node $f; done        # ユニットテスト（Node の vm で GAS をモック）
cd gas && clasp push -u ginzasugiden -f       # コード反映（GAS エディタ・時間トリガー分）
cd gas && clasp deploy -u ginzasugiden -i AKfycbwYsGkYmSfstE4Ay_mrvlZa1qHv5ImZe1EUtC8oXGpFRwZ67vJSC8vL4BQySoomPqI_7w -d "<説明>"   # 管理画面/WebApp へ反映（既存デプロイの新バージョン）
```
- `-i` 無しの `clasp deploy` は禁止（URL が変わり管理画面が壊れる）。`gas/src/appsscript.json` の `webapp` セクションを消さない。
- clasp は名前付きユーザー `-u ginzasugiden`（ginzasugiden@gmail.com）を明示する。git identity は `--local` で `ginzasugiden / 251701158+ginzasugiden@users.noreply.github.com`。
- 詳細なリリース手順・ロールバックは `docs/GO_LIVE.md` (9)。

## 安全設計（守ること）
- テナント用アクションは `verifyTenantToken_` で解決した tenant_id 以外に触れない。例外は `{ok:false,error:'...'}` の安全な文字列のみ返す。
- 送信系は fail-closed（`DRY_RUN` / `settings.dry_run` / `review_thanks_since` 未設定なら送らない）。本番テナント tokyoflower の settings を勝手に変えない。
- テナントシートの既存列は削除・並び替えしない。列追加は末尾に追記のみ（`ensureAnalyticsColumns_` / `ensureReviewIngestColumns_` のパターン）。行の構築はヘッダ名基準（`buildOrderRow_`）。
- 楽天への書き込み系 API は呼ばない。

## 運用メモ

### レビュー取得経路（2026-09-12〜）
1. **ECOS Chrome 拡張**（ECDashboard `extension/`, 0.4.0〜）が 21:00 JST の定期同期の最後に RMS「レビューチェックツール」の CSV
   （`https://review.rms.rakuten.co.jp/search/csv/?sy..ei&ev=0&tc=0&kw=&ao=A&st=1`, Shift_JIS）をログイン済みタブから取得し、
   ECOS `POST /api/ingest/reviews` へ 500 件バッチで送る（初回 2003〜全件、以降は直近 14 日）。
2. **ECOS** が `reviews` テーブルへ冪等 upsert し、`review_order_matches` ビューで受注と突合、バッチごとに本 GAS の WebApp へ転送する。
3. **GAS `doPost action=ingest_reviews`**（`gas/src/reviews_ingest.gs`）が reviews タブへ `review_id`（レビュー詳細URL）キーで冪等 upsert し、
   `matched` 列（orders タブとの注文番号突合）と `orders.review_linked` を更新する。以後は毎時の `runHourlyFollowPipeline` →
   `sendPendingReviewThanks` が従来どおり拾う（新規トリガー不要）。
4. 従来の管理画面「レビューCSVの取込」（`reviews_import.gs`）はそのまま併存（手動の補完経路）。

### API キーの置き場
- GAS 側: Script Properties `REVIEW_INGEST_KEY__<tenant_id>`（例 `REVIEW_INGEST_KEY__tokyoflower`）。平文を `hash_equals_` で照合（`ADMIN_TOKEN` と同方式）。
  シート・ログ・レポート・チャットに値を出さない。ローテーションは値を差し替えるだけ（ECOS 側も同時に更新）。
- ECOS 側: `workspace_credentials` の `STEP_SAMURAI_REVIEW_INGEST_KEY`（AES-256-GCM）、URL とテナント ID は `workspaces.settings.reviewForward`。
  管理画面 `/m/rakuten-review?tab=orders` の「転送設定」から登録する。
- 受信は `settings.review_ingest_enabled = 'true'` のテナントのみ（既定 false・fail-closed。`ensureReviewIngestSettingsTokyoflower()` で行を追加できる）。

### 削除フラグ運用
- 楽天側で消えたレビューは ECOS が同期範囲内で観測できなくなった時点で `deleted_at` を立て、GAS へ `deleted:true` で転送する。
  reviews タブでも `deleted_at` に日時が入るだけで**行は消さない**。`collectReviewsByOrder_` は `deleted_at` 有りを除外する（お礼メールを送らない）。
- 再度観測されたら `deleted:false` で上書きされ `deleted_at` が空に戻る（復活）。

### ロールバック手順（レビュー Webhook）
1. 受信停止だけなら `settings.review_ingest_enabled` を `false` に戻す（ECOS 側の転送は失敗ログとして残るのみ）。
2. コードを戻す: `git checkout 3d052f86aa274503965cdc4dc5d5f764334c719e -- gas/src` → `clasp push -u ginzasugiden -f` → 上記 `clasp deploy -i ...`（または同じ `-i` に旧バージョン番号 @9 を指定）。
3. シート: 複製 `step-samurai_backup_20260912`（ID `1USf3yiQ6asaMP5_yPg2omlSADzapMDYemQSIYIfcs7s`）から reviews タブを戻す。追加列（`review_type`〜`matched`）は残しても既存処理に影響しない。

### 確認用の GAS エディタ関数
- `previewReviewIngestStatusTokyoflower()` — 設定・キー登録有無・reviews 行数・matched/unmatched（読み取りのみ）
- `dryRunReviewThanksTokyoflower()` — お礼メールの対象一覧を送らずにログ出力
- `ensureReviewIngestSettingsTokyoflower()` — settings に不足キー（`review_ingest_enabled` 等）を追記

### 拡張機能経由のレビュー取込（外部店舗向け・2026-10-24〜）
- 店舗配布用 Chrome 拡張（`extension/`、v1.0.0）→ GAS `doPost action=ext_ingest_reviews`（ECOS は経由しない）。送るのは review_type / review_id(詳細URL) / rating / posted_at / order_number の5項目だけ。
- 認証: 管理画面のテナント詳細「操作」タブで発行する専用トークン（`tenant_auth` の `kind='ext_review'`、ハッシュのみ保存、テナントにつき有効1つ）。`verifyTenantToken_` / `revokeTenantToken_` は ext_review を扱わない（管理画面 API には使えない）。
- 受信: status が active/setup かつ課金OKのみ。`dry_run=true` は書かない。`review_ingest_enabled` は不要（ECOS 経路専用）。
- 入力検証: `review_id` は `https://review.rakuten.co.jp/` 配下のみ。トークン照合は有効/失効 ext_review のハッシュ一覧（平文なし）を CacheService に 60 秒載せて行い（ミス時のみシートを読む。発行・失効でキャッシュ破棄＝失効は即時）、無効トークン（不明・失効・形式不正）が 600 秒で 30 回に達すると 600 秒間 `busy` で拒否する。**照合に成功した正規トークンは制限中でも通る**（制限中の無効分は数え増さず `busy`）。日別件数は Script Properties `EXT_AUTHFAIL__<日付>` に積み、日次 `checkExtAuthFailures_` が ADMIN_EMAIL へ件数のみ通知。
- 日次 `checkExtStale_`: active で受信実績があり最終受信から3日超のテナントを ADMIN_EMAIL へ通知（1日1回）。
- 解約: 23日目のリマインドで purge と、続けて管理画面「最終削除」（`final_delete_tenant`）で PURGED_ シートと複製をゴミ箱へ移す（tenant_id 再入力）。
- 配布 zip: `node tools/build-extension.js`（`dist/` は git 管理外）。ストア申請文書は `docs/store/`。規約は v1.1（`TERMS_VERSION` は `gas/src/onboarding.gs` と `webui/onboard.js` を同時に更新）。
- 疎通確認用テナント（`gas/src/exttest.gs`）: GAS エディタで `setupExtTestTenant()` を実行すると tenant_id=`exttest`（status=setup・dry_run=true・認証情報なし・billing は manual/active）を作り、レビュー取込トークンを実行ログに**1回だけ**出す（2回目は再表示せず「既に存在」。再発行は管理画面で失効→再発行）。
- 撤去は `teardownExtTestTenant()`（引数なし・exttest 固定）。トークン失効→disabled→purge→最終削除を一度に行う。拡張機能の試験は exttest のトークンで行い、終わったら必ず撤去する。

### セキュリティ対策（2026-11-03〜）
- 数式インジェクション: 店舗外の人・店舗が書ける文字列（レビュー本文・購入者名・設定値・テンプレート・マスター店舗情報など）は `sheetSafeText_`（`tenant.gs`。先頭が = + - @ tab CR なら `'` 付与、文字列のみ対象）を通してから書く。既存行の書き戻し（`toRow` / `buildOrderRow_`）も通す（getValues は `'` 無しで返るため）。新しい書き込み経路を足すときも同様。
- login: tenant_id（正規化・形式外は共通バケット）ごとに 15 分で 10 回失敗 → 15 分拒否（`loginAttempt_`、CacheService）。存在しない tenant_id も同じ扱いで応答は常に `unauthorized`。失敗の日別件数は `LOGIN_FAIL__<日付>`、日次 `checkLoginFailures_` が ADMIN_EMAIL へ通知。正しいパスワードでも制限中は拒否（ロックアウト）。
- 招待コード: 小文字16進40文字（約154bit）。形式外はシートを開く前に拒否。`onboard_check` / `onboard_submit` は無効コード 600 秒で 30 回 → 600 秒拒否（有効コードは通る）。
- 管理機能（`requireAdmin_`＝doPost の ADMIN_ACTIONS_ のみが入口）: 照合失敗が 600 秒で 10 回 → 600 秒、不一致を拒否（応答は常に `unauthorized`）。**正しい ADMIN_TOKEN は制限中でも通る**。比較は定数時間の `hash_equals_`、未設定は常に拒否。日別件数 `ADMIN_AUTHFAIL__<日付>` を日次 `checkAdminAuthFailures_` が通知。
- ADMIN_TOKEN の入れ替え: GAS エディタで `rotateAdminToken`（引数なし）を人が実行 → 実行ログに出る新しい値を**その場で控える**（再表示不可。控え忘れたら再実行）。旧い値は即無効なので、管理画面（開き直して新しい値でログイン）と ADMIN_TOKEN を使う全クライアントが新しい値に設定し直すまで使えない。入れ替え時刻は `ADMIN_TOKEN_ROTATED_AT`（時刻のみ）。管理画面はトークンをメモリにだけ持つ（保存しない）。 初回の入れ替えと管理画面への再ログインは 2026-11-03 に完了済み（実施: とみぃ）。
- 乱数は `Utilities.getUuid()`（UUIDv4・122bit）を使う。ADMIN_TOKEN / REVIEW_INGEST_KEY は人が決める値なので十分長いランダム文字列（32文字以上）にすること。

### Drive スコープ（2026-10-25〜）
- 最終削除（`purge.gs` の `setTrashed`）が権限不足で失敗していたため、`appsscript.json` に `oauthScopes` を明示し `drive` を追加（spreadsheets / script.external_request / script.send_mail / script.scriptapp も併記。明示すると自動検出が無効になるため、使用サービスを増やしたら必ず追記する。回帰テスト: `tests/admin_ui_tests.js`）。
- スコープ追加のため GAS エディタで ginzasugiden による再承認（権限を確認→許可）が必要だった。承認前は毎時トリガー（:42）が失敗しうる。デプロイは既存ID（@21 でスコープ追加。@25＝セキュリティ第3弾、2026-11-03。@29＝★段階別レビューお礼、2026-11-08。以降は下の「機能追加（2026-11-30〜）」）。

### 機能追加（2026-11-30〜）
ロールバックは `docs/ROLLBACK_parity_20261130.md`（PHASE ごとのタグ `backup/pre-phaseN-20261130`）。経緯と判断の根拠は `docs/ops/REPORT_parity_20261130.md`、着手前の監査は `docs/ops/AUDIT_20261130.md`。

**PHASE 0（@30）**
- tokyoflower の暫定例外（段階未保存でも旧 min_rating 方式で送る）は削除済み。**段階設定が未保存の店舗は例外なくレビューお礼を送らない**。旧キー `review_thanks_min_rating` は店舗画面で参考表示のみ（`STORE_READONLY_SETTING_KEYS_`。`migrateTenantTiers_` が区切りへ写すときだけ読む）。
- licenseKey の期限（`license_alerts.gs`）: 期限は `getLicenseExpiresAt_`（rms meta の `license_expires_at` → `expiry` → settings `license_expires_at` → api_key シート）。店舗は settings.html「楽天APIキーの期限」で入力。日次 `runLicenseCheck` → `processLicenseAlerts_` が active 店舗の shop_email へ【要対応】メール（14・7・3日前、当日、超過後は毎日。記録はマスターの `license_alerts` タブ）。店舗画面の帯は `get_license_status`、運営画面の要対応は `list_license_problems`。
- 楽天APIが 401/403 を返すと Script Properties `RMS_AUTH_ERROR_SINCE__<tenant_id>` に時刻を記録し、同じ警告経路に載せる（200 が返るか、キー更新が成功すると消える。テナントシートには書かない）。
- GAS エディタ用 `auditParityStatus()`: テナントごとの status / billing / 拡張の状態 / review_mode / 直近7日の送信数・失敗数を実行ログへ（読み取りのみ・秘密値なし）。
- `tests/apply_tests.js` は vm 内の現在時刻を応募締切前に固定している（実時刻に依存させない）。

**PHASE 1（@31）メール施策**
- 変数 `{{order_history_url}}`（`buildOrderHistoryUrl_`）: 注文月の楽天購入履歴 `https://order.my.rakuten.co.jp/purchase-history/order-list?order_year=YYYY&order_month=MM`。注文日が不明ならトップURL。形式は楽天の公式仕様ではない（根拠は docs/SETTINGS.md）。
- 店舗画面「受注・レビュー一覧」（`list_orders_reviews` / `order_list.gs`）: 注文番号と日付・★・送信日時だけを返す。購入者名・メール・buyer_key は読まない・返さない。CSV はブラウザ側（`webui/orderlist.js`）で作る。
- analytics の `review_program`（月別のフォロー送信数・レビュー件数・投稿率・平均★・★分布・お礼送信数）。投稿率は「同じ月のレビュー件数÷フォロー送信数」で、既存の5分キャッシュに載る。
- 送信除外（フォローメールだけに効く。レビューお礼には効かない）: `exclude_item_codes`（注文の1つ目の商品の管理番号で判定）/ `follow_min_amount` / `follow_repeat_suppress_days`。3つとも空なら従来と同じ対象。
- フォロー2通目・3通目（`follow_step2_*` `follow_step3_*`、sends の type は `follow2` `follow3`）: 既定オフ。`follow_steps_since`（初めて有効にした日が自動で入る）より前に発送した注文には送らない＝未設定なら一切送らない。レビュー済みの注文には送らない。前の通から24時間は次の通を送らない。上限 `max_sends_per_run` は1〜3通目の合計。
- 同梱チラシ `webui/flyer.html`: QR は自前実装 `webui/lib/qr.js`（外部ライブラリ・CDN なし）。変更したら `node tools/qr_verify.js <出力先>` で OpenCV の復号確認をする（Python の cv2 が必要）。
- 資料（.md）にバッククォートを含む文を足すときは Edit / Write ツールを使う（シェル経由だとコード表記が消える）。

**PHASE 2（@32）クーポンの自動発行**（実発行は未実施。人が `runCouponIssueTestTokyoflower` で確認するまで本番で有効にしない）
- 楽天への書き込み API の例外はこの1本だけ: `coupon_issue.gs` の `issueReviewCoupon_`（`POST /es/1.0/coupon/issue`）。条件は settings `coupon_api_enabled` が厳密に `true`（運営だけが変えられる・既定 false）＋課金OK＋その★段階の `tier{N}_coupon_mode` が `api`＋dry_run でない。条件を満たさない店舗の送信経路・対象・文面は従来と同じ（テストで固定）。
- リクエスト形式は `buildCouponIssueXml_` の variant `standard`（multiRankCond 0 / combineFlag 0 / displayFlag 0、最低金額は otherConditions の RS003）。公式ドキュメント（R-Login 必須）は未確認で、公開実装2つ（JakeJP/Rakuten.RMS.Api、bububa/rakuten-go）と照合した形。既定の variant は `legacy` のまま（旧経路を変えない）。
- 発行はお礼メール送信の直前に1注文1枚（発行上限1・開始は現在+65分）。冪等キー `tenant|注文番号|段階` をテナントシートの `coupon_issues` タブに記録し、発行済みなら再利用する。
- 発行失敗: お礼メールは送らず sends に `send_failed: coupon_issue_failed` を記録（自動では再試行しない）。運営画面の要対応「クーポン発行に失敗した注文」（`list_coupon_problems`）から再試行（`retry_coupon_issue`）。**再試行の前に RMS のクーポン管理で実際に発行されていないか確認する**（応答だけ失敗した場合の二重発行を避ける）。
- 自動発行の保存には規約 v1.4 以上の同意が必要（`TOS_COUPON_API_VERSION_`）。
**PHASE 3（@33）配送完了を起点にしたフォロー**（調査と判断は `docs/TRACKING.md`）
- 配送会社（ヤマト・佐川・日本郵便）への問い合わせは実装していない。3社とも契約なしで使える公式の追跡 API を確認できなかったため、`tracking.gs` の `TRACKING_PROVIDERS_` は全社 `available:false` で、外部通信は発生しない。Web の問い合わせ画面を自動取得するコードは足さない。
- orders タブ末尾に `carrier` / `tracking_number` / `est_delivery_date` / `delivered_at` を追加（`ensureTrackingColumns_`）。届け先の都道府県は到着推定日（発送日＋`estimateLeadDays_` の目安日数）の計算にだけ使い、保存しない。発送元は settings `ship_from_prefecture`（未設定は一律2日）。
- settings `follow_trigger`: 空 / `ship`＝発送日が起点（従来と同じ。テストで固定）、`delivered`＝`delivered_at` → `est_delivery_date` → 発送日+2日 の順で起点にする（`followBaseDate_`。フォロー1〜3通目に共通）。go_live_date と follow_steps_since の判定は発送日のまま。
- 既知の点: 数字だけの送り状番号は Sheets が数値に変換して先頭の 0 が落ちることがある（現状は問い合わせに使っていないので実害なし。API をつなぐときに対処する）。

**PHASE 4（@34）LINE 機能**（実機での確認は未実施。LINE Developers の設定・Webhook の配置・スマホでの連携テストは人の作業）
- 方式: 店舗が自分の LINE公式アカウントの Messaging API を登録する（`line.gs`）。チャネルアクセストークン・チャネルシークレットは `tenant_secrets` の `kind='line'` に暗号化保存し、画面・ログ・応答に出さない。「LINE通知メッセージ」（電話番号あて）は作っていない。
- ゲート: settings `line_enabled` が厳密に `true` の店舗だけ。それ以外の店舗では LINE の処理（復号・`line_*` タブの作成と読み書き・api.line.me への通信・連携コードの発行）が一切走らず、メールの経路・対象・文面も従来と同じ（テストで固定）。有効化には秘密の登録と規約 v1.4 への同意が必要。送信は push のみで、dry_run・課金NG・ブロック済みのユーザーには送らない。
- Webhook: `lolipop/line_webhook.php?t=<tenant_id>` が `X-Line-Signature` を検証して GAS の `action=line_webhook` へ転送する。チャネルシークレットは `action=line_channel_secret`（BRIDGE_TOKEN 認証。シークレットを返す唯一の経路）で取得し、PHP 側に 600 秒キャッシュ。BRIDGE_TOKEN は fincode の Webhook と共用。照合失敗が 600 秒で 10 回 → 600 秒拒否（正しい値は通る）。**この PC には PHP が無く、PHP は実行確認していない。**
- Script Properties `LINE_WEBHOOK_BASE_URL`（ロリポップの設置先。例 `https://example.jp/step-samurai`）を登録すると、店舗の設定画面に Webhook URL が表示される。
- 連携: フォローメールの `{{line_link_url}}`（`https://line.me/R/oaMessage/<ベーシックID>/?連携コード:<32桁>`）→ 購入者が送信 → `line_codes` で注文を解決 → `line_links` に保存。コードは注文ごとに1つ・30日有効・1回限り・そのテナントのタブだけを見る。無効なコードの試行はユーザーごとに 600 秒で 10 回まで。LINE が無効の店舗では変数の行ごと消える。
- 保存するのは LINE のユーザーIDと注文番号だけ（表示名・アイコンは取得しない。buyer_key は `line_*` タブに書かない）。
- 自動送信: 友だち追加のあいさつ（1人1回）／フォローLINE（`line_follow_mode`: `both`＝メールの後に LINE、`line_only`＝連携済みの人には LINE だけ。LINE が失敗したらメールに切り替え）／お礼LINE（`line_thanks_enabled`。お礼メールの送信成功後に1回）。送信記録は `line_sends`、月の送信数は店舗画面に表示。
- 規約は v1.4（`TERMS_VERSION` は `gas/src/onboarding.gs`・`webui/onboard.js`・`webui/storecommon.js` を同時に更新）。既存店舗に再同意は強制せず、LINE の有効化とクーポン自動発行の保存のときだけ v1.4 への同意を求める。

**小修正（@35、2026-11-30）**（戻すときのタグは `backup/pre-fix-20261130b`。対象は `gas/src` `terms.html` `guide.html` `docs/store`）
- sync_alerts の【要対応】メール: 店舗宛ては問題発生（`ext_problem_since`）から 14 日まで（`SYNC_ALERT_STORE_MAX_DAYS_`。14日ちょうどは送る）。14 日を過ぎたら店舗宛ては送らず、運営（ADMIN_EMAIL）へ 7 日ごとに1通だけ（`SYNC_ALERT_ADMIN_INTERVAL_DAYS_`、段階名 `admin_week:<k>`、判定は `planSyncAlert_`）。運営画面の要対応一覧には出し続ける（`store_mail_stopped`）。status が active 以外、または有効な ext_review トークンが無い店舗には店舗宛ても運営宛ても送らない。取り込みが成功すればリセット。週1回の運営宛てを止めるには、トークンを失効するか店舗を active 以外にする。
- 拡張の自動同期の説明は「Chrome が起動していて楽天 RMS にログインしている間、3時間ごと。手動でも実行できる」に統一（v1.1.0 の実装＝`extension/lib/config.js` の `AUTO_SYNC_MINUTES: 180`。規約 第5条の2・ガイド・ストア資料・メール文例）。規約の版は 1.4 のまま。`extension/options.html` の権限説明の修正は次回の拡張リリースで反映される（公開中の 1.1.0 の画面は古い文言のまま）。

**モニター応募の締切延長（@36、2026-11-30）**（戻すときのタグは `backup/pre-apply-deadline-20261130`）
- 締切は 2026-12-21（JST 23:59:59 まで受付）。日付を持つ場所は3つで、変えるときは同時に直す: `gas/src/apply.gs` の `MONITOR_APPLY_DEADLINE_MS_`（GAS の `clasp deploy` が必要）、`apply.html` の `data-deadline` と表示、LP `index.html` の `data-deadline`（2か所）と表示。3つの日付が一致していることは `tests/apply_tests.js` が確認する。
- 本番の受付へテスト応募を送らない（applications タブに実データが入り、運営に通知が飛ぶ）。疎通の確認は Turnstile トークンなしの `monitor_apply`（`not_ready` か `verify_failed` で返り、シートへ書く前に終わる）で行う。

- テスト発行: GAS エディタで `dryRunCouponIssueTestTokyoflower`（送らずに XML を確認）→ `runCouponIssueTestTokyoflower`（定額100円・1枚・2日間を1回だけ発行。`coupon_api_enabled` は見ない・変えない）。発行したテスト用クーポンは RMS で削除する。

**sync_alerts の誤検知修正（2026-12-25）**（戻すときのタグは `backup/pre-ext-alert-20261225`）
- Sheets は `'yyyy-MM-dd HH:mm:ss'` の文字列を Date に自動変換する。settings の日時キーは `SETTING_DATETIME_KEYS_`（`config.gs`）に入れないと `'yyyy-MM-dd'` に切り詰められ、`parseJstMs_` が NaN になる（これで取込が正常でも「一度も動いていない」と通知し、本当の停止の警告は出なかった）。日時を保存するキーを足すときは必ず追加する。他のタブの日時も Date で返る前提で読む。
- 起点（`ext_problem_since`）より後に取り込みが成功していれば起点を決め直す。settings に最終成功が無ければ `tenant_auth` の `last_used_at` を使う。
- 診断: GAS エディタで `diagExtAlertTokyoflower()`（読み取り専用。A=誤検知／B=停止）。回帰テストは `tests/ext_alert_tests.js`（文字列を Date に変換するモック）。
