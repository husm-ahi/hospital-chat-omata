# 院内連絡用チャット

職員どうしの業務連絡に使う、院内向けのチャットWebアプリです。スマートフォンのブラウザから使えます。

- IDとパスワードでログインします。利用したい人が自分で申請し、管理者が承認します。
- 1対1でも複数人でもチャンネルを作れます。参加者なら誰でも、承認済みの人を招待できます。
- テキストのほか、画像、音声、その他のファイルを共有できます。
- チャンネルごとに色の線が付き、部屋を見分けやすくしています。
- 画面の明るさと動きは、端末の設定(ダークモード、「視差効果を減らす」など)に従います。

## 画面

病院の床に引かれた「案内線」が手がかりです。色の線をたどると目的の部屋に着くように、チャンネルごとに線の色が決まっています。

デザインに基づく画面イメージです。実際の画面の撮影ではありません。登場する人と会話は架空です。

<table>
  <tr>
    <td width="33%" valign="top"><img src="docs/images/01-login.svg" width="240" alt="色の線が1つの入口からそれぞれの丸へ向かう絵の下に、IDとパスワードの欄とログインのボタンがある画面"><br>ログイン</td>
    <td width="33%" valign="top"><img src="docs/images/02-channels.svg" width="240" alt="6つのチャンネルが色の違う線と丸で並び、未読のあるものに件数が付いた画面"><br>チャンネル一覧。チャンネルごとに線の色が決まり、未読の件数が付く</td>
    <td width="33%" valign="top"><img src="docs/images/03-conversation.svg" width="240" alt="青い帯の会話画面。相手と自分の吹き出し、未読の区切り、棚の画像がある"><br>会話。相手は左、自分は右。「ここから未読」と画像</td>
  </tr>
  <tr>
    <td width="33%" valign="top"><img src="docs/images/04-files-and-retry.svg" width="240" alt="紫の帯の会話画面。表計算ファイル、音声の再生、送信失敗の知らせと「もう一度送る」がある"><br>ファイルと音声の共有。送信に失敗しても内容が残り、もう一度送れる</td>
    <td width="33%" valign="top"><img src="docs/images/05-new-channel.svg" width="240" alt="自分から選んだ3人の名前へ線がつながり、下に相手の一覧がある画面"><br>新しいチャンネル。選んだ相手が線でつながる</td>
    <td width="33%" valign="top"><img src="docs/images/06-members.svg" width="240" alt="4人の参加者が青い線の上に並び、下に招待する人を選ぶ欄がある画面"><br>メンバーと招待</td>
  </tr>
</table>

実機での見え方は、各自の端末で確認してください。色の決まり、動き、スマートフォンでの使い勝手、見やすさへの配慮は[画面の説明](docs/画面.md)にまとめています。

## 必要なもの

DockerとDocker Compose(`docker compose` が使えるもの)、または[podman](#podmanでの起動)だけです。初回は、土台になる `node:22-alpine` を取得するためにインターネット接続が必要です。

## 起動

```sh
docker compose up -d --build
```

設定ファイルがなくても、このまま起動します。開けないときや、`docker compose ps` の状態が `Restarting` のときは、`docker compose logs app` で理由を確かめてください(`ADMIN_PASSWORD` が短すぎるなど、設定の誤りもここに出ます)。

### 初期管理者のパスワード

最初の起動で、IDが `admin` の管理者が1人作られます。パスワードは自動で作られるので、次のコマンドで確認してください。出ないときは、数秒待ってからもう一度実行してください。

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

管理者のIDは、`ADMIN_LOGIN_ID` で `admin` 以外にすることを勧めます。推測されにくくなり、管理者のログインを妨害されにくくなります。これも効くのは最初の起動だけです。

## podmanでの起動

Dockerの代わりにpodmanでも動きます。root権限は要りません。1行目でイメージを作り、2行目で起動します。

```sh
podman build --format docker -t localhost/hospital-chat-omata .
podman run -d --name hospital-chat --init --restart unless-stopped --stop-timeout 10 --log-opt max-size=10m -p 8080:8080 -v hospital-chat-omata_data:/data localhost/hospital-chat-omata
```

最初の起動で、IDが `admin` の管理者が1人作られます。パスワードは次のコマンドで確認してください。出ないときは、数秒待ってからもう一度実行してください。

```sh
podman exec hospital-chat cat /data/initial-admin-password.txt
```

PCでは `http://localhost:8080` を開きます。スマートフォンからの[開き方](#開き方)も、Dockerのときと同じです。

止めるときは、次のとおりです。データは残ります。

```sh
podman stop hospital-chat
```

もう一度始めるときや、PCを再起動した後は、次のとおりです。

```sh
podman start hospital-chat
```

更新、消去、バックアップ、自動での起動、`podman compose` を使う方法は[運用](docs/運用.md#podmanでの運用)にあります。

## テストデータ入りで試す

架空の利用者と会話が入った状態で起動し、すぐに試せます。ふだんの版とは名前もデータもポートも別なので、同時に動かせます。次のコマンドは、どれもふだんの版のデータに触れません。

```sh
docker compose -f compose.demo.yaml up -d --build
```

試用アカウントのパスワードを確認します。出ないときは、数秒待ってからもう一度実行してください。

```sh
docker compose -f compose.demo.yaml exec app cat /data/demo-accounts.txt
```

`http://localhost:8081` を開き、下のIDと、いま確認したパスワード(全員同じ)でログインします。パスワードは、テストデータを作るたびに変わります。

| ID | 表示名 | 状態 | 試せること |
|---|---|---|---|
| `demo-sato` | 佐藤 花子(例) | 承認済み | **最初にお勧め。** 未読、画像、音声、いろいろな会話 |
| `demo-suzuki` | 鈴木 一郎(例) | 承認済み | 2人目として、会話のやり取り |
| `demo-takahashi` | 高橋 美咲(例) | 承認済み | 同上 |
| `demo-tanaka` | 田中 健(例) | 承認済み | 同上 |
| `demo-admin` | 管理者(例) | 承認済み、管理者 | 申請の承認と却下、利用の停止と再開 |
| `demo-kobayashi` | 小林 学(例) | 停止中 | 管理者による再開 |
| `demo-ito` | 伊藤 彩(例) | 承認待ち | 管理者による承認 |
| `demo-watanabe` | 渡辺 翔(例) | 承認待ち | 管理者による却下 |
| `demo-kato` | 加藤 蓮(例) | 却下 | 却下した申請の表示、もう一度の申請 |

- **実在の患者や職員の情報を入れないでください。** 実際の業務にも使わないでください。
- 同じブラウザでは、ふだんの版と同時にログインできません。同時に見たいときは、別のブラウザかプライベートウィンドウを使ってください。

試し終わったら、テストデータごと消します。もう一度起動すると、新しいテストデータになります。

```sh
docker compose -f compose.demo.yaml down -v
```

### podmanでテストデータを試す

[上の `podman build`](#podmanでの起動) でイメージを作ってから、起動します。開くアドレスとIDは、Dockerのときと同じです。

```sh
podman run -d --name hospital-chat-demo --init --stop-timeout 10 -p 8081:8080 -v hospital-chat-omata-demo_data:/data -e DEMO_DATA=1 localhost/hospital-chat-omata
```

パスワードを確認します。出ないときは、数秒待ってからもう一度実行してください。

```sh
podman exec hospital-chat-demo cat /data/demo-accounts.txt
```

試し終わったら、テストデータごと消します。

```sh
podman rm -f hospital-chat-demo
podman volume rm hospital-chat-omata-demo_data
```

## 開き方

| 開く端末 | アドレス |
|---|---|
| 起動したPC | `http://localhost:8080` |
| 同じネットワークのスマートフォン | `http://<サーバーのIPアドレス>:8080` |

サーバーのIPアドレスは、Linuxなら `hostname -I`、macOSなら `ipconfig getifaddr en0`、Windowsなら `ipconfig` で分かります。スマートフォンから開けないときは、サーバーのファイアウォールが8080番ポートを許可しているか確かめてください。

**通信は暗号化されません。** 院内ネットワークの外には公開しないでください。IPv6でもつながるので、外から開けないことは、ファイアウォールのIPv4とIPv6の両方の設定で確かめてください。くわしくは[制約](docs/運用.md#制約)を読んでください。

## 最初の一巡

1. **申請:** スマートフォンで開き、「利用を申請する」からID、表示名、パスワードを入れて送ります。
2. **承認:** 管理者でログインし、「ユーザ管理」で申請を「承認」します。
3. **チャンネル作成:** 申請した人がログインし、右下の「新しいチャンネル」で相手を選んで「作成」を押します。
4. **招待:** チャンネルの右上の「メンバー」を開き、ほかの承認済みの人を選んで「招待する」を押します。招待された人は、それまでの履歴とファイルも見られます。
5. **投稿:** 入力欄に書いて、右の送信ボタン(上向きの矢印)を押します。
6. **ファイル:** 入力欄の左のクリップでファイルを選び、送信ボタンを押します。画像はその場で大きく見られ、音声はその場で再生できます。

## くわしい説明

| 文書 | 内容 |
|---|---|
| [運用](docs/運用.md) | 停止、更新、消去、バックアップと復元、設定項目、使いすぎを防ぐ上限、ディスクの空き容量、podmanでの運用、テストデータ、Dockerを使わない起動、テスト、制約、構成 |
| [画面の説明](docs/画面.md) | チャンネルの色、主な画面、動き、使い勝手、見やすさへの配慮 |
| [設計書](docs/設計書.md) | 仕組み、API、権限、セキュリティ、受入テスト |
| [UI設計書](docs/UI設計書.md) | 配色、寸法、動きの決まり |
| [要件定義書](docs/要件定義書.md) | 作るものの条件 |
