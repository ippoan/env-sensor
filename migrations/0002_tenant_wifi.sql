-- 持ち主。alc-app の管理画面は自分のテナントの端末だけを見る・変える (NULL はどこからも見えない)
ALTER TABLE devices ADD COLUMN tenant_id TEXT;
-- 次に入れる Wi-Fi。端末ごとに 1 件だけ預かり、結果が出たらパスワードを消す
ALTER TABLE devices ADD COLUMN wifi_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN wifi_ssid TEXT;
ALTER TABLE devices ADD COLUMN wifi_password TEXT;
-- pending (渡すまで) / ok / failed / expired
ALTER TABLE devices ADD COLUMN wifi_state TEXT;
ALTER TABLE devices ADD COLUMN wifi_at INTEGER;
