-- Keep running (D82; docs/instance-lifecycle.md "Keep running").
--   keep_running  1: the instance is never suspended for lack of visits (D27 does not apply), for
--                 instances that work on their own (poll an outside service, act on events) and
--                 so receive no visits. Tenant admins switch it; 0 (off) for every instance, new
--                 and existing. It starts nothing: a suspended instance stays asleep until its next
--                 wake, a stopped one stays stopped. The gate object keeps a copy, refreshed on
--                 every heartbeat; requestSuspend checks this column too.
ALTER TABLE instances ADD COLUMN keep_running INTEGER NOT NULL DEFAULT 0 CHECK (keep_running IN (0, 1));
