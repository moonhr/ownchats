-- The signup check (signupcheck.ts), off unless set up in Settings: the link a person
-- opens carries a random code, the optional email ask waits, and a signup on the page
-- the link led to cancels it. Empty on every conversation while it is off.
ALTER TABLE conversations ADD COLUMN signup_ref TEXT;             -- the code, one per conversation; not a /go/ id
ALTER TABLE conversations ADD COLUMN signup_opened_at INTEGER;    -- the first counted open the wait runs from
ALTER TABLE conversations ADD COLUMN signup_ask_at INTEGER;       -- when the waiting email ask goes out
ALTER TABLE conversations ADD COLUMN signup_recheck_at INTEGER;   -- after an ask, one more check, which only records
-- Read every minute by the Cron, so only the rows with something due are indexed.
CREATE INDEX conversations_signup_ask ON conversations (signup_ask_at) WHERE signup_ask_at IS NOT NULL;
CREATE INDEX conversations_signup_recheck ON conversations (signup_recheck_at) WHERE signup_recheck_at IS NOT NULL;
