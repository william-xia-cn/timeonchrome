CREATE TABLE effective_app_week_history_v1 (
  account TEXT NOT NULL, child TEXT NOT NULL, week TEXT NOT NULL,
  through_version INTEGER NOT NULL CHECK(through_version>=0),
  preparation_id TEXT NOT NULL,
  PRIMARY KEY(account,child,week)
);
