-- 独立诊断快照。仅协商新协议后写入，不改变现存的目录、策略、分配和统计。
CREATE TABLE runtime_application_block_status_v1 (
  machine_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_machines_v2(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK(sequence>0),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  received_at_ms INTEGER NOT NULL
);
