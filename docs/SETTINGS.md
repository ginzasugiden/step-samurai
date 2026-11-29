# step-samurai 設定台帳（2026-07-06 時点のコード読解に基づく）

> **⚠️ 注記（2026-07-10追記）**：本ドキュメントは2026-07-06時点のコードに基づいており、**2026-07-10時点のコードとは乖離があります**（例：クーポンルール・フォロー日数はScript Propertiesではなくテナントごとの`settings`シート管理に変更済み。GO_LIVE_DATE判定にはJSTタイムゾーン補正が追加済み）。最新の実装状況は `docs/SYSTEM_REPORT_2026-07-10.md` を参照。本ドキュメントの全面更新は本番GO後に実施予定。

## 0. 重要な注意（実値の取得について）

Script Properties の**実際の値**は Apps Script のプロパティストアに保存されており、コードの静的読解や `clasp pull` では取得できない（Apps Script APIに実行系エンドポイントは無く、コード実行かGASエディタのUIでしか読めない）。本ドキュメントは「コード上どのキーが参照され、それぞれ何に使われるか」を全て洗い出したものであり、**現在値の列は未確認（要確認）としている**。

実値を確認する場合は、GASエディタで対象プロジェクトを開き、左メニューの歯車アイコン「プロジェクトの設定」→「スクリプト プロパティ」を見る（**読み取り専用の操作で、コード変更・送信・pushとは無関係**）。

## 1. Script Properties 一覧

| キー | 意味 | 現在値 | 変えるとどうなるか | 本番推奨値 |
|---|---|---|---|---|
| `DRY_RUN`（main.gs:92） | `'true'`の間、クーポン発行(runPipeline経由)とフォローメール送信(sendFollowMail/sendCouponMail)を実行せずログ出力のみにする安全弁 | **要確認**（GASエディタで確認可） | `'true'`→実際の発行・送信が全て止まる。`'false'`または未設定→実送信が有効になる。ただし`testIssueOneCoupon`と`testPipelineTokyoflower`の**クーポン発行自体はこの値を見ないため無効化できない**点に注意 | 実送信テスト完了までは **`'true'`**。本番運用開始後にのみ `'false'` |
| `GO_LIVE_DATE`（main.gs:98） | この日付より前に発送された注文をフォローメール・クーポンの対象から除外する日付ガード。`YYYY-MM-DD`形式。未設定・不正値の場合は`null`が返り**該当テナントの対象が全件スキップ**されるfail-closed設計 | ユーザー申告値: `2026-06-30`（本セッション内での申告。GASエディタでの直接確認はしていない） | 過去日にするほど対象が増える（未処理の古い注文にも遡って送信される）。未設定にすると全スキップ（安全側） | 実際にサービス開始した日、またはそれ以降の日付 |
| `BRIDGE_URL`（mailer.gs:10） | メール送信を委譲する外部SMTPブリッジ（あんしんメルアドSMTPブリッジ、ロリポップ側 `smtp_bridge.php`）のURL | **要確認（秘匿情報ではないがURL自体は伏せる）** | 誤ったURLだと送信時に例外（`BRIDGE_URL/BRIDGE_SECRET未設定`または通信エラー）になりメール未送信のまま`sends`に`error:`記録 | 本番のロリポップ側エンドポイント |
| `BRIDGE_SECRET`（mailer.gs:11） | ブリッジへのリクエストに付与する認証トークン（`X-Bridge-Token`ヘッダ） | `****`（秘匿） | 値が不一致だとブリッジ側で拒否され送信失敗 | ロリポップ側`config.php`と一致する値 |
| `TEST_MAIL_TO`（mailer.gs:229） | 設定されている間、フォロー/クーポンメールの実際の宛先を**強制的にこのアドレスへ差し替える**（本番顧客には届かない） | **要確認** | 設定されていると、DRY_RUN=falseでも顧客には届かずこのアドレスにのみ届く。空/未設定で本来の顧客アドレスへ送信 | 本番運用時は**未設定または空**にする（設定されたままだと実際の顧客に届かない） |
| `ADMIN_EMAIL`（main.gs:84, report.gs:6） | パイプラインエラー通知・月次レポートの送信先 | **要確認** | 未設定だと月次レポートは送信されず、エラー通知も飛ばない | 運用担当者の実メールアドレス |
| `ADMIN_TOKEN`（auth.gs:22） | webapp.gsの`doPost`管理系アクション（テナント作成・トークン発行/失効）を許可する認証トークン | `****`（秘匿） | 漏洩するとWebアプリ経由で誰でもテナント作成等が可能になる | 十分に長いランダム文字列。定期的なローテーション推奨 |
| `TENANT_MASTER_SHEET_ID`（tenant.gs:21） | テナント一覧（`tenants`タブ: tenant_id/shop_name/spreadsheet_id/status/shop_email/cc_email）を持つマスター管理シートのID | **要確認** | 誤ると全テナント処理が失敗（`listActiveTenants`が空またはエラー） | 正しいマスターシートのID固定 |
| `API_KEY_SHEET_ID`（tenant.gs:77） | 楽天RMS認証情報（serviceSecret/licenseKey等）を持つ`api_key`シートのID | **要確認** | 誤るとRMS API呼び出し・クーポン発行が全て失敗 | 正しいシートID固定 |
| `SHOP_SIGNATURE__OVERRIDE`（tenant.gs:130） | 設定されていると、店舗署名を`sname`/`sid`から自動生成する代わりにこの文字列で置き換える | **要確認**（未設定の可能性あり＝自動生成が使われる） | 署名文言を一括で差し替えたい場合に使う任意項目 | 通常は未設定（自動生成に任せる） |
| `COUPON_RULES__<tenantId>`（coupon_engine.gs:44） | 指定テナントのクーポンルールをコード内`COUPON_RULES`定数の代わりにJSON文字列で上書きする拡張ポイント | **要確認**（tokyoflowerでは未設定の可能性が高く、コード内`COUPON_RULES`がそのまま使われていると推測） | 設定するとそのテナントだけ割引額・条件をコード変更なしで変えられる | 現状は店舗ごとの差別化不要のため未設定のままでよい |
| `TOKEN__<uuid>`（auth.gs:5, 7, 14, 18） | Webアプリ用のテナント別アクセストークン（動的に発行・失効されるランタイム状態であり、静的な「設定」ではない） | 発行状況は`issueTenantToken`/`revokeTenantToken`の呼び出し履歴に依存、コードからは不明 | — | — |

## 2. クーポンルール（`getCouponRules_`、coupon_engine.gs:17-50）

定義場所: `gas/src/coupon_engine.gs` 冒頭の `COUPON_RULES` 定数（17〜36行目）。

店舗別に上書きしたい場合は Script Properties の `COUPON_RULES__<tenantId>` にJSON文字列を設定すれば `getCouponRules_` がそちらを優先する（44〜48行目）。tokyoflowerについて、この上書きが現在設定されているかは実値未確認だが、設定されていなければ以下の共通ルールがそのまま使われる。

| rule_id | 説明 | purchase_count範囲 | レビュー必須 | クーポン名 | 割引額 |
|---|---|---|---|---|---|
| `first_purchase` | 初回購入特典 | 1〜1 | 必須 | 初回ご購入ありがとうクーポン | 300円OFF |
| `repeat_purchase` | リピート特典（2回目以降） | 2〜9999 | 必須 | リピーター感謝クーポン | 300円OFF |

`first_purchase`の全パラメータ（coupon_engine.gs:19-26）:
- `rule_id`: `'first_purchase'`
- `purchase_count_min`: 1
- `purchase_count_max`: 1
- `requires_review`: true
- `coupon_name`: `'初回ご購入ありがとうクーポン'`
- `discount`: 300（円、discountType=1固定＝定額値引きとしてrakuten_api.gs:213でAPIに渡される）

補足（楽天API側の固定パラメータ、rakuten_api.gs:203-222）: `issueCount=100`、有効開始=発行時刻+65分、有効期間=開始から30日間、`combineFlag=1`（他クーポン併用可）、`displayFlag=0`（非公開クーポン＝URL経由のみ取得可）。

## 3. フォローメール条件の所在（コード上の行番号）

判定ロジックは2箇所に**重複して実装**されている（同一条件だが別関数）:

1. `mailer.gs` の `sendPendingMails`（165〜203行目）— `runFollowMailsOnly`/`runPipeline`から呼ばれる実行系
   - status除外: 181行目 `if (row[idx('status')] === 'cancelled') return;`
   - 発送日必須: 182〜183行目
   - GO_LIVE_DATEガード: 184行目 `if (new Date(shipDate) < goLiveDate) return;`
   - 5日経過判定: 186〜187行目 `diffDays = Math.floor((now - new Date(shipDate)) / 86400000); if (diffDays < 5) return;`
   - 未送信チェック: `alreadySent_`関数（206〜211行目）、`sendFollowMail`内48行目で呼び出し

2. `coupon_engine.gs` の `evaluateCoupons`（84〜123行目）— クーポン判定用に同種の条件を再実装（101〜107行目）。フォローメールとは独立したロジックだが、GO_LIVE_DATE・5日経過の考え方は同じ

いずれも `getGoLiveDate_()`（main.gs:97-103）と `isDryRun_()`（main.gs:91-93）を共通で参照している。

## 4. まとめ表: どこで何を変えられるか

| 変更したいこと | 変更箇所 | pushの要否 |
|---|---|---|
| フォローメール送信を止める/再開する | Script Properties `DRY_RUN` | 不要（プロパティ変更のみ） |
| 対象期間の開始日を変える | Script Properties `GO_LIVE_DATE` | 不要 |
| 何日後にフォローメールを送るか（現在5日固定） | `mailer.gs:187`, `coupon_engine.gs:107` のマジックナンバー`5` | 必要（コード変更） |
| クーポン割引額・条件 | `coupon_engine.gs`の`COUPON_RULES`、または`COUPON_RULES__<tenantId>`プロパティ | 前者は必要、後者は不要 |

## 5. 購入履歴URL `{{order_history_url}}`（フォロー・レビューお礼の文面で使える変数）

- 形式: `https://order.my.rakuten.co.jp/purchase-history/order-list?order_year=YYYY&order_month=MM`
  - YYYY / MM は **その注文の注文日**（orders.order_date、日本時間）の年と月。月は2桁ゼロ埋め（例: 2026年1月 → `order_month=01`）。
  - 組み立ては `gas/src/mailer.gs` の `buildOrderHistoryUrl_(orderDate)`。フォローメール（1〜3通目）・レビューお礼（★段階別を含む）・プレビュー・テスト送信のすべてで使える。プレビュー・テスト送信は「今日の日付」の年月で作る。
- フォールバック: 注文日が空・不正（実在しない日付など）のときは、購入履歴トップ `https://order.my.rakuten.co.jp/`（`ORDER_HISTORY_TOP_URL_`）を返す。同梱チラシ（`webui/flyer.html`）の QR のリンク先もこのトップ URL。
- 根拠と未確認事項:
  - 楽天の公式仕様書としては**公開されていない**。購入履歴一覧 `/purchase-history/order-list` に `order_year` `order_month` を付けるとその年月の注文だけが表示される、という形式は、他社ツールの公開リリースノート（https://coupon.greenwich.co.jp/functions/9997）にある記載例 `…/purchase-history/order-list?order_year=2022&order_month=01` で確認した。
  - 購入履歴はログインが必要なページのため、**当方では実際の画面遷移を確認できていない**。本番で使う前に、人がスマホ・PC の両方でこの URL を開き、ログイン後に該当の年月の購入履歴が出ることを確認すること。楽天側の仕様変更で動かなくなる可能性もある（その場合は文面から `{{order_history_url}}` を外せばよい）。
- 既定の文面（フォロー1通目・レビューお礼）にはこの変数を入れていない。使いたい店舗が、メール設定画面の「使える変数」から文面に書き足す（未設定の店舗の送信内容・送信日は変わらない）。

## 6. 送信除外とフォローメール2通目・3通目（2026-11 追加。すべて既定オフ）

追加した settings キー（すべて既定は空＝従来どおり。`editable_by_tenant=FALSE`、店舗は `save_store_settings` 経由でだけ書ける。変更は `settings_history` に残る）:

| キー | 内容 |
|---|---|
| `exclude_item_codes` | フォローメールを送らない商品管理番号（カンマ区切り・200件・各1〜64文字の英数字と `-` `_`）。orders.item_code（注文の**1つ目の商品**だけ保存されている）と完全一致（大文字小文字無視） |
| `follow_min_amount` | この金額未満の注文は送らない（0〜9999999）。orders.amount が空・数値でない注文は判定できないので除外しない |
| `follow_repeat_suppress_days` | 同じ buyer_key へ別の注文で直近この日数以内に follow / follow2 / follow3 を送信済みなら、**1通目**を送らない（0〜365） |
| `follow_step{2,3}_enabled` `_days` `_subject` `_body` | 2通目・3通目。日数は発送日から。2通目は「1通目の日数より大きく60以下」、3通目は「2通目より大きく90以下」。3通目は2通目が有効なときだけ有効 |
| `follow_steps_since` | 2通目以降の対象にする発送日の下限。**空なら2通目以降は一切送らない**。店舗が2通目を初めて有効にして保存したとき、空なら今日(JST)が入り、以後は店舗の保存では変わらない |

- 送信除外はフォローメール（1〜3通目）にだけ効き、レビューお礼には効かない。2通目・3通目には商品・金額の除外だけを適用する（再送抑止は1通目にだけ）。キャンセル注文は常に除外（変更不可）。返品・交換は楽天の受注データに状態が無いので、店舗が「除外注文」へ注文番号を登録する。
- 2通目・3通目の送信条件（すべて）: go_live_date 以降の発送・cancelled でない・除外注文でない・商品/金額の除外に当たらない・発送日 ≧ `follow_steps_since`・発送から N 日経過・前の通が送信済み（2通目は type `follow`、3通目は `follow2`）・自分の type（`follow2` / `follow3`）が未送信・その注文にレビューが無い（reviews に削除されていないレビューが無く、orders.review_linked も true でない）。
- sends の記録: type `follow2` / `follow3`、template_id `follow_step2` / `follow_step3`。1〜3通目の合計で `max_sends_per_run` を共有する。`dry_run` 中はログのみ。

## 7. 2026-11-30 以降に追加された settings キーと Script Properties（`gas/src/config.gs` の `TENANT_SETTING_DEFS_` と照合済み）

settings タブに無いキーは `ensureTenantSettingsKeys_` が既定値で追記する。下の settings キーはすべて `editable_by_tenant=FALSE`（汎用の `update_setting` では書けない）。「店舗」と書いたものは、店舗の画面が呼ぶ専用の保存 API（`save_store_settings` / `save_line_settings` / `set_license_expiry`）経由でだけ書き換わる。変更は `settings_history` に残る（licenseKey の期限を除く）。除外・2通目3通目の細かい条件は上の第6節、`{{order_history_url}}` は第5節を参照（ここでは再掲しない）。

### 7-1. レビューお礼の段階（2026-11-08 追加・PHASE 0 で旧方式の例外を撤去）

| キー | 既定値 | 意味 | 誰が変えられるか |
|---|---|---|---|
| `review_tier_count` / `review_tier_b1` / `review_tier_b2` | 空 | 段階の数（1〜3）と★の区切り。**空（未保存）の店舗はレビューお礼を一切送らない** | 店舗（メール設定「レビューお礼」） |
| `tier{1,2,3}_enabled` / `_subject` / `_body` / `_coupon_url` | 空 | 各段階のお礼メールを送るか・件名・本文・クーポンURL（https かつ *.rakuten.co.jp） | 店舗（同上。クーポンURLの保存は規約 v1.3 以上への同意が必要） |
| `review_thanks_min_rating` | `3` | 旧方式の最低評価。**参考表示のみ**。店舗画面では編集不可（`STORE_READONLY_SETTING_KEYS_`）で、送信の判定にも使わない（段階の区切りへ写す移行処理 `migrateTenantTiers_` だけが読む） | 運営のみ |

### 7-2. 楽天APIキー（licenseKey）の期限（PHASE 0）

| キー | 既定値 | 意味 | 誰が変えられるか |
|---|---|---|---|
| `license_expires_at` | 空 | 期限 `yyyy-MM-dd`。`rms` を登録済みの店舗は tenant_secrets の meta（`license_expires_at`）に保存し、この settings は api_key シート運用の旧店舗だけが使う。期限の取得順は meta の `license_expires_at` → meta の `expiry` → この settings → api_key シート | 店舗（メール設定「楽天APIキーの期限」＝`set_license_expiry`。「認証情報」でキーを更新したときも揃える） |

- 日次の `runLicenseCheck` → `processLicenseAlerts_` が、status が active の店舗の `shop_email` へ【要対応】メールを送る。段階は期限の14日前・7日前・3日前・当日、期限を過ぎてからは毎日（範囲で判定するので、トリガーが1日飛んでも次の実行で拾う）。送信記録はマスターの `license_alerts` タブ。期限日を更新すると最初の段階からやり直す。
- 店舗の画面（管理画面・メール設定・店舗分析）の上部の赤い帯は、期限まで14日以内・期限切れ・認証エラーのときに出る（`get_license_status`）。運営の要対応一覧は `list_license_problems`。

### 7-3. 楽天APIの認証エラー（Script Properties。settings キーではない）

| キー | 意味 |
|---|---|
| `RMS_AUTH_ERROR_SINCE__<tenant_id>` | 楽天APIが 401 / 403 を返した最初の時刻。同じ警告（上の帯・メール）に載る。200 が返るか、新しいキーの保存（`updateCredentials_`）で消える。**テナントのシートには書かない**。値は時刻だけで秘密ではない |

### 7-4. フォローメールの日数の起点・発送元（PHASE 3）

| キー | 既定値 | 意味 | 誰が変えられるか |
|---|---|---|---|
| `follow_trigger` | 空 | 空・`ship`＝発送日から数える（従来と同じ）／`delivered`＝お届け完了（`delivered_at` → 到着推定日 → 発送日+2日の順）から数える。1〜3通目に共通。`go_live_date` と `follow_steps_since` の判定は発送日のまま | 店舗（メール設定「フォローメール」の「日数の数え方」） |
| `ship_from_prefecture` | 空 | 発送元の都道府県（47都道府県のいずれか）。到着推定日の計算だけに使う。空＝全国一律の日数（2日）。配送会社への問い合わせは行わない（`docs/TRACKING.md`） | 店舗（同上） |

### 7-5. クーポンの自動発行（PHASE 2。**準備中**。運営が有効化するまで店舗では使えない）

| キー | 既定値 | 意味 | 誰が変えられるか |
|---|---|---|---|
| `coupon_api_enabled` | `false` | 自動発行の運営側の許可。**`true` と厳密一致のときだけ**、`api` 方式の段階で発行する（楽天への書き込み API の唯一の例外）。`false` の間、店舗は「自動で発行する」を選べず、従来の URL 登録だけが動く | **運営のみ**（店舗は変えられない） |
| `tier{1,2,3}_coupon_mode` | 空 | 空・`url`＝URL登録、`api`＝自動発行。`api` への保存には `coupon_api_enabled=true` と規約 v1.4 への同意が必要 | 店舗（メール設定「レビューお礼」。上の条件を満たすときだけ） |
| `tier{1,2,3}_coupon_discount_type` / `_discount_value` / `_valid_days` / `_min_amount` / `_once` | 空 | 割引種別（1=定額 2=定率）・割引値（定額1〜99999円／定率1〜99%）・有効日数（1〜90）・最低購入金額（0〜999999、0=条件なし）・1人1回 | 店舗（同上） |
| `coupon_enabled` | `false` | 従来のルール型クーポン発行（`coupon_engine.gs`）の許可。PHASE 2 の自動発行とは別のキー | 運営のみ |

- 発行の失敗時は、その注文のお礼メールを送らず、運営画面の要対応から再試行する（再試行の前に RMS のクーポン管理で実際に発行されていないか確認する）。

### 7-6. LINE 連携（PHASE 4。**準備中**）

| キー | 既定値 | 意味 | 誰が変えられるか |
|---|---|---|---|
| `line_enabled` | `false` | LINE 連携の有効化。**`true` と厳密一致の店舗だけ** LINE の処理（Webhook 受信・連携コード・LINE 送信・`line_*` タブの作成）が動く。有効化には LINE の秘密（チャネルアクセストークン・チャネルシークレット）の登録と規約 v1.4 への同意が必要 | 店舗（メール設定「LINE」＝`save_line_settings`） |
| `line_follow_mode` | 空 | 空＝LINE では送らない／`both`＝メールと LINE の両方／`line_only`＝連携済みの人には LINE だけ（失敗したらメールに切り替え） | 店舗（同上） |
| `line_follow_text` | 空 | フォロー LINE の文面（1〜1000字） | 店舗（同上） |
| `line_thanks_enabled` / `line_thanks_text` | `false` / 空 | お礼 LINE を送るか・文面（1〜1000字）。お礼メールの送信成功後に1回 | 店舗（同上） |
| `line_greeting_text` | 空 | 友だち追加のあいさつ文（1〜1000字。空ならあいさつを送らない。1人1回） | 店舗（同上） |
| `line_friend_coupon_url` | 空 | 友だち追加クーポンの URL（https かつ *.rakuten.co.jp。あいさつ文の末尾に付く） | 店舗（同上） |

- チャネルアクセストークン・チャネルシークレットは settings ではなく `tenant_secrets` の `kind='line'` に暗号化して保存する。画面・ログ・応答に再表示しない。
- 送信は push のみ。`dry_run`・課金NG・ブロック済みのユーザーには送らない。店舗が設定した LINE 側の料金は店舗の負担。

| Script Properties | 意味 | 誰が変えられるか |
|---|---|---|
| `LINE_WEBHOOK_BASE_URL` | ロリポップの設置先（例 `https://example.jp/step-samurai`。末尾の `/` は除かれる）。登録すると、店舗のメール設定「LINE」に Webhook URL（`<設置先>/line_webhook.php?t=<tenant_id>`）が表示される。未登録・https でない値のときは URL を出さず、画面は「運営にお問い合わせください」と案内する | 運営のみ（GAS エディタの Script Properties。人手） |

### 7-7. 送信除外・フォロー2通目3通目（第6節の再掲なし）

`exclude_item_codes` / `follow_min_amount` / `follow_repeat_suppress_days` / `follow_step{2,3}_enabled` `_days` `_subject` `_body` / `follow_steps_since` はすべて既定が空（＝従来どおり）。店舗がメール設定「送信除外」「フォローメール」から書く（`follow_steps_since` は2通目を初めて有効にして保存したときに自動で入り、以後は店舗の保存では変わらない）。意味と条件は第6節のとおり。
