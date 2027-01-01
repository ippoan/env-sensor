/**
 * 環境センサー端末の受け口。公開の口は 2 つだけで、どちらも端末が使う。
 *
 * - `POST /v1/measurements` — 測定の受け取り。返事に更新の指示を載せる
 * - `GET /v1/firmware/<sha256>.bin` — 更新のイメージ
 *
 * 端末の登録・校正・版の配信は `tools/env.py` が D1 / R2 を直接触る。alc-app の画面が使う口は
 * {@link Alc} (service binding の RPC。**URL からは届かない**)。
 *
 * # Wi-Fi の入れ替え
 *
 * 画面で入れた Wi-Fi は端末ごとに 1 件だけ預かる。渡す道は 2 つ — 送信の返事と、USB でつないだ PC の
 * alc-app — で、どちらも同じ番号 (`rev`) の同じ中身を渡す。端末は同じ番号を 2 度試さない。
 */
import { WorkerEntrypoint } from "cloudflare:workers";

export interface Env {
  DB: D1Database;
  FIRMWARE: R2Bucket;
}

/** 1 回の本文の上限。端末は 50 件ずつ (約 6KB) 送る */
const MAX_BODY = 64 * 1024;
const MAX_SAMPLES = 100;
/** 同じ版を配る回数の上限。起動できずに戻ってくる機体へ配り続けない */
const MAX_OTA_OFFERS = 3;
/** ファームの配布元 (ippoan/alc-app-s3 の CI が Pages に置く) */
const RELEASE_BASE = "https://ippoan.github.io/alc-app-s3/";
/** 端末の OTA スロットの大きさ */
const MAX_IMAGE = 3 * 1024 * 1024;

/** 渡せないまま預かる Wi-Fi の期限 */
const WIFI_TTL_MS = 7 * 24 * 3600 * 1000;

export interface WifiOffer {
  rev: number;
  wifi: { ssid: string; password: string };
}
export interface WifiResult {
  rev: number;
  ok: boolean;
}

interface Sample {
  seq: number;
  age_ms: number;
  values: (number | null)[];
  /** 測ったセンサーの個体 (`sht30-0123abcd`)。古い版の端末は送らない */
  sensor: string | null;
}

interface Report {
  mac: string;
  boot: number;
  version: string;
  slot: string;
  samples: Sample[];
  wifi_result: WifiResult | null;
  /** 更新中の % か、失敗の理由。古い版の端末は送らない */
  ota: { percent: number } | { error: string } | null;
}

interface DeviceRow {
  id: string;
  mac: string | null;
  target_version: string | null;
  ota_offers: number;
  sha256: string | null;
}

interface WifiRow {
  wifi_rev: number;
  wifi_ssid: string;
  wifi_password: string;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isValue = (v: unknown): v is number | null =>
  v === null || (typeof v === "number" && Number.isFinite(v));
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;

/** 端末からの Wi-Fi の結果。無し (null / 省略) は null、形が違えば undefined */
export function parseWifiResult(v: unknown): WifiResult | null | undefined {
  if (v === undefined || v === null) return null;
  const { rev, ok } = v as Record<string, unknown>;
  return isCount(rev) && typeof ok === "boolean" ? { rev, ok } : undefined;
}

/** 更新の進み具合。無しは null、形が違えば undefined */
function parseOta(v: unknown): Report["ota"] | undefined {
  if (v === undefined || v === null) return null;
  const { percent, error } = v as Record<string, unknown>;
  if (isCount(percent) && percent <= 100) return { percent };
  return typeof error === "string" ? { error: error.slice(0, 200) } : undefined;
}

/** 本文を検査する。1 か所でも形が違えば全部断る (端末の不具合を黙って飲み込まない) */
export function parseReport(text: string): Report | null {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const { mac, boot, version, slot, samples } = body ?? {};
  if (typeof mac !== "string" || !/^[0-9a-f]{12}$/.test(mac)) return null;
  if (!isCount(boot) || !isText(version) || !isText(slot)) return null;
  if (!Array.isArray(samples) || samples.length > MAX_SAMPLES) return null;
  const wifiResult = parseWifiResult(body.wifi_result);
  const ota = parseOta(body.ota);
  if (wifiResult === undefined || ota === undefined) return null;
  const out: Sample[] = [];
  for (const s of samples) {
    const values = [s?.temperature_c, s?.humidity_pct, s?.pressure_hpa];
    const sensor = s?.sensor ?? null;
    if (!isCount(s?.seq) || !isCount(s?.age_ms) || !values.every(isValue)) return null;
    if (sensor !== null && !/^(sht30|qmp6988)-[0-9a-f]{8}$/.test(sensor)) return null;
    out.push({ seq: s.seq, age_ms: s.age_ms, values, sensor });
  }
  return { mac, boot, version, slot, samples: out, wifi_result: wifiResult, ota };
}

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

const hex = (digest: ArrayBuffer) =>
  [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");

const error = (code: string, status: number) => Response.json({ error: code }, { status });

/** 結果を控えてパスワードを消し、まだ渡すものがあれば返す (2 つの道の共通) */
async function exchangeWifi(
  db: D1Database,
  id: string,
  result: WifiResult | null,
  now: number,
): Promise<WifiOffer | null> {
  if (result) {
    await db
      .prepare(
        `UPDATE devices SET wifi_state = ?, wifi_password = NULL, wifi_at = ?
         WHERE id = ? AND wifi_rev = ? AND wifi_state = 'pending'`,
      )
      .bind(result.ok ? "ok" : "failed", now, id, result.rev)
      .run();
  }
  const row = await db
    .prepare(
      `SELECT wifi_rev, wifi_ssid, wifi_password FROM devices
       WHERE id = ? AND wifi_state = 'pending' AND wifi_at > ?`,
    )
    .bind(id, now - WIFI_TTL_MS)
    .first<WifiRow>();
  return row && { rev: row.wifi_rev, wifi: { ssid: row.wifi_ssid, password: row.wifi_password } };
}

async function receive(request: Request, env: Env, now: number): Promise<Response> {
  const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) return error("unauthorized", 401);
  const device = await env.DB.prepare(
    `SELECT d.id, d.mac, d.target_version, d.ota_offers, f.sha256
     FROM devices d LEFT JOIN firmware f ON f.version = d.target_version
     WHERE d.token_hash = ?`,
  )
    .bind(await sha256Hex(token))
    .first<DeviceRow>();
  if (!device) return error("unauthorized", 401);

  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return error("too_large", 413);
  const text = await request.text();
  if (text.length > MAX_BODY) return error("too_large", 413);
  const report = parseReport(text);
  if (!report) return error("invalid_body", 400);

  // 鍵と機体を 1 対 1 にする。同じ鍵を 2 台に入れると、測定も更新の指示も混ざる
  if (device.mac === null) {
    // ほぼ同時に来た 2 台のうち 1 台だけが通る。別の鍵で登録済みの MAC も弾く
    const claimed = await env.DB.prepare(
      `UPDATE devices SET mac = ?1 WHERE id = ?2 AND mac IS NULL
       AND NOT EXISTS (SELECT 1 FROM devices WHERE mac = ?1)`,
    )
      .bind(report.mac, device.id)
      .run();
    if (claimed.meta.changes === 0) return error("mac_mismatch", 409);
  } else if (device.mac !== report.mac) {
    console.log(`[mac_mismatch] device=${device.id}`);
    return error("mac_mismatch", 409);
  }

  const percent = report.ota && "percent" in report.ota ? report.ota.percent : null;
  // 更新中の端末には重ねて配らない
  const offer =
    percent === null &&
    device.sha256 !== null &&
    device.target_version !== report.version &&
    device.ota_offers < MAX_OTA_OFFERS;

  const insert = env.DB.prepare(
    `INSERT INTO samples (device_id, boot, seq, recorded_at, temperature_c, humidity_pct, pressure_hpa, sensor_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  const sensor = report.samples.filter((s) => s.sensor).at(-1)?.sensor;
  await env.DB.batch([
    // 番号を初めて送ってきた端末: 本体に付いていた補正を、いま付いているセンサーへ移す
    ...(sensor
      ? [
          env.DB.prepare(
            `INSERT INTO sensors (id, cal_temperature_c, cal_humidity_pct, calibrated_at)
             SELECT ?, cal_temperature_c, cal_humidity_pct, calibrated_at FROM devices
             WHERE id = ? AND sensor_id IS NULL AND calibrated_at IS NOT NULL ON CONFLICT DO NOTHING`,
          ).bind(sensor, device.id),
          env.DB.prepare("UPDATE devices SET sensor_id = ? WHERE id = ?").bind(sensor, device.id),
        ]
      : []),
    env.DB.prepare(
      `UPDATE devices SET version = ?, slot = ?, last_seen_at = ?, ota_offers = ota_offers + ?,
              ota_percent = ?, ota_error = coalesce(?, ota_error) WHERE id = ?`,
    ).bind(
      report.version,
      report.slot,
      now,
      offer ? 1 : 0,
      percent,
      report.ota && "error" in report.ota ? report.ota.error : null,
      device.id,
    ),
    ...report.samples.map((s) =>
      insert.bind(device.id, report.boot, s.seq, now - s.age_ms, ...s.values, s.sensor),
    ),
  ]);

  const url = `${new URL(request.url).origin}/v1/firmware/${device.sha256}.bin`;
  return Response.json({
    ok: true,
    ota: offer ? { version: device.target_version, url } : null,
    wifi: await exchangeWifi(env.DB, device.id, report.wifi_result, now),
  });
}

/**
 * 配布中の最新のイメージを R2 に取り込み、その版を返す (取り込み済みなら何もしない)。
 * 端末は R2 からだけ取る — 配布元が次の版に替わっても、指示した版がそのまま届く
 */
async function importLatest(env: Env): Promise<string> {
  const get = async (path: string) => {
    const res = await fetch(new URL(path, RELEASE_BASE), { cf: { cacheTtl: 0 } });
    if (!res.ok) throw new Error(`release_unavailable (${res.status})`);
    return res;
  };
  const { version } = await (await get(`manifest-env.json?t=${Date.now()}`)).json<{ version: string }>();
  const known = await env.DB.prepare("SELECT version FROM firmware WHERE version = ?").bind(version).first();
  if (known) return version;
  const sha = version.split("+")[1];
  const image = await (await get(`firmware/alc-hub-atoms3-env-app.bin?v=${sha}`)).arrayBuffer();
  // 版が中身と違うと、入れたあとも配り続けてしまう。端末が名乗る文字列が中に在ることを確かめる
  const bytes = new Uint8Array(image);
  if (!sha || bytes[0] !== 0xe9 || bytes.length > MAX_IMAGE || !new TextDecoder("latin1").decode(bytes).includes(sha)) {
    throw new Error("release_broken");
  }
  const hash = hex(await crypto.subtle.digest("SHA-256", image));
  await env.FIRMWARE.put(`${hash}.bin`, image);
  await env.DB.prepare("INSERT INTO firmware (version, sha256, size, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(version, hash, bytes.length, Date.now())
    .run();
  return version;
}

/** イメージに秘密は入っていない (Wi-Fi と鍵は端末の NVS)。名前は中身のハッシュ */
async function firmware(name: string, env: Env, range: string | null): Promise<Response> {
  // 端末は途切れたら `bytes=<続き>-` で取り直す。その形だけに応える
  const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
  const head = await env.FIRMWARE.head(name);
  if (!head) return error("not_found", 404);
  if (from >= head.size) return error("range", 416);
  const object = await env.FIRMWARE.get(name, { range: { offset: from } });
  if (!object) return error("not_found", 404);
  return new Response(object.body, {
    status: from > 0 ? 206 : 200,
    headers: {
      ...(from > 0 ? { "Content-Range": `bytes ${from}-${head.size - 1}/${head.size}` } : {}),
      "Content-Type": "application/octet-stream",
      "Content-Length": String(head.size - from),
      // 端末は届いたバイトをそのまま flash へ書く。途中で圧縮・変換させない
      "Cache-Control": "no-transform, max-age=3600",
    },
  });
}

export interface DeviceView {
  id: string;
  name: string;
  version: string | null;
  /** 更新の指示。null は指示なし・済み */
  update: "sending" | "failed" | null;
  /** 更新中の % (端末が報告したときだけ) と、直近の失敗の理由 */
  ota_offers: number;
  ota_percent: number | null;
  ota_error: string | null;
  last_seen_at: number | null;
  wifi_ssid: string | null;
  wifi_state: string | null;
  wifi_at: number | null;
  recorded_at: number | null;
  temperature_c: number | null;
  humidity_pct: number | null;
  pressure_hpa: number | null;
  /** いま付いているセンサーの個体 (古い版の端末は null) と、それを校正した時刻 (まだなら null) */
  sensor_id: string | null;
  calibrated_at: number | null;
}

/** 履歴の 1 点: 時刻 (epoch ms)・温度・湿度・気圧。月ぶんを運ぶので名前を付けない */
export type HistoryRow = [number, number | null, number | null, number | null];
/** 履歴を 1 回に返す期間の上限 */
const MAX_HISTORY_MS = 31 * 24 * 3600 * 1000;

/**
 * alc-app の server route と auth-worker の MCP が使う口 (service binding)。`tenantId` は**呼び出し側が introspect した値**だけを渡す。
 * パスワードを返すのは {@link usb} (その端末を USB でつかんでいる PC) だけ。
 */
export class Alc extends WorkerEntrypoint<Env> {
  /** 自分のテナントの端末と最新の値 */
  async devices(tenantId: string): Promise<DeviceView[]> {
    await this.env.DB.prepare(
      `UPDATE devices SET wifi_state = 'expired', wifi_password = NULL WHERE wifi_state = 'pending' AND wifi_at <= ?`,
    )
      .bind(Date.now() - WIFI_TTL_MS)
      .run();
    const { results } = await this.env.DB.prepare(
      `SELECT d.id, d.name, d.version, d.last_seen_at,
              CASE WHEN d.target_version IS NULL OR d.target_version = d.version THEN NULL
                   WHEN d.ota_offers < ${MAX_OTA_OFFERS} OR d.ota_percent IS NOT NULL THEN 'sending' ELSE 'failed' END AS "update",
              d.ota_offers, d.ota_percent, d.ota_error, d.wifi_ssid, d.wifi_state, d.wifi_at,
              r.recorded_at, r.temperature_c, r.humidity_pct, r.pressure_hpa,
              d.sensor_id, CASE WHEN d.sensor_id IS NULL THEN d.calibrated_at
                ELSE (SELECT calibrated_at FROM sensors WHERE id = d.sensor_id) END AS calibrated_at
       FROM devices d LEFT JOIN readings r ON r.device_id = d.id
         AND r.recorded_at = (SELECT max(recorded_at) FROM samples WHERE device_id = d.id)
       WHERE d.tenant_id = ? GROUP BY d.id ORDER BY d.name`,
    )
      .bind(tenantId)
      .all<DeviceView>();
    return results;
  }

  /**
   * 1 台の `from` 以上 `to` 未満の測定 (校正済み、古い順)。`stepMs` ごとの平均にまとめる。0 なら測定そのまま。
   * 端末が無ければ null
   */
  async history(tenantId: string, id: string, from: number, to: number, stepMs: number): Promise<HistoryRow[] | null> {
    if (![from, to, stepMs].every(isCount) || to - from > MAX_HISTORY_MS) throw new Error("invalid_range");
    const device = await this.env.DB.prepare("SELECT id FROM devices WHERE tenant_id = ? AND id = ?").bind(tenantId, id).first();
    if (!device) return null;
    return this.env.DB.prepare(
      `SELECT CAST(recorded_at / ?1 AS INTEGER) * ?1 AS t, round(avg(temperature_c), 2), round(avg(humidity_pct), 2), round(avg(pressure_hpa), 2)
       FROM readings WHERE device_id = ?2 AND recorded_at >= ?3 AND recorded_at < ?4 GROUP BY t ORDER BY t`,
    )
      .bind(stepMs || 1, id, from, to)
      .raw<HistoryRow>();
  }

  /**
   * 端末を登録する。鍵 (小文字 hex 64 文字) は画面が作って USB で端末にも入れる。ここにはハッシュだけを残す。
   * 登録済みなら名前と鍵を入れ直す。ほかのテナントの端末なら false
   */
  async register(tenantId: string, mac: string, name: string, token: string): Promise<boolean> {
    const id = await this.env.DB.prepare(
      `INSERT INTO devices (id, mac, name, token_hash, tenant_id) VALUES (?1, ?1, ?2, ?3, ?4)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, token_hash = excluded.token_hash
         WHERE devices.tenant_id = excluded.tenant_id
       RETURNING id`,
    )
      .bind(mac, name, await sha256Hex(token), tenantId)
      .first("id");
    return id !== null;
  }

  /** 端末の名前を変える。鍵と測定はそのまま。端末が無ければ false */
  async rename(tenantId: string, id: string, name: string): Promise<boolean> {
    const { meta } = await this.env.DB.prepare("UPDATE devices SET name = ? WHERE tenant_id = ? AND id = ?").bind(name, tenantId, id).run();
    return meta.changes > 0;
  }

  /** 配布中の最新の版へ更新させる。端末は次の送信の返事で受け取る。指示した版 (端末が無ければ null) */
  async update(tenantId: string, id: string): Promise<string | null> {
    const version = await importLatest(this.env);
    return await this.env.DB.prepare(
      `UPDATE devices SET target_version = ?, ota_offers = 0, ota_percent = NULL, ota_error = NULL WHERE tenant_id = ? AND id = ? RETURNING target_version`,
    )
      .bind(version, tenantId, id)
      .first<string>("target_version");
  }

  /** 次の Wi-Fi を預かり、その番号を返す。前の分は置き換わる。端末が無ければ null */
  async setWifi(tenantId: string, id: string, ssid: string, password: string): Promise<number | null> {
    return await this.env.DB.prepare(
      `UPDATE devices SET wifi_rev = wifi_rev + 1, wifi_ssid = ?, wifi_password = ?, wifi_state = 'pending', wifi_at = ?
       WHERE tenant_id = ? AND id = ? RETURNING wifi_rev`,
    )
      .bind(ssid, password, Date.now(), tenantId, id)
      .first<number>("wifi_rev");
  }

  /** USB でつないだ PC から: 端末の結果を受け、渡す Wi-Fi があれば返す。知らない端末は null */
  async usb(tenantId: string, mac: string, result: unknown): Promise<WifiOffer | null> {
    const device = await this.env.DB.prepare("SELECT id FROM devices WHERE tenant_id = ? AND mac = ?")
      .bind(tenantId, mac)
      .first<{ id: string }>();
    return device && exchangeWifi(this.env.DB, device.id, parseWifiResult(result) ?? null, Date.now());
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/v1/measurements") {
      return receive(request, env, Date.now());
    }
    const image = /^\/v1\/firmware\/([0-9a-f]{64}\.bin)$/.exec(pathname)?.[1];
    if (request.method === "GET" && image) return firmware(image, env, request.headers.get("Range"));
    return error("not_found", 404);
  },
} satisfies ExportedHandler<Env>;
