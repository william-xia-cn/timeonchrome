CREATE TABLE effective_web_decisions_v1 (
 id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
 profile_version INTEGER, host TEXT, request_id TEXT, client_id TEXT, decision TEXT NOT NULL, at_ms INTEGER NOT NULL,
 CHECK(host IS NOT NULL OR request_id IS NOT NULL)
);
CREATE UNIQUE INDEX web_effective_save ON effective_web_decisions_v1(profile_id,profile_version,host);
CREATE INDEX web_effective_week ON effective_web_decisions_v1(profile_id,at_ms);
CREATE TABLE effective_web_clock_v1(profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE, revision INTEGER NOT NULL);
CREATE TRIGGER web_effective_raw_0 AFTER INSERT ON usage_segments_v1
WHEN EXISTS(SELECT 1 FROM device_account_heads_v2 WHERE profile_id=NEW.profile_id AND device_id=NEW.device_id AND date=NEW.date)
 OR EXISTS(SELECT 1 FROM effective_web_decisions_v1 WHERE profile_id=NEW.profile_id)
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=NEW.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_raw_1 AFTER UPDATE ON usage_segments_v1
WHEN EXISTS(SELECT 1 FROM device_account_heads_v2 WHERE profile_id=NEW.profile_id AND device_id=NEW.device_id AND date=NEW.date)
 OR EXISTS(SELECT 1 FROM effective_web_decisions_v1 WHERE profile_id=NEW.profile_id)
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=NEW.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_raw_2 AFTER DELETE ON usage_segments_v1
WHEN EXISTS(SELECT 1 FROM device_account_heads_v2 WHERE profile_id=OLD.profile_id AND device_id=OLD.device_id AND date=OLD.date)
 OR EXISTS(SELECT 1 FROM effective_web_decisions_v1 WHERE profile_id=OLD.profile_id)
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=OLD.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_clock_0 AFTER INSERT ON effective_web_decisions_v1
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=NEW.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_clock_1 AFTER INSERT ON device_account_heads_v2
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=NEW.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_clock_2 AFTER UPDATE ON device_account_heads_v2
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=NEW.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_clock_3 AFTER DELETE ON device_account_heads_v2
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=OLD.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_clock_4 AFTER INSERT ON usage_segment_corrections_v1
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=NEW.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_clock_5 AFTER DELETE ON usage_segment_corrections_v1
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=OLD.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER web_effective_clock_6 AFTER UPDATE ON usage_segment_corrections_v1
BEGIN
 INSERT INTO effective_web_clock_v1(profile_id,revision)
 SELECT id,1 FROM profiles WHERE id=NEW.profile_id
 ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;
END;

-- 只有明确保存事务才创建决定，单纯应用迁移或旧审核 UPDATE 不会重算。
CREATE UNIQUE INDEX web_effective_request ON effective_web_decisions_v1(profile_id,profile_version,request_id);
CREATE TABLE effective_web_week_v1(
 profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
 week TEXT NOT NULL, activated_at INTEGER NOT NULL, PRIMARY KEY(profile_id,week)
);
CREATE TABLE effective_web_client_v1(
 profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, device_id TEXT NOT NULL,
 week TEXT NOT NULL, client_version TEXT NOT NULL, revision INTEGER NOT NULL,
 challenge TEXT, issued INTEGER NOT NULL, adopted INTEGER,
 PRIMARY KEY(profile_id,device_id)
);
CREATE TRIGGER effective_reset_device AFTER UPDATE OF device_token,profile_id,status,monitoring_enabled ON devices
WHEN NEW.device_token IS NOT OLD.device_token OR NEW.profile_id IS NOT OLD.profile_id
 OR NEW.status IS NOT OLD.status OR NEW.monitoring_enabled IS NOT OLD.monitoring_enabled
BEGIN
 DELETE FROM effective_web_client_v1 WHERE device_id=OLD.id;
END;
CREATE TRIGGER effective_remove_device AFTER DELETE ON devices
BEGIN
 DELETE FROM effective_web_client_v1 WHERE device_id=OLD.id;
END;
CREATE TRIGGER effective_version_device AFTER UPDATE OF extension_version ON device_account_capabilities_v2
WHEN NEW.extension_version IS NOT OLD.extension_version
BEGIN
 DELETE FROM effective_web_client_v1 WHERE profile_id=OLD.profile_id AND device_id=OLD.device_id;
END;
