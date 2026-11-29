# ロールバック手順（2026-11-30 機能追加 PHASE 0〜5）

各 PHASE の着手前に `backup/pre-phaseN-20261130` のタグを打ってある。戻すときは **戻したい PHASE のタグ**を使う（PHASE 2 を戻すと PHASE 3 以降も一緒に戻る）。

## 共通の手順

```bash
cd X:\projects\step-samurai
git checkout backup/pre-phaseN-20261130 -- gas/src webui extension lolipop
cd gas
clasp push -u ginzasugiden -f
clasp deploy -u ginzasugiden -i AKfycbwYsGkYmSfstE4Ay_mrvlZa1qHv5ImZe1EUtC8oXGpFRwZ67vJSC8vL4BQySoomPqI_7w -d "rollback to pre-phaseN"
```

- `-i` なしの `clasp deploy` は使わない（URL が変わり管理画面が壊れる）。
- 画面（webui）は GitHub Pages なので、戻したファイルをコミットして push すると反映される。
- シートは列・タブ・設定キーの「追加」だけなので戻さなくてよい（古いコードは追加分を読まない）。
- 新機能はすべて設定キーが既定オフ。コードを戻さずに止めたいだけなら、該当キーを空または `false` にする（各 PHASE の「設定だけで止める」を参照）。

## PHASE 0（現状監査・暫定例外の削除・licenseKey 期限）

タグ: `backup/pre-phase0-20261130`

- 追加されたもの: マスターの `license_alerts` タブ、Script Properties `RMS_AUTH_ERROR_SINCE__<tenant_id>`（楽天 API の認証エラーが起きたときだけ）、`tenant_secrets` の rms 行の meta `license_expires_at`、settings キー `license_expires_at`（旧方式の店舗だけ）。いずれも残して問題ない。
- tokyoflower 暫定例外（段階設定が未保存でも旧方式で送る）を削除した。戻すと例外が復活する。
  - 例外を戻さずにレビューお礼を再開する方法: GAS エディタで `migrateTokyoflowerTiers` を実行する（今の送信対象を変えずに段階設定へ移す。冪等）。
- 設定だけで止める: 店舗宛ての licenseKey 警告メールは、期限日（メール設定画面「楽天APIキーの期限」）を空にすると期限系は止まる。認証エラー系は Script Properties の `RMS_AUTH_ERROR_SINCE__<tenant_id>` を削除すると止まる（認証が直れば自動で消える）。

## PHASE 1（メール施策の同等化）

タグ: `backup/pre-phase1-20261130`

- 追加されたもの: settings キー（`exclude_item_codes` / `follow_min_amount` / `follow_repeat_suppress_days` / `follow_step2_*` / `follow_step3_*` / `follow_steps_since`）、sends の type `follow2` `follow3`、画面 `webui/flyer.html` `webui/orderlist.js` `webui/lib/qr.js`。列の追加は無い。
- 設定だけで止める:
  - 2通目・3通目: メール設定画面のフォローメールで「2通目を送る」「3通目を送る」のチェックを外して保存（＝`follow_step2_enabled` を false）。運営が止めるなら `follow_steps_since` を空にする（空の間は2通目以降を一切送らない）。
  - 送信除外: 3つの欄を空にして保存すると従来と同じ対象に戻る。
  - `{{order_history_url}}`: 文面から変数を消す。古いコードに戻した場合、文面に残った `{{order_history_url}}` はそのまま文字として送られるので、**コードを戻す前に文面から消すこと**。
- コードを戻した後も、sends に残った `follow2` / `follow3` の行は古いコードでは無視される（1通目の重複判定は type が `follow` の行だけを見る）。

## PHASE 2（クーポンの自動発行）

タグ: `backup/pre-phase2-20261130`

- 追加されたもの: settings キー `coupon_api_enabled`（既定 false）と `tier{N}_coupon_mode` ほか、テナントシートの `coupon_issues` タブ（自動発行を使ったときだけ作られる）。列の追加は無い。
- **設定だけで止める（最優先）: `coupon_api_enabled` を `false` に戻す。** その時点から発行 API は一切呼ばれず、自動発行にしていた段階も登録済みのクーポンURL（空ならクーポン行なし）でお礼メールが送られる。
- コードを戻す前に確認すること:
  - sends に `send_failed: coupon_issue_failed` の行があると、その注文のお礼メールは古いコードでも「送信済み」と見なされて送られない。送りたい場合は、その行の result を `error: …` で始まる文字に書き換える。
  - すでに発行したクーポンは楽天側に残る。不要なら RMS のクーポン管理で削除する（`coupon_issues` タブにクーポンコードの一覧がある）。
- `buildCouponIssueXml_` の既定の形式（`legacy`）は変えていないので、旧経路（`runCouponTestTokyoflower` など）は戻さなくても以前と同じ。

## PHASE 3（配送完了を起点にしたフォロー）

タグ: `backup/pre-phase3-20261130`

- 追加されたもの: orders タブ末尾の列 `carrier` / `tracking_number` / `est_delivery_date` / `delivered_at`（毎時の受注取得で自動追加）、settings キー `follow_trigger` / `ship_from_prefecture`。
- **設定だけで止める: `follow_trigger` を空または `ship` に戻す**（メール設定画面のフォローメールで「発送日から」を選んで保存）。その時点から送信日の計算は従来と同じになる。
- コードを戻した場合、追加した4列は古いコードでも値が保持される（`buildOrderRow_` はヘッダに無い列以外を触らず、扱わない列の既存値を残す）。列は消さなくてよい。
- 配送会社への通信は実装していないので、止めるべき外部通信は無い。

## PHASE 4（LINE 機能）

タグ: `backup/pre-phase4-20261130`

- 追加されたもの: settings キー `line_enabled`（既定 false）ほか `line_*`、`tenant_secrets` の `kind='line'` の行、テナントシートの `line_codes` / `line_links` / `line_users` / `line_sends` タブ（LINE を有効にした店舗で必要になったときだけ作られる）、`lolipop/line_webhook.php`（サーバへの配置は人の作業）、規約 v1.4（`TERMS_VERSION`）。
- **設定だけで止める（最優先）: その店舗の `line_enabled` を `false` に戻す。** その時点から LINE への送信・連携コードの発行・Webhook の受け付け・シークレットの復号は一切行われず、フォローメール・レビューお礼は従来どおりメールだけになる。文面の `{{line_link_url}}` の行は自動で消える。
- 全店舗の Webhook を止める: ロリポップから `line_webhook.php` を削除する（または Script Properties の `BRIDGE_TOKEN` を外す。ただし `BRIDGE_TOKEN` は fincode の Webhook と共用なので、外すと課金の通知も止まる）。
- コードを戻す前に確認すること:
  - 文面に `{{line_link_url}}` を書いた店舗があると、古いコードではその文字がそのまま送られる。**コードを戻す前に文面から消すこと。**
  - 「連携済みの人には LINE のみ」で送った分は、sends に type `follow`・template_id `line_follow` で記録されている。古いコードでも「送信済み」と判定されるので、メールが重ねて送られることはない。
  - 規約の版を 1.3 に戻す場合は `terms.html`・`gas/src/onboarding.gs`・`webui/onboard.js`・`webui/storecommon.js` を同時に戻す。v1.4 に同意済みの記録（billing_events）は残しておいてよい。
- LINE のチャネルアクセストークンを無効にしたい場合は、LINE Developers 側でトークンを再発行する（ステップ侍側の登録は `tenant_secrets` の `kind='line'` の行。店舗の解約時の削除処理で一緒に消える）。
