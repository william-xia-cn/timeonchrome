-- Existing adoption receipts were issued for the previous accounting rule.
INSERT INTO effective_app_clock_v1(account,child,revision)
SELECT account,child,1 FROM (
  SELECT account,child FROM effective_app_decisions_v1
  UNION SELECT account,child FROM effective_app_week_history_v1
  UNION SELECT account,child FROM effective_app_week_v1
  UNION SELECT m.account_id,c.child FROM effective_app_client_v1 c JOIN runtime_machines_v2 m ON m.id=c.machine
) WHERE 1
ON CONFLICT(account,child) DO UPDATE SET revision=revision+1;

DELETE FROM effective_app_client_v1;
