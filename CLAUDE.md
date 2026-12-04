# CLAUDE.md — 発売通知アプリ（notice-app）

利用者（リポジトリのオーナー）は iPhone で通知を受け取り、外出先からも Claude に「監視対象を追加して」と頼むことがある。
返答は **日本語** で、専門用語はかみくだいて説明する。

## 仕組み

- `products.yml` に監視対象を書く → `monitor.py` が確認 → 変化があれば ntfy 経由で iPhone に通知。
  - **Pushover を試験中（2026-12-04〜）**：ntfy で通知が届かないことがあるため、`mac/config.env` に `PUSHOVER_USER`・`PUSHOVER_TOKEN` があれば ntfy と Pushover の両方に送る（`bash mac/notice.sh pushover-setup` で設定）。Pushover はリンクのボタンが 1 つだけなので、2 つ目以降のリンクは本文の下に並ぶ。どちらが確実に届くか比べて、ntfy をやめるかは利用者が決める。
    **2026-12-04 から Mac の通知は Pushover だけ**（利用者の指定。`mac/config.env` の `NTFY=off` で ntfy を停止中。再開はその行を消す）。Chrome 拡張も 1.4.0 から Pushover に送れる（設定画面で User Key・API Token を入力。「ntfy にも送る」で併用）。GitHub Actions の手動実行は ntfy のみ。
- **監視はすべて自宅の Mac で行う（2026-11-28 移行）。** `mac/notice.sh` を launchd で 5 分ごとに実行。
  - `products.yml` の `default_runner: mac` により、`runner` を書いていない商品はすべて Mac が確認する。
    `runner: github` を付けた商品だけ GitHub Actions が確認する（環境変数 `MONITOR_RUNNER` で切り替え）。
  - Mac は毎回 `git pull` で `products.yml` を取り込むだけで、push はしない。**GitHub に push すれば最長 5 分で Mac に反映される。**
  - Mac の状態は `state-mac.json`、通知先などの設定は `mac/config.env`（どちらも Git 管理外）。
  - 監視が止まったら、まず Mac の電源・ログイン・`bash mac/notice.sh status` を疑う（利用者に Mac で実行してもらう）。
- GitHub Actions（`.github/workflows/monitor.yml`）は手動実行（dry-run・テスト通知）用に残している。定期実行はしない。
  cron-job.org からの 5 分ごとの起動は移行時に停止した（動いていても担当 0 件なので何もしない）。
  - `state.json` は GitHub 時代の記録。Mac が初めて確認する商品はここから状態を引き継ぐ。**手で編集しない。**
- Secrets: `NTFY_TOPIC`, `YAHOO_APP_ID`（登録済み。dry-run 用）。楽天 API は未発行（楽天の管理画面がメンテナンス中で発行不可）。
- リポジトリは **Public**（Mac がログインなしで `git pull` できるため。Private にするなら Mac に認証設定が必要）。

## 監視対象の追加（よくある依頼）

`products.yml` の `products:` に追記する。使えるプロパティの一覧は README.md の「使えるプロパティ一覧」を参照。

| type | 用途 |
|---|---|
| `yahoo_search` | まだ商品ページがない／どこで出るか分からない商品を、Yahoo!ショッピングで定価帯の **新着出品** として探す。**最も確実に動く。** |
| `page`（`site: custom`） | 抽選ページや商品ページに特定の文字が出たら通知（`available_keywords`）。 |
| `page`（`site: rakuten`） | 楽天の個別商品ページの在庫復活・予約開始。 |
| `rakuten_search` | 楽天 API が使えるようになるまで使わない。 |

### 方針（利用者と合意済み）

- **転売価格を除く**ため、検索は `min_price`〜`max_price` を「定価 − 少し 〜 定価 + 少し」にする。定価は Web で確認し、根拠をコメントに残す。
- 周辺グッズや中古を `ng_keyword` で除外する（例：ケース スリーブ 空瓶 ミニ 中古 開封済み 1パック）。商品名に必須の語は `must_include`。
- `name` は「【Yahoo】」「【抽選】」などの接頭辞を付け、**重複させない**（重複するとエラーで全体が止まる）。
- 抽選ページの監視では `message:` に「応募期間を確認してください」などの文言を入れる。
- 確認間隔：既定 5 分。お酒の検索は 10 分、抽選ページは 30 分にしている。
- 時間帯を絞るときは `active_hours: "16-18"`（日本時間。16:00〜18:00 のみ確認。dry-run は時間帯に関係なく動く）。
- **夜間停止（利用者の指定・2026-11-29）：** `products.yml` 先頭の `default_quiet_hours: "1-7:30"` で、指定のない商品はすべて日本時間 1:00〜7:30 は確認しない（7:30 から再開）。新しく追加する商品にも自動で効くので、**特に指定がなければ何も書かない**。変える場合だけ商品ごとに `quiet_hours: "2-6"` や `quiet_hours: なし`（一日中）を書く。`active_hours` を書いた商品はそちらが優先され、夜間停止は使わない。
- 新しい検索を追加すると、初回に「監視開始」の通知が 1 回届く（仕様）。

### 停止中のサイト（再度追加しない／追加するなら理由を説明して確認を取る）

| サイト | 理由 |
|---|---|
| Amazon | GitHub のサーバーからは毎回ボット対策の画面が返る。**自宅の Mac からは読める**（2026-11-28 確認。間隔は 30 分以上）→ 監視可 |
| ビックカメラ.com | GitHub からも自宅の Mac からも応答しない（遮断） |
| 東急百貨店の抽選ページ | 文字だけでは判定できないが、**`render: browser`（Mac）で監視可**（2026-11-28 確認） |
| ポケモンセンターオンライン | ボット対策が厳しく、読み取れない可能性が高い（未検証） |
| あみあみ | GitHub からも自宅の Mac からも 403（拒否）。`render: browser`（Playwright）でも 403（2026-11-28 Mac で dry-run 確認）→ 監視不可 |
| 駿河屋 | トップページ・検索ページとも GitHub からは 403（拒否）が返る（2026/11 dry-run で確認） |

駿河屋は GitHub からの確認のみで、自宅の Mac からは未検証（読める可能性がある。試すなら利用者に Mac での dry-run を頼む）。

新しいサイトを `page` で監視する場合は、ボット対策や JavaScript 描画で読み取れないことがあるので、必ず dry-run で確認する。

**`render: browser`**（Playwright・Mac のみ）は、JavaScript で後から表示されるページ（dry-run で HTTP 200 だが文字数が少ない、キーワードが出ない）に使う。
画面に見えている文字だけで判定するので、隠れた「終了」表示などに引っかからない。
**403 などで拒否されるサイトの突破には使わない**（利用者と合意済み。User-Agent の偽装やステルス化もしない）。重いので必要な商品だけに付ける。

## Chrome 拡張「ページ見張り」（`chrome-extension/`・2026-11-29 追加）

- Distill のローカル監視と同じしくみの自作拡張。利用者の **普段の Chrome（Mac）** で、クリックで選んだ場所の文字の変化を見張り、Pushover / ntfy（設定した方）に送る。
  `monitor.py` とは別に動き、設定（見張り一覧・トピック名）は **Chrome の中（chrome.storage）だけ** に保存される。products.yml には書かない。
- ページは既定で **今のウィンドウの裏のタブ** で開く（最小化ウィンドウだとあみあみが 403 のままだった）。最初の 403（サイトの確認ページ）はすぐ失敗扱いにせず、自動で開き直されるのを最大 30 秒待つ。
- 見張りの追加は Mac の画面でクリックが必要なので、Claude が代わりに追加することはできない。利用者に README の手順を案内する。
- 間隔は既定 5 分・**最短 1 分**（利用者の判断で 2026-11-29 に Chrome 拡張だけ短縮。monitor.py は最短 5 分のまま）。既定の休み 1:00〜7:30（設定画面で変更可）。403 などで拒否されたら回避せず「読み取れません」と通知するだけ。
- コードを変えたら、利用者に `chrome://extensions` で「ページ見張り」の更新（↻）を押してもらう必要がある。

## あみあみ在庫復活の見張り（`amiami_restock.py`・2026-12-04 追加）

- あみあみ Yahoo!店（`seller_id=amiami`）を Yahoo 商品検索 API で見張る。条件は「フィギュア本体（genre 15170）・新品・名前に《発売済・在庫品》・在庫なし」（約 400 件・9 回の問い合わせ）。
  一覧から消えた商品だけ確かめ、在庫ありなら通知（ntfy のボタンは「本店で開く」「Yahoo!店で開く」の 2 つ）。名前が《在庫切れ》に変われば見張り終了、見つからなければ販売終了扱い。
- `mac/notice.sh` の launchd ジョブ `com.notice-app.amiami-restock` が **1 分ごと** に起動する（`start` で 5 分ごとの監視と一緒に登録）。
  **1 分間隔は利用者の指定（2026-12-04）。Yahoo の API だけを使い、あみあみ本店には問い合わせない。** 状態は `state-amiami-restock.json`、出来事の記録は `mac/logs/amiami-restock-events.jsonl`（どちらも Git 管理外）。
- 通知の絞り込みは `amiami_restock.yml`（keywords / exclude_keywords / min_price / max_price / quiet_hours）。
  2026-12-04 利用者の指定で「⑩ 1/3〜1/8 スケール」「⑪ その他（ノンスケール完成品など）」だけ通知し、①グッズ〜⑨可動フィギュアは `exclude_keywords` で除外している（ジャンルごとにコメント付き）。
- 本店と Yahoo!店の在庫は一致しないことがある（2026-12-03 に FIGURE-211941 で確認）。本命の商品は Chrome 拡張で本店も見張るよう案内する。
- 予約の復活（名前に「予約」・在庫なし。約 2,700 件）は未実装。実装するときは、在庫復活の問い合わせ枠を必ず先に確保し、残りの枠で予約の一覧を前回の続きから読む（読み切れない分は次の回へ持ち越す）方式にする（利用者の指定）。

## 編集時の注意

- YAML の字下げは `- name:` の前に半角スペース 2 つ、各項目の前に 4 つ。
- 全角スペースは読み込み時に半角へ置き換えられるが、書くときは半角を使う。
- `products.yml` は利用者が iPhone から直接編集することもある。**編集前に必ず最新を取り込む（`git pull --rebase`）。**
- 例として残している `enabled: false` の項目は消さない（利用者が書き方の見本として使っている）。

## 確認のしかた

1. 文法チェック（ローカル）：
   `python -c "import monitor; print(len(monitor.load_products()), 'items')"`
   → 「⚠」の警告が出ないこと。
2. 実際の判定（GitHub CLI が使える場合）：
   `gh workflow run monitor.yml -R poropere/notice-app -f mode=dry-run -f runner=mac` を実行し、
   `gh run view <id> -R poropere/notice-app --log` で「ヒット ○件」「判定: …」を確認する。
   （`runner=mac` を付けないと担当 0 件で何も確認されない。GitHub から試すので、Amazon など GitHub から読めないサイトは失敗するのが正常。）
   dry-run は通知も保存もしない。ページ監視では HTTP ステータス・文字数・タイトルと、キーワード前後の文章がログに出る。
   GitHub から読めないサイトは、利用者に Mac で `bash mac/notice.sh dry-run "商品名"` を実行してもらい、結果を貼ってもらう。
3. 結果（ヒット件数、判定、警告）を利用者に日本語で簡潔に報告する。

## やってはいけないこと

- Secrets の値やアクセスキーをファイルやログに書かない。
- `state.json` を手で書き換えない（通知の重複や取りこぼしの原因になる）。
- 確認間隔を 5 分より短くしない（例外：Chrome 拡張と `amiami_restock.py` は利用者の指定で 1 分）／ボット対策の回避（IP 偽装など）を試みない。
