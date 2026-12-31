import { applyD1Migrations, createExecutionContext, env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Alc, parseReport, type Env } from "../src/index";

const e = env as unknown as Env & { MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const TOKENS = { a: "aa".repeat(32), b: "bb".repeat(32) };
const MAC = { a: "00000000000a", b: "00000000000b" };
const SHA = "cd".repeat(32);

async function hash(t: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const report = (over: object = {}) => ({
  mac: MAC.a, boot: 4294967295, version: "0.1.0+aaa", slot: "ota_0",
  samples: [{ seq: 0, age_ms: 60000, temperature_c: 19.12, humidity_pct: 57.5, pressure_hpa: null }],
  ...over,
});
const post = (token: string, body: unknown) =>
  SELF.fetch("https://env.test/v1/measurements", {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

beforeEach(async () => {
  await applyD1Migrations(e.DB, e.MIGRATIONS);
  await e.DB.batch([
    ...["a", "b"].map((id) => e.DB.prepare("DELETE FROM samples WHERE device_id = ?").bind(id)),
    e.DB.prepare("DELETE FROM devices"), e.DB.prepare("DELETE FROM firmware"),
  ]);
  for (const id of ["a", "b"] as const) {
    await e.DB.prepare("INSERT INTO devices (id, name, token_hash) VALUES (?, ?, ?)")
      .bind(id, id, await hash(TOKENS[id])).run();
  }
});

describe("measurements", () => {
  it("記録し、再送は 1 件のまま。校正は読むときに足す", async () => {
    const t0 = Date.now();
    expect(await (await post(TOKENS.a, report())).json()).toEqual({ ok: true, ota: null, wifi: null });
    expect((await post(TOKENS.a, report())).status).toBe(200);
    const raw = await e.DB.prepare("SELECT * FROM samples").all();
    expect(raw.results).toHaveLength(1);
    expect(Math.abs(Number(raw.results[0].recorded_at) - (t0 - 60000))).toBeLessThan(5000);
    await e.DB.prepare("UPDATE devices SET cal_temperature_c = -0.4, cal_humidity_pct = 60 WHERE id='a'").run();
    expect(await e.DB.prepare("SELECT temperature_c, humidity_pct, pressure_hpa FROM readings").first())
      .toEqual({ temperature_c: 18.72, humidity_pct: 100, pressure_hpa: null });
  });

  it("鍵が無い・違うなら 401、形が違えば 400、大きすぎれば 413", async () => {
    expect((await post("zz", report())).status).toBe(401);
    expect((await post("cc".repeat(32), report())).status).toBe(401);
    expect((await post(TOKENS.a, "{")).status).toBe(400);
    expect((await post(TOKENS.a, "x".repeat(70000))).status).toBe(413);
  });

  it("鍵と機体は 1 対 1。別の機体が同じ鍵で来ても、同じ機体が別の鍵で来ても断る", async () => {
    expect((await post(TOKENS.a, report())).status).toBe(200);
    expect((await post(TOKENS.a, report({ mac: MAC.b }))).status).toBe(409);
    expect((await post(TOKENS.b, report())).status).toBe(409);
    expect((await post(TOKENS.b, report({ mac: MAC.b }))).status).toBe(200);
  });
});

describe("ota", () => {
  beforeEach(async () => {
    await e.FIRMWARE.put(`${SHA}.bin`, "image");
    await e.DB.prepare("INSERT INTO firmware VALUES ('0.1.0+bbb', ?, 5, 0)").bind(SHA).run();
    await e.DB.prepare("UPDATE devices SET target_version = '0.1.0+bbb' WHERE id = 'a'").run();
  });

  it("指示した 1 台だけに 3 回まで配り、版が合えば配らない", async () => {
    const ota = async (t: string, over = {}) =>
      ((await (await post(t, report(over))).json()) as { ota: { url: string } | null }).ota;
    expect(await ota(TOKENS.b, { mac: MAC.b })).toBeNull();
    expect(await ota(TOKENS.a, { version: "0.1.0+bbb" })).toBeNull();
    const first = await ota(TOKENS.a);
    expect(first?.url).toBe(`https://env.test/v1/firmware/${SHA}.bin`);
    const image = await SELF.fetch(first!.url);
    expect(image.headers.get("Content-Length")).toBe("5");
    expect(await image.text()).toBe("image");
    expect(await ota(TOKENS.a)).not.toBeNull();
    expect(await ota(TOKENS.a)).not.toBeNull();
    expect(await ota(TOKENS.a)).toBeNull();
  });

  it("無いイメージと知らない口は 404", async () => {
    for (const p of [`/v1/firmware/${"00".repeat(32)}.bin`, "/", "/v1/firmware/../x"]) {
      expect((await SELF.fetch(`https://env.test${p}`)).status).toBe(404);
    }
  });
});

describe("register", () => {
  const alc = () => new Alc(createExecutionContext(), e);
  const mac = "0000000000cc";
  it("登録した鍵で送れる。入れ直すと前の鍵は使えない。ほかのテナントは奪えない", async () => {
    const [t1, t2] = ["11".repeat(32), "22".repeat(32)];
    expect(await alc().register("t1", mac, "釧路", t1)).toBe(true);
    expect((await post(t1, report({ mac }))).status).toBe(200);
    expect(await alc().register("t2", mac, "x", t2)).toBe(false);
    expect((await post(t2, report({ mac }))).status).toBe(401);
    expect(await alc().register("t1", mac, "帯広", t2)).toBe(true);
    expect((await post(t1, report({ mac }))).status).toBe(401);
    expect((await post(t2, report({ mac }))).status).toBe(200);
    expect((await alc().devices("t1")).map((d) => d.name)).toEqual(["帯広"]);
    expect(await e.DB.prepare("SELECT token_hash FROM devices WHERE id = ?").bind(mac).first("token_hash")).not.toBe(t2);
  });
});

describe("wifi", () => {
  const alc = () => new Alc(createExecutionContext(), e);
  beforeEach(async () => {
    await e.DB.prepare("UPDATE devices SET tenant_id = 't-' || id, mac = ? || id").bind("00000000000").run();
  });
  const viaHttp = async (over = {}) =>
    ((await (await post(TOKENS.a, report(over))).json()) as { wifi: unknown }).wifi;

  it("どちらの道でも同じものを渡し、結果が出たらパスワードを消す", async () => {
    expect(await alc().setWifi("t-a", "a", "店 の AP", "p w")).toBe(1);
    const offer = { rev: 1, wifi: { ssid: "店 の AP", password: "p w" } };
    expect(await viaHttp()).toEqual(offer);
    expect(await alc().usb("t-a", MAC.a, null)).toEqual(offer);
    // 古い番号の結果は効かない
    expect(await viaHttp({ wifi_result: { rev: 0, ok: true } })).toEqual(offer);
    expect(await alc().usb("t-a", MAC.a, { rev: 1, ok: false })).toBeNull();
    expect(await viaHttp()).toBeNull();
    expect(await e.DB.prepare("SELECT wifi_password, wifi_state FROM devices WHERE id='a'").first())
      .toEqual({ wifi_password: null, wifi_state: "failed" });
    await alc().setWifi("t-a", "a", "x", "");
    expect(await viaHttp({ wifi_result: { rev: 2, ok: true } })).toBeNull();
    expect((await alc().devices("t-a"))[0]).toMatchObject({ wifi_state: "ok", temperature_c: 19.12 });
  });

  it("ほかのテナントの端末には触れず、一覧にパスワードを出さない", async () => {
    expect(await alc().setWifi("t-b", "a", "x", "secret")).toBeNull();
    await alc().setWifi("t-a", "a", "x", "secret");
    expect(await alc().usb("t-b", MAC.a, null)).toBeNull();
    const list = await alc().devices("t-a");
    expect(list.map((d) => d.id)).toEqual(["a"]);
    expect(JSON.stringify(list)).not.toContain("secret");
  });

  it("7 日渡せなければ消す", async () => {
    await alc().setWifi("t-a", "a", "x", "secret");
    await e.DB.prepare("UPDATE devices SET wifi_at = 1").run();
    expect(await viaHttp()).toBeNull();
    expect((await alc().devices("t-a"))[0].wifi_state).toBe("expired");
    expect(await e.DB.prepare("SELECT wifi_password FROM devices WHERE id='a'").first("wifi_password")).toBeNull();
  });
});

it("parseReport は形の違うものを断る", () => {
  expect(parseReport(JSON.stringify(report()))).not.toBeNull();
  for (const bad of [
    null, 1, report({ mac: "AA" }), report({ boot: -1 }), report({ version: "" }), report({ samples: {} }),
    report({ samples: Array(101).fill(report().samples[0]) }),
    report({ samples: [{ seq: 0, age_ms: 0, temperature_c: "1", humidity_pct: null, pressure_hpa: null }] }),
    report({ samples: [null] }), report({ wifi_result: { rev: 1 } }),
  ]) expect(parseReport(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull();
});
