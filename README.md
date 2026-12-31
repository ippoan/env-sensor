# env-sensor

環境センサー端末 (M5Stack Atom VoiceS3R + ENV III) の測定の受け口と Wi-Fi OTA の配信。Cloudflare Worker + D1 + R2。

- 端末のファーム: [ippoan/alc-app-s3](https://github.com/ippoan/alc-app-s3) `crates/atoms3-env`
- 画面 (一覧・Wi-Fi の入れ替え): alc-app の管理画面「環境センサー」。service binding の RPC (`Alc`) を使う
- 公開の口は端末用の 2 つだけ (`src/index.ts`)。登録・校正・版の配信は `tools/env.py`

## 端末を 1 台増やす

1. USB でつなぎ、ファームを焼く (`--partition-table crates/atoms3-env/partitions.csv` を必ず付ける)
2. `python3 tools/env.py register <MAC> <名前> --tenant <テナント id>` — 鍵は 1 台に 1 本。MAC と結び付く
3. 管理画面で Wi-Fi を入れる (USB の PC か、つながっている回線から渡る)

## 校正

SwitchBot Hub 2 の温湿度センサー (ケーブルの途中) の横に並べて 30 分以上おき、`python3 tools/env.py calibrate all --apply`。
Hub 2 の放送を 1 回だけ聞いて全台分の差を出す。端末は BLE を使わない。測定は生のまま残り、補正は読むときに足す。
補正値は本体でなくセンサー (ENV III) の個体に付く。差し替えると補正なしになり、管理画面に「校正していません」と出る。

## 版を配る

`python3 tools/env.py release <app.bin> <版> all` — 端末は次の送信の返事で受け取る。新しい版で送信できなければ前の版に戻る。
