-- 与应用策略版本同事务提交。只保留等待 Guardian 核实的明确安全决定。
CREATE TABLE effective_app_safety_pending_v1 (
  account TEXT NOT NULL, child TEXT NOT NULL, week TEXT NOT NULL,
  machine TEXT NOT NULL, native_id TEXT NOT NULL, classification TEXT NOT NULL,
  at_ms INTEGER NOT NULL CHECK(at_ms>=0), version INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(account,child,week,version,machine,native_id),
  FOREIGN KEY(account,child,version) REFERENCES runtime_child_app_policy_versions_v1(account_id,child_id,version) ON DELETE CASCADE
);

-- 旧挑战和已采用版本不能跨越尚未核实的安全变更。未启用前不写统计修订。
CREATE TRIGGER effective_app_safety_invalidate AFTER INSERT ON effective_app_safety_pending_v1
BEGIN
  DELETE FROM effective_app_client_v1 WHERE child=NEW.child AND week=NEW.week AND machine IN
    (SELECT id FROM runtime_machines_v2 WHERE account_id=NEW.account);
END;
