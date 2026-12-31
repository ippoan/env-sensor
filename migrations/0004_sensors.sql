-- 校正は本体でなくセンサー (ENV III) の個体に付ける。差し替えても前の補正をかけず、戻せば元の補正に戻る。
-- 行があるのは校正した個体だけ。番号を送らない古い版の測定には、これまでどおり devices の補正を使う
CREATE TABLE sensors (
  id TEXT PRIMARY KEY,
  cal_temperature_c REAL NOT NULL,
  cal_humidity_pct REAL NOT NULL,
  calibrated_at INTEGER NOT NULL
);
ALTER TABLE devices ADD COLUMN sensor_id TEXT;
ALTER TABLE devices ADD COLUMN calibrated_at INTEGER;
-- これまでに校正したのは 2026-12-31 18:37 JST の 1 回だけ
UPDATE devices SET calibrated_at = 1798709848000 WHERE cal_temperature_c <> 0 OR cal_humidity_pct <> 0;
ALTER TABLE samples ADD COLUMN sensor_id TEXT;

DROP VIEW readings;
CREATE VIEW readings AS
SELECT s.device_id, d.name, s.recorded_at, s.sensor_id,
       round(s.temperature_c + CASE WHEN s.sensor_id IS NULL THEN d.cal_temperature_c ELSE coalesce(c.cal_temperature_c, 0) END, 2) AS temperature_c,
       round(min(100, max(0, s.humidity_pct + CASE WHEN s.sensor_id IS NULL THEN d.cal_humidity_pct ELSE coalesce(c.cal_humidity_pct, 0) END)), 2) AS humidity_pct,
       s.pressure_hpa
FROM samples s JOIN devices d ON d.id = s.device_id LEFT JOIN sensors c ON c.id = s.sensor_id;
