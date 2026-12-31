"""SwitchBot Hub 2 の温湿度を BLE の放送から 1 回読む (接続しないので、アプリや他の機と取り合わない)。

使い方: hub2.py [MAC の末尾]。省略時は一番電波の強い 1 台。結果は JSON 1 行。
バイトの位置は pySwitchbot の hub2 の解釈と同じで、2026-12-31 に実機の表示と照合した。
"""
import asyncio, json, sys
from bleak import BleakScanner

COMPANY, SERVICE = 0x0969, "0000fd3d-0000-1000-8000-00805f9b34fb"
want = (sys.argv[1] if len(sys.argv) > 1 else "").upper()
seen = {}


def on_adv(device, adv):
    m, s = adv.manufacturer_data.get(COMPANY), adv.service_data.get(SERVICE)
    # サービスデータの先頭 'v' (0x76) が Hub 2 の印
    if not m or len(m) < 16 or not s or s[0] & 0x7F != 0x76 or not device.address.upper().endswith(want):
        return
    t = (m[14] & 0x7F) + (m[13] & 0x0F) / 10
    seen[device.address] = dict(mac=device.address, rssi=adv.rssi,
                                temperature_c=t if m[14] & 0x80 else -t, humidity_pct=m[15] & 0x7F)


async def main():
    async with BleakScanner(on_adv):
        await asyncio.sleep(15)
    if not seen:
        sys.exit("Hub 2 の放送が聞こえません")
    print(json.dumps(max(seen.values(), key=lambda v: v["rssi"])))


asyncio.run(main())
