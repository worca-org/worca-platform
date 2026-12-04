-- Who pays for background work (D83; docs/instance-lifecycle.md "Who pays for background work").
-- With the credential broker in multi mode, Worca charges each spawn to the person who caused it.
-- Work no signed-in person started (Git event automations, schedules nobody edited, chat channels)
-- is charged to WORCA_BROKER_SYSTEM_BILL_TO, or refused when it is not set. The org's tenant admins
-- pick, per instance, one member of the instance to be charged, or nobody (the default: such runs
-- are refused). The person's sign-in address, lower-cased, is set on the worca service as
-- WORCA_BROKER_SYSTEM_BILL_TO and takes effect when Worca restarts; nobody removes the variable.
--   bill_to_user        the person's user id (never an address); NULL: nobody. No foreign key: a
--                       person who leaves the instance or is deleted is cleared by the control plane
--                       (instances/bill-to.ts releaseBillTo, and the 5-minute cron as a backstop)
--   bill_to_pending     1: the value above is not yet known to be applied on the worca service (saved
--                       while suspended or stopped, cleared by the platform while busy, or the
--                       reconfigure failed); the next reconfigure, wake, lift or upgrade applies it
--   bill_to_cleared_at  when the platform cleared bill_to_user because the person left the instance
--                       (ms); NULL once a tenant admin saves the setting again
ALTER TABLE instances ADD COLUMN bill_to_user TEXT;
ALTER TABLE instances ADD COLUMN bill_to_pending INTEGER NOT NULL DEFAULT 0 CHECK (bill_to_pending IN (0, 1));
ALTER TABLE instances ADD COLUMN bill_to_cleared_at INTEGER;
CREATE INDEX IF NOT EXISTS instances_bill_to_user ON instances (bill_to_user) WHERE bill_to_user IS NOT NULL;
