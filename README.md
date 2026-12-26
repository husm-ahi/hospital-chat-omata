# 院内連絡用チャット

職員どうしの業務連絡に使う、院内向けのチャットWebアプリです。スマートフォンのブラウザから使えます。

- IDとパスワードでログインします。利用したい人が自分で申請し、管理者が承認します。
- 1対1でも複数人でもチャンネルを作れます。参加者なら誰でも、承認済みの人を招待できます。
- テキストのほか、画像、音声、その他のファイルを共有できます。

## 必要なもの

DockerとDocker Compose(`docker compose` が使えるもの)だけです。初回は、土台になる `node:22-alpine` を取得するためにインターネット接続が必要です。

## 起動

```sh
docker compose up -d --build
```

設定ファイルがなくても、このまま起動します。開けないときや、`docker compose ps` の状態が `Restarting` のときは、`docker compose logs app` で理由を確かめてください(`ADMIN_PASSWORD` が短すぎるなど、設定の誤りもここに出ます)。

### 初期管理者のパスワード

最初の起動で、IDが `admin` の管理者が1人作られます。パスワードは自動で作られるので、次のコマンドで確認してください。

```sh
docker compose exec app cat /data/initial-admin-password.txt
```

ログインしたら、右上の「設定」からパスワードを変えてください。変えると、このファイルは自動で消えます。**新しいパスワードは必ず控えておいてください。** 忘れたときに再発行する機能はありません。

パスワードを自分で決めたい場合は、**最初に起動する前に** `.env` を作ります。

```sh
cp .env.example .env
```

`.env` の `ADMIN_PASSWORD` に8〜128文字で書きます。記号を含むときは `'` で囲んでください。

```sh
ADMIN_PASSWORD='ここに決めたパスワード'
```

管理者ができた後に `ADMIN_PASSWORD` を変えても、上書きはされません。

## 開き方

| 開く端末 | アドレス |
|---|---|
| 起動したPC | `http://localhost:8080` |
| 同じネットワークのスマートフォン | `http://<サーバーのIPアドレス>:8080` |

サーバーのIPアドレスは、Linuxなら `hostname -I`、macOSなら `ipconfig getifaddr en0`、Windowsなら `ipconfig` で分かります。スマートフォンから開けないときは、サーバーのファイアウォールが8080番ポートを許可しているか確かめてください。

## 最初の一巡

1. **申請:** スマートフォンで開き、「利用を申請する」からID、表示名、パスワードを入れて送ります。
2. **承認:** 管理者でログインし、「ユーザ管理」で申請を「承認」します。
3. **チャンネル作成:** 申請した人がログインし、「新しいチャンネル」で相手を選んで「作成」を押します。
4. **招待:** チャンネルの右上の「メンバー」から、ほかの承認済みの人を選んで「招待する」を押します。招待された人は、それまでの履歴とファイルも見られます。
5. **投稿:** 入力欄に書いて「送信」を押します。
6. **ファイル:** 入力欄の左の「＋」でファイルを選び、「送信」を押します。

## 停止、更新、消去

停止します。データは残り、`docker compose up -d` で再開できます。

```sh
docker compose down
```

データを残したまま、新しい版に更新します。

```sh
git pull
docker compose up -d --build
```

データも含めて完全に消します。**利用者、投稿、ファイルがすべて消え、元に戻せません。**

```sh
docker compose down -v
```

## バックアップと復元

データベースとファイルをそろえるため、必ず停止してから写します。

```sh
docker compose stop
docker compose cp -a app:/data - > backup.tar
docker compose start
```

復元では、今のデータをすべて消してからバックアップの内容に置き換えます。

```sh
docker compose down -v
docker compose create --build
docker compose cp -a - app:/ < backup.tar
docker compose up -d
```

`backup.tar` には全員の投稿とファイルが入っています。保管場所に注意してください。Windowsでは、PowerShellではなくコマンドプロンプトかWSLで実行してください(PowerShellの `>` は中身を壊すことがあり、`<` は使えません)。

## 設定項目

`.env` に書きます。どれも省略できます。変えた後は `docker compose up -d` で反映されます。

| 名前 | 既定 | 内容 |
|---|---|---|
| `PORT` | `8080` | 公開するポート |
| `ADMIN_LOGIN_ID` | `admin` | 初期管理者のID |
| `ADMIN_PASSWORD` | なし(自動で作る) | 初期管理者のパスワード |
| `MAX_UPLOAD_MB` | `100` | 1ファイルの上限(MB、1〜2048) |

## Dockerを使わない起動

Node.js 22(22.13以降)があれば、追加のパッケージなしで動きます。データの置き場所は `DATA_DIR` で変えられます(既定は `./data`)。

```sh
node server/index.js
```

起動時に出る `ExperimentalWarning: SQLite is an experimental feature` は、不具合ではありません。

## テスト

APIの自動テストは、追加のパッケージなしで動きます。

```sh
npm test
```

画面のテストは、jsdom(模擬ブラウザ)を入れてから動かします。jsdomの都合で、こちらだけNode.js 22.22.2以降が必要です。アプリ本体の依存には加わりません。

```sh
npm install --no-save --no-package-lock jsdom@31.3.0
npm run test:ui
```

テスト名の `AT-01` などの番号は、[設計書](docs/設計書.md)の12章の受入テストに対応しています。

## 制約

- **通信は暗号化されません。** HTTPで動くため、同じネットワークにいる人にパスワードや内容を盗み見られるおそれがあります。院内ネットワークの外には公開しないでください。患者情報を扱う場合は、先にHTTPS化を検討してください。
- 1台のサーバーで動かす前提です。複数台に分けることはできません。
- 投稿の編集や削除、チャンネルからの退出はできません。

## 構成

| 場所 | 内容 |
|---|---|
| `server/` | サーバー(Node.jsの標準機能だけ。データベースはSQLite) |
| `public/` | 画面(HTML、CSS、JavaScript) |
| `test/`、`test-ui/` | APIのテスト、画面のテスト |
| `docs/` | 要件定義書、設計書 |
