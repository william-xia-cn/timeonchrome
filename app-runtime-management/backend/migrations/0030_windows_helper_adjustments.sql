-- 仅定义人工确认记录，不预置家庭、设备或更正。原发布和原始事实不可改。
CREATE TABLE runtime_helper_adjustments_v1 (
  manifest_id TEXT PRIMARY KEY REFERENCES runtime_application_account_manifests_v1(id),
  manifest_hash TEXT NOT NULL,
  native_id TEXT NOT NULL CHECK(length(native_id)>0),
  expected_seconds INTEGER NOT NULL CHECK(expected_seconds>0),
  keep_hour INTEGER CHECK(keep_hour BETWEEN 0 AND 23),
  reason TEXT NOT NULL CHECK(length(trim(reason))>0),
  recorded_at INTEGER NOT NULL CHECK(recorded_at>0)
);
CREATE TABLE runtime_helper_retractions_v1 (
  manifest_id TEXT PRIMARY KEY REFERENCES runtime_helper_adjustments_v1(manifest_id),
  reason TEXT NOT NULL CHECK(length(trim(reason))>0),
  recorded_at INTEGER NOT NULL CHECK(recorded_at>0)
);
CREATE TRIGGER helper_check BEFORE INSERT ON runtime_helper_adjustments_v1
WHEN EXISTS(SELECT 1 FROM runtime_helper_adjustments_v1 WHERE manifest_id=NEW.manifest_id)
 OR NOT EXISTS(
  SELECT 1 FROM runtime_application_account_publications_v1 p
  JOIN runtime_application_account_manifests_v1 s ON s.id=p.manifest_id
  JOIN runtime_machines_v2 m ON p.machine_id=m.id AND m.account_id=p.account_id
  WHERE p.manifest_id=NEW.manifest_id AND s.manifest_hash=NEW.manifest_hash AND m.platform='windows'
    AND s.state='received' AND p.revision=s.revision AND s.child_id=p.child_id AND s.account_id=p.account_id
    AND s.machine_id=p.machine_id AND s.local_user_id=p.local_user_id AND s.date=p.date
    AND s.assignment_version=p.assignment_version)
BEGIN SELECT RAISE(ABORT,'HELPER_PUBLICATION_MISMATCH'); END;
CREATE TRIGGER helper_retract_check BEFORE INSERT ON runtime_helper_retractions_v1
WHEN EXISTS(SELECT 1 FROM runtime_helper_retractions_v1 WHERE manifest_id=NEW.manifest_id)
 OR NOT EXISTS(SELECT 1 FROM runtime_helper_adjustments_v1 WHERE manifest_id=NEW.manifest_id AND recorded_at<=NEW.recorded_at)
BEGIN SELECT RAISE(ABORT,'HELPER_RETRACTION_MISMATCH'); END;
CREATE TRIGGER helper_tick AFTER INSERT ON runtime_helper_adjustments_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 SELECT account_id,child_id,1 FROM runtime_application_account_manifests_v1 WHERE id=NEW.manifest_id
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER helper_retract_tick AFTER INSERT ON runtime_helper_retractions_v1
BEGIN
 UPDATE effective_app_clock_v1 SET revision=revision+1 WHERE (account,child) IN
 (SELECT account_id,child_id FROM runtime_application_account_manifests_v1 WHERE id=NEW.manifest_id);
END;
CREATE TRIGGER helper_no_update BEFORE UPDATE ON runtime_helper_adjustments_v1
BEGIN SELECT RAISE(ABORT,'HELPER_APPEND_ONLY'); END;
CREATE TRIGGER helper_no_delete BEFORE DELETE ON runtime_helper_adjustments_v1
BEGIN SELECT RAISE(ABORT,'HELPER_APPEND_ONLY'); END;
CREATE TRIGGER helper_no_rewrite BEFORE UPDATE ON runtime_helper_retractions_v1
BEGIN SELECT RAISE(ABORT,'HELPER_APPEND_ONLY'); END;
CREATE TRIGGER helper_no_unretract BEFORE DELETE ON runtime_helper_retractions_v1
BEGIN SELECT RAISE(ABORT,'HELPER_APPEND_ONLY'); END;
