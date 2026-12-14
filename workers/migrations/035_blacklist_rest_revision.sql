-- Scope invalidation to profiles with existing decisions or adoption state.
INSERT INTO effective_web_clock_v1(profile_id,revision)
SELECT profile_id,1 FROM (
  SELECT profile_id FROM effective_web_decisions_v1
  UNION SELECT profile_id FROM effective_web_week_v1
  UNION SELECT profile_id FROM effective_web_client_v1
) WHERE 1
ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1;

DELETE FROM effective_web_client_v1;
