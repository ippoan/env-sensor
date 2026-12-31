-- 端末。鍵そのものは持たず SHA-256 だけを置く
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  -- 最初に送ってきた機体の MAC。以後ほかの機体が同じ鍵で送ったら断る
  mac TEXT UNIQUE,
  version TEXT,
  slot TEXT,
  last_seen_at INTEGER,
  -- 更新の指示。version と違うあいだ、送信の返事で配る (端末ごと)
  target_version TEXT REFERENCES firmware(version),
  -- target_version を配った回数。起動できない版を配り続けないための上限に使う
  ota_offers INTEGER NOT NULL DEFAULT 0,
  -- 校正 (基準の値 − 端末の値)。測定は生のまま残し、読むときに足す
  cal_temperature_c REAL NOT NULL DEFAULT 0,
  cal_humidity_pct REAL NOT NULL DEFAULT 0
);

CREATE TABLE firmware (
  version TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- (boot, seq) は端末の再送を 1 件にまとめるための番号
CREATE TABLE samples (
  device_id TEXT NOT NULL REFERENCES devices(id),
  boot INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  temperature_c REAL,
  humidity_pct REAL,
  pressure_hpa REAL,
  PRIMARY KEY (device_id, boot, seq)
) WITHOUT ROWID;
CREATE INDEX samples_by_time ON samples (device_id, recorded_at);

-- 校正を足した値。読む側はこちらを使う
CREATE VIEW readings AS
SELECT s.device_id, d.name, s.recorded_at,
       round(s.temperature_c + d.cal_temperature_c, 2) AS temperature_c,
       round(min(100, max(0, s.humidity_pct + d.cal_humidity_pct)), 2) AS humidity_pct,
       s.pressure_hpa
FROM samples s JOIN devices d ON d.id = s.device_id;
