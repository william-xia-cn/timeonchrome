-- 仅记录使用计划执行证据的序号。与原账、发布表及采用状态独立。
CREATE TABLE usage_plan_evidence_sequence_v1 (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  through_date TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
  sequence INTEGER NOT NULL CHECK(sequence>0)
);
