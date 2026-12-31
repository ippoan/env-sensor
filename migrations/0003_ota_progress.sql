-- 更新の進み具合 (0〜100) と、だめだったときの理由。どちらも端末の報告
ALTER TABLE devices ADD COLUMN ota_percent INTEGER;
ALTER TABLE devices ADD COLUMN ota_error TEXT;
