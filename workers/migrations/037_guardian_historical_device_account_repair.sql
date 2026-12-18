-- D-076：只锁定已经通过固定证据审计的历史设备日发布，不改原始账。
CREATE TABLE device_account_history_repairs_v2 (
  profile_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  date TEXT NOT NULL CHECK(date = '2026-12-15'),
  proof_hash TEXT NOT NULL CHECK(length(proof_hash) = 64),
  prior_manifest_id TEXT NOT NULL REFERENCES device_account_manifests_v2(id),
  repair_manifest_id TEXT NOT NULL REFERENCES device_account_manifests_v2(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(profile_id, device_id, date)
);

CREATE TRIGGER device_account_history_repair_insert_guard_v2
BEFORE INSERT ON device_account_heads_v2
WHEN EXISTS (
  SELECT 1 FROM device_account_history_repairs_v2 r
  WHERE r.profile_id=NEW.profile_id AND r.device_id=NEW.device_id AND r.date=NEW.date
    AND r.repair_manifest_id<>NEW.manifest_id
)
BEGIN
  SELECT RAISE(ABORT, 'DEVICE_ACCOUNT_HISTORICAL_REPAIR_FROZEN');
END;

CREATE TRIGGER device_account_history_repair_update_guard_v2
BEFORE UPDATE ON device_account_heads_v2
WHEN EXISTS (
  SELECT 1 FROM device_account_history_repairs_v2 r
  WHERE r.profile_id=NEW.profile_id AND r.device_id=NEW.device_id AND r.date=NEW.date
    AND r.repair_manifest_id<>NEW.manifest_id
)
BEGIN
  SELECT RAISE(ABORT, 'DEVICE_ACCOUNT_HISTORICAL_REPAIR_FROZEN');
END;
