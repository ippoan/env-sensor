import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { parseReport, type Env } from "../src/index";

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
    expect(await (await post(TOKENS.a, report())).json()).toEqual({ ok: true, ota: null });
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

it("parseReport は形の違うものを断る", () => {
  expect(parseReport(JSON.stringify(report()))).not.toBeNull();
  for (const bad of [
    null, 1, report({ mac: "AA" }), report({ boot: -1 }), report({ version: "" }), report({ samples: {} }),
    report({ samples: Array(101).fill(report().samples[0]) }),
    report({ samples: [{ seq: 0, age_ms: 0, temperature_c: "1", humidity_pct: null, pressure_hpa: null }] }),
    report({ samples: [null] }),
  ]) expect(parseReport(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull();
});
