// テストデータ入りの起動(設計書10.8)。人も会話も、すべて架空のもの。
// ふだんのデータと混ざらないよう、空のデータ領域にだけ入れ、DBに印を付ける。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { removeInitialPassword } from './admin-setup.js';
import { hashPassword, MINUTE } from './auth.js';
import { createdText, invitedText } from './chat.js';
import { ConfigError } from './config.js';

const accountsFile = (dataDir) => path.join(dataDir, 'demo-accounts.txt');

// ふだんの起動で、テストデータ用のデータ領域を使わせない
export function refuseDemoData(db) {
  if (!db.isDemo()) return;
  throw new ConfigError(
    '起動エラー: このデータ領域はテストデータ用です。ふだんの利用には、別のデータ領域を使ってください。',
  );
}

// テストデータがなければ作る。前に作ったものがあれば、何も足さない。
export async function ensureDemoData({ db, config, now, notice, storage }) {
  if (!db.isDemo()) {
    if (db.get('SELECT 1 FROM users')) {
      throw new ConfigError(
        '起動エラー: このデータ領域には、ふだんの利用のデータがあります。' +
          'テストデータは、空のデータ領域にだけ入れられます。',
      );
    }
    await create({ db, config, time: now(), storage });
  }
  notice('テストデータ入りで起動しました。実際の業務には使わないでください。');
  notice('試用アカウントのパスワードは、次のどれかのコマンドで確認してください。');
  notice('  docker compose -f compose.demo.yaml exec app cat /data/demo-accounts.txt');
  notice('  podman exec hospital-chat-demo cat /data/demo-accounts.txt');
  notice(`  (Dockerもpodmanも使わない場合: cat ${accountsFile(config.dataDir)})`);
}

// ---- 人とチャンネル ----
//
// 時刻は「起動した時点の何分前か」で書く。いちばん古いものが3日前になる。

const FIRST = 3 * 24 * 60;

const PEOPLE = {
  管理: { loginId: 'demo-admin', name: '管理者(例)', role: 'admin', status: 'approved', asked: FIRST },
  佐藤: { loginId: 'demo-sato', name: '佐藤 花子(例)', status: 'approved', asked: FIRST, decided: FIRST - 5 },
  鈴木: { loginId: 'demo-suzuki', name: '鈴木 一郎(例)', status: 'approved', asked: FIRST, decided: FIRST - 5 },
  高橋: { loginId: 'demo-takahashi', name: '高橋 美咲(例)', status: 'approved', asked: FIRST, decided: FIRST - 5 },
  田中: { loginId: 'demo-tanaka', name: '田中 健(例)', status: 'approved', asked: FIRST, decided: FIRST - 5 },
  小林: { loginId: 'demo-kobayashi', name: '小林 学(例)', status: 'disabled', asked: FIRST, decided: 1500 },
  伊藤: { loginId: 'demo-ito', name: '伊藤 彩(例)', status: 'pending', asked: 180 },
  渡辺: { loginId: 'demo-watanabe', name: '渡辺 翔(例)', status: 'pending', asked: 90 },
  加藤: { loginId: 'demo-kato', name: '加藤 蓮(例)', status: 'rejected', asked: 1400, decided: 1300 },
};

const STATUS_TEXT = {
  approved: '承認済み', disabled: '停止中', pending: '承認待ち', rejected: '却下',
};

// 3階病棟の連絡。1つのまとまりが1つの話題で、2時間ほどおきに始まる。
// 後ろの15話題には佐藤さんの発言を入れない。その60件を、佐藤さんの未読にする。
const WARD_TOPICS = [
  [['佐藤', '第2会議室の予約表を、入口に貼りました。'], ['鈴木', '見ました。ありがとうございます。'], ['小林', '来週の分も貼りますか?'], ['佐藤', '来週の分は金曜に貼ります。']],
  [['鈴木', '休憩室の電球が1つ切れています。'], ['高橋', '予備が倉庫にあるか見てきます。'], ['高橋', '2個ありました。1個使います。'], ['鈴木', '交換できました。助かりました。']],
  [['小林', '台車が1台見当たりません。'], ['佐藤', '1階の受付で使っていました。'], ['小林', '終わったら戻してもらえますか?'], ['佐藤', 'いま戻しました。']],
  [['高橋', 'コピー用紙(A4)が残り1箱です。'], ['小林', '注文しておきます。'], ['小林', 'あさっての午前に届く予定です。'], ['高橋', '了解です。']],
  [['佐藤', '明日の朝の打ち合わせは8時40分からです。'], ['鈴木', '了解です。'], ['高橋', '場所はいつもの所ですか?'], ['佐藤', 'はい、第1会議室です。']],
  [['鈴木', '廊下の時計が5分遅れています。'], ['小林', '電池を替えてみます。'], ['小林', '合わせました。様子を見てください。'], ['鈴木', '合っています。ありがとうございます。']],
  [['高橋', '掃除当番の表を新しくしました。'], ['佐藤', '確認しました。'], ['鈴木', '木曜を代わってもらえる人はいますか?'], ['小林', '代われます。表も直しておきます。']],
  [['小林', '倉庫の鍵を受付に返しました。'], ['佐藤', 'ありがとうございます。'], ['高橋', 'このあと借ります。'], ['高橋', '返しました。']],
  [['佐藤', '避難訓練の案内が届きました。'], ['高橋', 'いつですか?'], ['佐藤', '来月の第2水曜、14時からです。'], ['鈴木', '予定に入れました。']],
  [['鈴木', 'プリンターの紙づまりを直しました。'], ['高橋', '助かります。'], ['小林', 'また詰まったら、左のふたを開けてください。'], ['高橋', '覚えておきます。']],
  [['高橋', '古い段ボールをまとめました。'], ['佐藤', '回収は明日の朝です。'], ['小林', '裏口に出しておきます。'], ['高橋', 'お願いします。']],
  [['佐藤', '傘立てを入口の右側に移しました。'], ['鈴木', '通りやすくなりました。'], ['小林', '忘れ物の傘が3本あります。'], ['佐藤', '受付に預けておきます。']],
  [['小林', '共用パソコンの更新が終わりました。'], ['鈴木', 'もう使えますか?'], ['小林', '使えます。再起動だけお願いします。'], ['鈴木', '動きました。']],
  [['鈴木', '研修の申し込みは明日までです。'], ['佐藤', '申し込みました。'], ['高橋', '私もこれから出します。'], ['鈴木', '名簿に入れておきます。']],
  [['高橋', '内線の一覧が古いようです。'], ['小林', 'どこが違っていましたか?'], ['高橋', '倉庫と会議室の番号です。'], ['佐藤', '直して貼り替えます。']],
  [['佐藤', '休憩室の冷蔵庫を、金曜の夕方に掃除します。'], ['鈴木', '名前のない物は片付けていいですか?'], ['佐藤', '木曜までに声をかけてからにしましょう。'], ['鈴木', '張り紙を作ります。']],
  [['鈴木', '張り紙を貼りました。'], ['高橋', '見やすいです。'], ['佐藤', 'ありがとうございます。'], ['鈴木', '終わったら外します。']],
  [['高橋', 'ゴミ袋の置き場所を変えました。'], ['佐藤', 'どこですか?'], ['高橋', '流しの下の、左の棚です。'], ['佐藤', '分かりました。みんなにも伝えます。']],
  // ここから佐藤さんの未読
  [['鈴木', 'おはようございます。第1会議室の空調が弱いです。'], ['高橋', '設定を見てきます。'], ['高橋', '風量が最小になっていました。'], ['鈴木', '涼しすぎるくらいになりました。']],
  [['高橋', '延長コードを2本借りています。'], ['鈴木', 'いつまで使いますか?'], ['高橋', '夕方に返します。'], ['鈴木', '了解です。']],
  [['鈴木', '来客用のスリッパを補充しました。'], ['高橋', 'ありがとうございます。'], ['鈴木', '予備は棚の上です。'], ['高橋', '了解しました。']],
  [['高橋', '延長コードを返しました。'], ['鈴木', '受け取りました。'], ['高橋', '1本は少し古くなっています。'], ['鈴木', '新しい物を頼んでおきます。']],
  [['鈴木', '備品の棚卸しを明日の午後にします。'], ['高橋', '手伝います。'], ['鈴木', '14時に倉庫の前でお願いします。'], ['高橋', '分かりました。']],
  [['高橋', '掲示板の古い案内を外しました。'], ['鈴木', '画びょうが足りますか?'], ['高橋', '足りています。'], ['鈴木', 'よかったです。']],
  [['鈴木', '会議室のホワイトボードのペンが出ません。'], ['高橋', '黒と赤を替えました。'], ['鈴木', '青もお願いできますか?'], ['高橋', '青も替えました。']],
  [['高橋', '自転車置き場の工事は今週で終わるそうです。'], ['鈴木', 'それまでは東側ですか?'], ['高橋', 'はい、東側に止めてください。'], ['鈴木', '了解です。']],
  [['鈴木', '棚卸しを始めます。'], ['高橋', 'いま向かいます。'], ['鈴木', '電池の数が表と合いません。'], ['高橋', '休憩室に4本ありました。']],
  [['高橋', '棚卸しの表をまとめました。'], ['鈴木', '早いですね。'], ['高橋', '足りない物に印を付けています。'], ['鈴木', '注文に回します。']],
  [['鈴木', '注文を出しました。'], ['高橋', 'いつ届きますか?'], ['鈴木', '来週の火曜です。'], ['高橋', '受け取りは私がします。']],
  [['高橋', '明日の朝、エレベーターの点検があります。'], ['鈴木', '何時ごろですか?'], ['高橋', '9時から30分ほどです。'], ['鈴木', '荷物は先に運んでおきます。']],
  [['鈴木', 'エレベーターの点検が終わりました。'], ['高橋', '使えますか?'], ['鈴木', 'もう使えます。'], ['高橋', 'ありがとうございます。']],
  [['高橋', '来月の当番表の案を作りました。'], ['鈴木', '見せてください。'], ['高橋', '掲示板に貼ってあります。'], ['鈴木', '問題ないと思います。']],
  [['鈴木', '当番表は、金曜までに希望を出してください。'], ['高橋', '私は第3週を希望します。'], ['鈴木', '入れておきました。'], ['高橋', 'ありがとうございます。']],
];
const wardPosts = () => WARD_TOPICS.flatMap((topic, i) =>
  topic.map(([who, text], n) => [4200 - i * 125 - n * 3, who, text]));

const LONG_URL = 'https://example.com/benkyokai/2026/winter/announcement/how-to-write-a-clear-message/' +
  'program-and-venue-guide?room=meeting-room-1&floor=3&time=1730-1815&language=ja&version=20261226';

// id順に、6色の線がすべて見える。unreadは、その人の未読の件数(書かなければ0)。
const CHANNELS = [
  {
    name: 'はじめに(テストデータ)',
    created: FIRST - 10,
    by: '管理',
    members: ['佐藤', '鈴木', '高橋', '田中'],
    unread: { 佐藤: 4, 鈴木: 4, 高橋: 4, 田中: 4 },
    posts: [
      [5, '管理', 'これはテストデータです。人も会話も、すべて架空のものです。'],
      [4, '管理', '実在の患者や職員の情報を書かないでください。実際の業務にも使わないでください。'],
      [3, '管理', '試し方の例です。\n・「3階病棟 連絡」で、未読の始まりへ移る、以前の投稿をさかのぼる\n・「備品・修理」で、画像を大きく見る、音声を聞く\n・下の欄から、文字やファイルを送る'],
      [2, '管理', '別のブラウザで、もう1人の試用アカウントを開くと、やり取りも試せます。\n管理者のアカウントでは、右上の「ユーザ管理」から、申請の承認や却下を試せます。'],
    ],
  },
  {
    name: '3階病棟 連絡',
    created: FIRST - 20,
    by: '佐藤',
    members: ['鈴木', '高橋', '小林'],
    unread: { 佐藤: 60 },
    posts: wardPosts(),
  },
  {
    name: '備品・修理',
    created: FIRST - 30,
    by: '佐藤',
    members: ['鈴木'],
    invited: { at: FIRST - 40, by: '佐藤', who: ['田中'] },
    unread: { 佐藤: 1 },
    posts: [
      [2900, '鈴木', '倉庫の棚を整理しました。写真を送ります。'],
      [2899, '鈴木', { name: '倉庫の棚.png', mime: 'image/png', make: shelfPicture }],
      [2890, '佐藤', '見やすくなりましたね。空いている所に、新しい箱を置きます。'],
      [2700, '田中', '館内放送のチャイムの見本です。音の大きさを確かめてください。'],
      [2699, '田中', { name: 'チャイムの見本.wav', mime: 'audio/wav', make: chimeSound }],
      [2690, '鈴木', 'ちょうどいいと思います。'],
      [2500, '佐藤', { name: '備品一覧.csv', mime: 'application/octet-stream', make: supplyList }],
      [2499, '佐藤', '備品の一覧です。足りない物があれば教えてください。'],
      [2300, '田中', '空調の点検機から取り出した記録です。専用のソフトで開くものなので、保存だけしておいてください。'],
      [2299, '田中', { name: '空調の点検記録.dat', mime: 'application/octet-stream', make: meterRecord }],
      [2280, '佐藤', '保存しました。'],
      [320, '田中', '第2会議室のいすを1脚、修理に出しました。来週戻ります。'],
    ],
  },
  {
    name: '勉強会の案内',
    created: FIRST - 50,
    by: '高橋',
    members: ['田中', '佐藤'],
    unread: { 佐藤: 2 },
    posts: [
      [2000, '高橋', '勉強会のお知らせです。\n\n題名: 伝わる連絡の書き方\n日時: 来週の水曜 17時30分から18時15分\n場所: 第1会議室\n\n参加できる人は、ここに返信してください。'],
      [1980, '田中', '参加します。'],
      [1975, '佐藤', '私も参加します。'],
      [600, '高橋', `くわしい案内はこちらです(架空のアドレスなので、開いても案内はありません)。\n${LONG_URL}`],
      [590, '田中', 'ありがとうございます。いすは12脚並べておきます。'],
    ],
  },
  {
    name: '',
    created: FIRST - 60,
    by: '佐藤',
    members: ['田中'],
    posts: [
      [1200, '佐藤', '会議室のプロジェクターの使い方を教えてもらえますか?'],
      [1195, '田中', 'いいですよ。15時ごろに行きます。'],
      [1194, '佐藤', '助かります。よろしくお願いします。'],
      [1020, '佐藤', '無事に映りました。ありがとうございました!'],
    ],
  },
  {
    name: '',
    created: FIRST - 70,
    by: '鈴木',
    members: ['佐藤', '高橋', '田中', '管理'],
    posts: [
      [900, '鈴木', '来週の大掃除の分担を決めたいです。'],
      [890, '高橋', '窓ふきをします。'],
      [885, '佐藤', '倉庫を担当します。'],
      [880, '田中', '床を担当します。'],
      [870, '管理', '用具は前の日に出しておきます。'],
      [860, '鈴木', 'ありがとうございます。これで決まりです。'],
    ],
  },
];

// ---- 作成 ----

// 途中で止まっても次の起動で最初から作り直せるよう、パスワード、ファイルの本体、DBの順に書く。
// 余ったファイルの本体は、起動時の後片付けで消える。
async function create({ db, config, time, storage }) {
  const at = (minutesAgo) => time - minutesAgo * MINUTE;
  const password = randomPassword();
  removeInitialPassword(config.dataDir);
  writeAccounts(config.dataDir, password);

  const hashes = new Map();
  for (const key of Object.keys(PEOPLE)) hashes.set(key, await hashPassword(password));

  const events = collectEvents();
  for (const event of events) {
    if (event.file) event.saved = storage.add(event.file.make());
  }

  db.tx(() => {
    const people = addPeople(db, hashes, at);
    addChannels(db, people, events, at);
    db.markDemo();
  });
}

function randomPassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789'; // 紛らわしい 0 o 1 l i を除く
  const pick = () => Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join('');
  return `${pick()}-${pick()}-${pick()}`;
}

function writeAccounts(dataDir, password) {
  const rows = Object.values(PEOPLE).map(({ loginId, name, role, status }) =>
    `  ${loginId.padEnd(16)}${name} … ${STATUS_TEXT[status]}${role === 'admin' ? '、管理者' : ''}`);
  const text = [
    '院内チャット テストデータの試用アカウント',
    '',
    `パスワード(全員同じ): ${password}`,
    '',
    ...rows,
    '',
    '最初は demo-sato がお勧めです。',
    '実在の患者や職員の情報を書かないでください。実際の業務には使わないでください。',
    '',
  ].join('\n');
  const file = accountsFile(dataDir);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx', flush: true });
  fs.chmodSync(file, 0o600);
}

// 全チャンネルの投稿を1列にして、古い順に並べる。実際に使ったときと同じく、idも時刻の順になる。
function collectEvents() {
  const events = CHANNELS.flatMap((channel, index) => [
    { index, ago: channel.created, who: channel.by, text: createdText(PEOPLE[channel.by].name), system: true },
    ...(channel.invited ? [{
      index,
      ago: channel.invited.at,
      who: channel.invited.by,
      text: invitedText(PEOPLE[channel.invited.by].name, channel.invited.who.map((key) => PEOPLE[key].name)),
      system: true,
    }] : []),
    ...channel.posts.map(([ago, who, content]) => (typeof content === 'string'
      ? { index, ago, who, text: content }
      : { index, ago, who, text: '', file: content })),
  ]);
  return events.sort((a, b) => b.ago - a.ago);
}

function addPeople(db, hashes, at) {
  const ids = new Map();
  for (const [key, person] of Object.entries(PEOPLE)) {
    const { lastInsertRowid } = db.run(
      `INSERT INTO users (login_id, display_name, password_hash, role, status, created_at, decided_at, decided_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      person.loginId, person.name, hashes.get(key), person.role ?? 'user', person.status, at(person.asked),
      // 管理者は、ふだんの初期管理者と同じく、作られた時点で承認済みになる
      person.status === 'pending' ? null : at(person.decided ?? person.asked),
      key === '管理' || person.status === 'pending' ? null : ids.get('管理'),
    );
    ids.set(key, Number(lastInsertRowid));
  }
  return ids;
}

function addChannels(db, people, events, at) {
  const channels = CHANNELS.map((channel) => {
    const { lastInsertRowid } = db.run(
      'INSERT INTO channels (name, created_by, created_at) VALUES (?, ?, ?)',
      channel.name, people.get(channel.by), at(channel.created),
    );
    return { ...channel, id: Number(lastInsertRowid), added: [] };
  });

  for (const event of events) {
    const channel = channels[event.index];
    const kind = event.system ? 'system' : event.file ? 'file' : 'text';
    const { lastInsertRowid } = db.run(
      'INSERT INTO messages (channel_id, user_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)',
      channel.id, people.get(event.who), kind, event.text, at(event.ago),
    );
    const id = Number(lastInsertRowid);
    channel.added.push({ id, who: event.who, kind });
    if (event.file) {
      db.run(
        `INSERT INTO files (id, message_id, original_name, mime, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        event.saved.id, id, event.file.name, event.file.mime, event.saved.size, at(event.ago),
      );
    }
  }

  for (const channel of channels) {
    const { by, members, invited, created } = channel;
    const joined = [
      { who: by, inviter: null, ago: created },
      ...members.map((who) => ({ who, inviter: by, ago: created })),
      ...(invited?.who ?? []).map((who) => ({ who, inviter: invited.by, ago: invited.at })),
    ];
    for (const { who, inviter, ago } of joined) {
      db.run(
        `INSERT INTO channel_members (channel_id, user_id, joined_at, invited_by, last_read_message_id)
         VALUES (?, ?, ?, ?, ?)`,
        channel.id, people.get(who), at(ago), inviter && people.get(inviter),
        lastRead(channel.added, who, channel.unread?.[who] ?? 0),
      );
    }
  }
}

// ほかの人の投稿が、新しい側からcount件だけ未読になる位置
function lastRead(added, who, count) {
  if (count === 0) return added.at(-1).id;
  const others = added.filter((message) => message.who !== who && message.kind !== 'system');
  return others.at(-count).id - 1;
}

// ---- 画像、音声、ファイル ----
//
// 著作権のある素材を使わないよう、すべてここで作る。

// 棚に箱が並んだ絵(PNG)
function shelfPicture() {
  const [width, height] = [640, 420];
  const pixels = Buffer.alloc(width * height * 3);
  const paint = (x, y, w, h, color) => {
    for (let row = y; row < y + h; row++) {
      for (let column = x; column < x + w; column++) pixels.set(color, (row * width + column) * 3);
    }
  };
  paint(0, 0, width, height, [226, 231, 236]);
  paint(0, 380, width, 40, [196, 203, 210]);
  for (const x of [50, 574]) paint(x, 40, 16, 350, [112, 122, 133]);
  for (const y of [140, 250, 360]) paint(50, y, 540, 12, [112, 122, 133]);
  const boxes = [
    [84, 70, 110, 70, [70, 130, 190]], [206, 84, 90, 56, [232, 178, 76]], [308, 62, 120, 78, [240, 238, 230]],
    [84, 186, 140, 64, [88, 158, 120]], [240, 172, 96, 78, [240, 238, 230]], [452, 180, 100, 70, [70, 130, 190]],
    [84, 290, 100, 70, [206, 118, 92]], [196, 300, 150, 60, [70, 130, 190]], [360, 284, 90, 76, [232, 178, 76]],
  ];
  for (const [x, y, w, h, color] of boxes) {
    paint(x, y, w, h, color);
    paint(x, y, w, 6, color.map((value) => Math.round(value * 0.82))); // ふたの影
    paint(x + 12, y + 20, Math.round(w * 0.4), 16, [252, 252, 250]); // 札
  }

  const rows = Buffer.alloc((width * 3 + 1) * height); // 各行の先頭の0は「変換なし」
  for (let y = 0; y < height; y++) pixels.copy(rows, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const block = Buffer.alloc(body.length + 8);
    block.writeUInt32BE(data.length, 0);
    body.copy(block, 4);
    block.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return block;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8ビット、RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 3つの音が順に鳴る、2秒のチャイム(WAV、16ビット、モノラル)
function chimeSound() {
  const rate = 16_000;
  const samples = rate * 2;
  const data = Buffer.alloc(samples * 2);
  const notes = [[0, 659.3], [0.45, 523.3], [0.9, 784]]; // [始まる秒, 高さ]
  for (let i = 0; i < samples; i++) {
    const seconds = i / rate;
    let level = 0;
    for (const [start, pitch] of notes) {
      const passed = seconds - start;
      if (passed < 0) continue;
      const rise = Math.min(1, passed / 0.01); // 鳴り始めの雑音を防ぐ
      level += rise * Math.exp(-3.5 * passed) * Math.sin(2 * Math.PI * pitch * passed);
    }
    const fade = Math.min(1, (samples - i) / (rate * 0.05));
    data.writeInt16LE(Math.round(level * fade * 9000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// 表計算ソフトで文字化けしないよう、先頭に印(BOM)を付ける
function supplyList() {
  const rows = [
    ['品名', '置き場所', '数', '単位'],
    ['コピー用紙(A4)', '倉庫 1段目', 6, '箱'],
    ['電池(単3)', '倉庫 2段目', 24, '本'],
    ['ゴミ袋(45L)', '流しの下', 80, '枚'],
    ['ホワイトボードのペン', '第1会議室', 9, '本'],
    ['延長コード', '倉庫 3段目', 4, '本'],
    ['来客用スリッパ', '入口の棚', 20, '足'],
  ];
  return Buffer.from(`\ufeff${rows.map((row) => row.join(',')).join('\r\n')}\r\n`);
}

// 種類の分からないファイルの例。意味のない数の並び。
function meterRecord() {
  return Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 73 + (i >> 5) * 19) % 256));
}
