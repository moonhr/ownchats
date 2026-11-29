-- The follow gate, an account-wide setting: no link until the person follows, tried on
-- half of the people or on everyone. What it decided and saw for each person is kept
-- on their conversation, so the halves can be compared.
ALTER TABLE conversations ADD COLUMN gate_arm TEXT;                -- gate | open; NULL: not part of the follow gate
ALTER TABLE conversations ADD COLUMN gate_checked_at INTEGER;      -- the first follow check, at the tap or the DM
ALTER TABLE conversations ADD COLUMN follows_first INTEGER;        -- 1 or 0 at that check; NULL when Meta didn't answer
ALTER TABLE conversations ADD COLUMN gate_typed INTEGER NOT NULL DEFAULT 0; -- asks sent in answer to typed messages
ALTER TABLE conversations ADD COLUMN gate_passed_at INTEGER;       -- taken to send the link, so a tap and a recheck can't both send it
ALTER TABLE conversations ADD COLUMN recheck_at INTEGER;           -- next check of our own, which sends the link if they follow now
ALTER TABLE conversations ADD COLUMN recheck_from INTEGER;         -- the ask the rechecks count from
ALTER TABLE conversations ADD COLUMN measure_at INTEGER;           -- next later check, which only records
ALTER TABLE conversations ADD COLUMN measure_stage INTEGER NOT NULL DEFAULT 0; -- 0: the 48-hour check is next; 1: the 7-day one
ALTER TABLE conversations ADD COLUMN measure_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN follows_48h INTEGER;
ALTER TABLE conversations ADD COLUMN link_48h INTEGER;             -- whether they had the link at the 48-hour check
ALTER TABLE conversations ADD COLUMN follows_7d INTEGER;
-- Read every minute by the Cron, so only the rows with something due are indexed.
CREATE INDEX conversations_recheck ON conversations (recheck_at) WHERE recheck_at IS NOT NULL;
CREATE INDEX conversations_measure ON conversations (measure_at) WHERE measure_at IS NOT NULL;
-- Settings compares the halves from these rows only.
CREATE INDEX conversations_gate ON conversations (gate_checked_at) WHERE gate_arm IS NOT NULL;
