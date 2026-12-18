-- 使用管理第二阶段的独立模板与实际周表，仅供隔离管理入口。
CREATE TABLE IF NOT EXISTS usage_plan_templates_v1 (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0),
  data_json TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_plan_weeks_v1 (
  profile_id TEXT NOT NULL REFERENCES usage_plan_templates_v1(profile_id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(profile_id, week_start)
);
