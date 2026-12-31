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
}

interface Report {
  mac: string;
  boot: number;
  version: string;
  slot: string;
  samples: Sample[];
  wifi_result: WifiResult | null;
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
  if (wifiResult === undefined) return null;
  const out: Sample[] = [];
  for (const s of samples) {
    const values = [s?.temperature_c, s?.humidity_pct, s?.pressure_hpa];
    if (!isCount(s?.seq) || !isCount(s?.age_ms) || !values.every(isValue)) return null;
    out.push({ seq: s.seq, age_ms: s.age_ms, values });
  }
  return { mac, boot, version, slot, samples: out, wifi_result: wifiResult };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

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

  const offer =
    device.sha256 !== null &&
    device.target_version !== report.version &&
    device.ota_offers < MAX_OTA_OFFERS;

  const insert = env.DB.prepare(
    `INSERT INTO samples (device_id, boot, seq, recorded_at, temperature_c, humidity_pct, pressure_hpa)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE devices SET version = ?, slot = ?, last_seen_at = ?, ota_offers = ota_offers + ? WHERE id = ?`,
    ).bind(report.version, report.slot, now, offer ? 1 : 0, device.id),
    ...report.samples.map((s) =>
      insert.bind(device.id, report.boot, s.seq, now - s.age_ms, ...s.values),
    ),
  ]);

  const url = `${new URL(request.url).origin}/v1/firmware/${device.sha256}.bin`;
  return Response.json({
    ok: true,
    ota: offer ? { version: device.target_version, url } : null,
    wifi: await exchangeWifi(env.DB, device.id, report.wifi_result, now),
  });
}

/** イメージに秘密は入っていない (Wi-Fi と鍵は端末の NVS)。名前は中身のハッシュ */
async function firmware(name: string, env: Env): Promise<Response> {
  const object = await env.FIRMWARE.get(name);
  if (!object) return error("not_found", 404);
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
      // 端末は届いたバイトをそのまま flash へ書く。途中で圧縮・変換させない
      "Cache-Control": "no-transform, max-age=3600",
    },
  });
}

export interface DeviceView {
  id: string;
  name: string;
  version: string | null;
  last_seen_at: number | null;
  wifi_ssid: string | null;
  wifi_state: string | null;
  wifi_at: number | null;
  recorded_at: number | null;
  temperature_c: number | null;
  humidity_pct: number | null;
  pressure_hpa: number | null;
}

/**
 * alc-app の server route が使う口 (service binding)。`tenantId` は**呼び出し側が introspect した値**だけを渡す。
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
      `SELECT d.id, d.name, d.version, d.last_seen_at, d.wifi_ssid, d.wifi_state, d.wifi_at,
              r.recorded_at, r.temperature_c, r.humidity_pct, r.pressure_hpa
       FROM devices d LEFT JOIN readings r ON r.device_id = d.id
         AND r.recorded_at = (SELECT max(recorded_at) FROM samples WHERE device_id = d.id)
       WHERE d.tenant_id = ? GROUP BY d.id ORDER BY d.name`,
    )
      .bind(tenantId)
      .all<DeviceView>();
    return results;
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
    if (request.method === "GET" && image) return firmware(image, env);
    return error("not_found", 404);
  },
} satisfies ExportedHandler<Env>;
