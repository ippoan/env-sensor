#!/usr/bin/env python3
"""環境センサー端末の運用。D1 / R2 は wrangler の認証で直接触る (管理の口は公開していない)。

  env.py register <MAC> <名前> --tenant <id>   USB でつないだ 1 台に鍵を入れて登録する (鍵は表示も保存もしない)
  env.py wifi <MAC>                   USB でつないだ 1 台に Wi-Fi を入れる (端末で打つ。表示しない)
  env.py latest                       全台の最新の値 (校正後) と版
  env.py release <app.bin> <版> <id…|all>   版を R2 に置き、指定した端末へ Wi-Fi で配る
  env.py calibrate <id…|all> [--hub <MAC の末尾>] [--apply]
                                      SwitchBot Hub 2 の放送を 1 回だけ聞き、並べて置いた端末の補正値を出す

<MAC> は本体の MAC (7c:e8:… の形)。/dev/ttyACM の番号は挿す順で入れ替わるので使わない。
"""
import argparse, getpass, hashlib, json, secrets, statistics, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BLE_PYTHON = Path.home() / ".venvs/ble/bin/python"
WINDOW_MIN = 10


def wrangler(*args):
    r = subprocess.run(["npx", "wrangler", *args], cwd=ROOT, capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"wrangler {args[0]} {args[1]} に失敗: {(r.stderr or r.stdout)[-800:]}")
    return r.stdout


def quote(v):
    if v is None:
        return "NULL"
    return str(v) if isinstance(v, (int, float)) else "'" + str(v).replace("'", "''") + "'"


def sql(query, *params):
    parts = query.split("?")
    assert len(parts) == len(params) + 1
    text = parts[0] + "".join(quote(p) + s for p, s in zip(params, parts[1:]))
    out = wrangler("d1", "execute", "env-sensor", "--remote", "--json", "--command", text)
    return json.loads(out[out.index("["):])[0]["results"]


def device_id(mac):
    h = mac.lower().replace(":", "")
    if len(h) != 12 or any(c not in "0123456789abcdef" for c in h):
        sys.exit("MAC の形が違います (例 7c:e8:b1:00:00:00)")
    return h


class Port:
    """MAC で選んだ 1 台のシリアル。ほかのプログラムが開いていれば取り合わずに断る"""

    def __init__(self, mac):
        import serial
        m = device_id(mac).upper()
        name = "usb-Espressif_USB_JTAG_serial_debug_unit_" + ":".join(m[i:i + 2] for i in range(0, 12, 2)) + "-if00"
        self.s = serial.Serial(timeout=0.2, write_timeout=3, exclusive=True)
        self.s.port, self.s.dtr, self.s.rts = f"/dev/serial/by-id/{name}", False, False
        try:
            self.s.open()
        except serial.SerialException as e:
            sys.exit(f"{mac} を開けません (つながっていない・ほかが使用中): {e}")
        if not self.ask("DEVICE", "DEVICE ", 8).startswith("DEVICE env "):
            sys.exit("環境センサー端末ではありません")

    def ask(self, line, prefix, timeout):
        """1 行送り、prefix か ERR で始まる行を待つ。送った行は表示しない"""
        self.s.reset_input_buffer()
        self.s.write((line + "\n").encode())
        end, buf = time.time() + timeout, b""
        while time.time() < end:
            buf += self.s.read(4096)
            *lines, buf = buf.split(b"\n")
            for l in lines:
                l = l.decode("utf8", "replace").strip()
                if l.startswith((prefix, "ERR")):
                    return l
        return "(返事なし)"


def register(a):
    mac = device_id(a.mac)
    port = Port(a.mac)
    if sql("SELECT id FROM devices WHERE id = ?", mac) and not a.renew:
        sys.exit("登録済みです (鍵を入れ直すなら --renew)")
    token = secrets.token_hex(32)
    if (r := port.ask(f"ENV TOKEN {token}", "OK ENV", 5)) != "OK ENV":
        sys.exit(f"鍵を入れられません: {r}")
    sql("INSERT INTO devices (id, name, token_hash, mac, tenant_id) VALUES (?, ?, ?, ?, ?) "
        "ON CONFLICT (id) DO UPDATE SET name = excluded.name, token_hash = excluded.token_hash, tenant_id = excluded.tenant_id",
        mac, a.name, hashlib.sha256(token.encode()).hexdigest(), mac, a.tenant)
    print(f"登録しました: {mac} {a.name}")


def wifi(a):
    port = Port(a.mac)
    ssid = input("SSID (2.4GHz): ")
    config = {"wifi": {"ssid": ssid, "password": getpass.getpass("パスワード: ")}}
    if (r := port.ask("CFG SET " + json.dumps(config, ensure_ascii=False), "OK CFG", 5)) != "OK CFG":
        sys.exit(r)
    print("接続を試しています…")
    print(port.ask("WIFI TEST", "EVT WIFI_TEST", 60))


def latest(_):
    for r in sql("SELECT d.id, d.name, d.version, d.target_version, d.last_seen_at, "
                 "(SELECT json_array(temperature_c, humidity_pct, pressure_hpa, recorded_at) FROM readings r "
                 " WHERE r.device_id = d.id ORDER BY recorded_at DESC LIMIT 1) AS v FROM devices d ORDER BY d.name"):
        t, h, p, at = json.loads(r["v"]) if r["v"] else (None,) * 4
        ago = f"{(time.time() * 1000 - at) / 60000:.1f} 分前" if at else "まだ届いていない"
        wait = f" → {r['target_version']}" if r["target_version"] not in (None, r["version"]) else ""
        print(f"{r['id']} {r['name']}: {t}℃ {h}% {p}hPa ({ago}) 版 {r['version']}{wait}")


def targets(ids):
    known = {r["id"] for r in sql("SELECT id FROM devices")}
    ids = sorted(known) if ids == ["all"] else [device_id(i) for i in ids]
    if missing := set(ids) - known:
        sys.exit(f"登録がありません: {missing}")
    return ids


def release(a):
    ids = targets(a.ids)
    data = Path(a.image).read_bytes()
    # 端末が名乗る版と違うと、入れたあとも配り続けてしまう。イメージの中身で確かめる
    if data[:1] != b"\xe9" or a.version.split("+")[-1].encode() not in data:
        sys.exit("ファームのイメージではないか、版が中身と合いません")
    sha = hashlib.sha256(data).hexdigest()
    wrangler("r2", "object", "put", f"env-sensor-firmware/{sha}.bin", "--remote", "--file", str(Path(a.image).resolve()))
    sql("INSERT INTO firmware VALUES (?, ?, ?, ?) ON CONFLICT (version) DO UPDATE SET sha256 = excluded.sha256, size = excluded.size",
        a.version, sha, len(data), int(time.time() * 1000))
    for i in ids:
        sql("UPDATE devices SET target_version = ?, ota_offers = 0 WHERE id = ?", a.version, i)
    print(f"{a.version} を {len(ids)} 台へ配ります (次の送信の返事で届く。1 分以内)")


def calibrate(a):
    ids = targets(a.ids)
    r = subprocess.run([BLE_PYTHON, Path(__file__).with_name("hub2.py"), a.hub or ""], capture_output=True, text=True)
    if r.returncode:
        sys.exit(r.stderr.strip() or "Hub 2 が見つかりません")
    hub = json.loads(r.stdout)
    print(f"基準 Hub 2 (…{hub['mac'][-5:]}): {hub['temperature_c']}℃ {hub['humidity_pct']}%")
    since = int(time.time() * 1000) - WINDOW_MIN * 60000
    for i in ids:
        # いま付いているセンサーの測定だけ (差し替えた直後に、前の個体の値を混ぜない)
        sensor = sql("SELECT sensor_id FROM devices WHERE id = ?", i)[0]["sensor_id"]
        rows = sql("SELECT temperature_c AS t, humidity_pct AS h FROM samples WHERE device_id = ? "
                   "AND recorded_at > ? AND temperature_c IS NOT NULL AND sensor_id IS ?", i, since, sensor)
        if len(rows) < WINDOW_MIN // 2:
            print(f"{i}: 直近 {WINDOW_MIN} 分の測定が {len(rows)} 件しかないので出しません")
            continue
        ts, hs = [x["t"] for x in rows], [x["h"] for x in rows]
        dt = round(hub["temperature_c"] - statistics.mean(ts), 2)
        dh = round(hub["humidity_pct"] - statistics.mean(hs), 2)
        print(f"{i}: 平均 {statistics.mean(ts):.2f}℃ {statistics.mean(hs):.1f}% → 補正 {dt:+}℃ {dh:+}%")
        if max(ts) - min(ts) > 0.5 or max(hs) - min(hs) > 3:
            print("  まだ値が動いています。落ち着いてからやり直してください (入れません)")
        elif abs(dt) > 5:
            print("  差が大きすぎます。並べて置いてあるか確かめてください (入れません)")
        elif a.apply:
            at = int(time.time() * 1000)
            if sensor:
                sql("INSERT OR REPLACE INTO sensors (id, cal_temperature_c, cal_humidity_pct, calibrated_at) "
                    "VALUES (?, ?, ?, ?)", sensor, dt, dh, at)
            else:
                sql("UPDATE devices SET cal_temperature_c = ?, cal_humidity_pct = ?, calibrated_at = ? WHERE id = ?", dt, dh, at, i)
            print("  入れました")


p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
s = p.add_subparsers(required=True)
def cmd(f, *args):
    c = s.add_parser(f.__name__)
    c.set_defaults(f=f)
    for names, kw in args:
        c.add_argument(*names, **kw)
MAC, IDS, FLAG = (["mac"], {}), (["ids"], {"nargs": "+"}), {"action": "store_true"}
cmd(register, MAC, (["name"], {}), (["--tenant"], {"required": True}), (["--renew"], FLAG))
cmd(wifi, MAC)
cmd(latest)
cmd(release, (["image"], {}), (["version"], {}), IDS)
cmd(calibrate, IDS, (["--hub"], {}), (["--apply"], FLAG))
a = p.parse_args()
a.f(a)
