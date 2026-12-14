CREATE TABLE effective_app_decisions_v1 (
  account TEXT NOT NULL, child TEXT NOT NULL, machine TEXT NOT NULL, native_id TEXT NOT NULL,
  classification TEXT NOT NULL CHECK(classification IN ('study','composite','unclassified','restrictedEntertainment','other','blocked')),
  at_ms INTEGER NOT NULL CHECK(at_ms>=0), version INTEGER NOT NULL,
  PRIMARY KEY(account,child,machine,version,native_id),
  FOREIGN KEY(account,child,version) REFERENCES runtime_child_app_policy_versions_v1(account_id,child_id,version) ON DELETE CASCADE
);
CREATE INDEX effective_app_week ON effective_app_decisions_v1(account,child,machine,at_ms);
CREATE TABLE effective_app_evidence_v1 (
  manifest_id TEXT NOT NULL REFERENCES runtime_application_account_manifests_v1(id) ON DELETE CASCADE,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64), payload TEXT NOT NULL CHECK(json_valid(payload)),
  received_at INTEGER NOT NULL, PRIMARY KEY(manifest_id,request_hash)
);
CREATE TABLE effective_app_clock_v1(account TEXT NOT NULL,child TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(account,child));
CREATE TRIGGER effective_app_tick_0 AFTER INSERT ON effective_app_decisions_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 VALUES(NEW.account,NEW.child,1)
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER effective_app_tick_1 AFTER INSERT ON effective_app_evidence_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 SELECT account_id,child_id,1 FROM runtime_application_account_publications_v1 WHERE manifest_id=NEW.manifest_id
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER effective_app_tick_2 AFTER INSERT ON runtime_application_account_publications_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 VALUES(NEW.account_id,NEW.child_id,1)
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER effective_app_tick_3 AFTER UPDATE ON runtime_application_account_publications_v1
WHEN NEW.manifest_id<>OLD.manifest_id OR NEW.revision<>OLD.revision
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 VALUES(NEW.account_id,NEW.child_id,1)
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER effective_app_tick_4 AFTER DELETE ON runtime_application_account_publications_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 VALUES(OLD.account_id,OLD.child_id,1)
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER effective_app_tick_5 AFTER UPDATE ON effective_app_evidence_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 SELECT account_id,child_id,1 FROM runtime_application_account_publications_v1 WHERE manifest_id=NEW.manifest_id
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER effective_app_decision_removed AFTER DELETE ON effective_app_decisions_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 VALUES(OLD.account,OLD.child,1)
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER effective_app_evidence_removed AFTER DELETE ON effective_app_evidence_v1
BEGIN
 INSERT INTO effective_app_clock_v1(account,child,revision)
 SELECT account_id,child_id,1 FROM runtime_application_account_publications_v1 WHERE manifest_id=OLD.manifest_id
 ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;
END;
CREATE TABLE effective_app_week_v1(
 account TEXT NOT NULL, child TEXT NOT NULL, week TEXT NOT NULL, PRIMARY KEY(account,child,week)
);
CREATE TABLE effective_app_client_v1(
 machine TEXT NOT NULL REFERENCES runtime_machines_v2(id) ON DELETE CASCADE,
 local_user TEXT NOT NULL, assignment INTEGER NOT NULL, child TEXT NOT NULL, week TEXT NOT NULL,
 client_version TEXT NOT NULL, revision INTEGER NOT NULL, challenge TEXT, issued INTEGER NOT NULL, adopted INTEGER,
 PRIMARY KEY(machine,local_user)
);
CREATE TRIGGER effective_reset_machine AFTER UPDATE OF service_version,revoked_at_ms,token_hash ON runtime_machines_v2
WHEN NEW.service_version IS NOT OLD.service_version OR NEW.revoked_at_ms IS NOT OLD.revoked_at_ms OR NEW.token_hash IS NOT OLD.token_hash
BEGIN
 DELETE FROM effective_app_client_v1 WHERE machine=OLD.id;
END;
CREATE TRIGGER effective_reset_assignment AFTER INSERT ON runtime_user_assignments_v2
BEGIN
 DELETE FROM effective_app_client_v1 WHERE machine=NEW.machine_id AND local_user=NEW.local_user_id;
END;
