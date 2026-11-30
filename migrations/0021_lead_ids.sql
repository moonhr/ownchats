-- Lead ids are never used twice (decision of 2026-11-30). SQLite gave the next lead the
-- id of a deleted newest one, and the lead webhook names a lead by its id in lead.created
-- and lead.deleted, so the owner's tool could take a new person for the deleted one.

-- AUTOINCREMENT, which SQLite only takes when the table is created, so the table is made
-- again with the same columns. It then never gives an id twice, however the row is added.
ALTER TABLE leads RENAME TO leads_before;

CREATE TABLE leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- never used again: the lead webhook and the API name a lead by it
  campaign_id INTEGER NOT NULL,
  ig_user_id TEXT NOT NULL,
  username TEXT,
  email TEXT NOT NULL,
  consent_text TEXT NOT NULL,               -- the wording the person saw
  consented_at INTEGER NOT NULL,
  UNIQUE (campaign_id, ig_user_id)
);

INSERT INTO leads (id, campaign_id, ig_user_id, username, email, consent_text, consented_at)
SELECT id, campaign_id, ig_user_id, username, email, consent_text, consented_at
FROM leads_before;

DROP TABLE leads_before;

-- The index went with the old table, which held its name until now.
CREATE INDEX leads_time ON leads (consented_at);

-- Numbering goes on from the highest id the database still remembers, not only the highest
-- lead left: a webhook delivery still waiting names its lead, which may be deleted. (One
-- delivered or given up has no payload left.) A row with that id, added and removed at
-- once, tells SQLite it is taken.
INSERT INTO leads (id, campaign_id, ig_user_id, email, consent_text, consented_at)
  SELECT n, 0, '', '', '', -1 FROM (
    SELECT MAX(CAST(json_extract(payload, '$.lead.id') AS INTEGER)) AS n
    FROM deliveries WHERE json_valid(payload))
  WHERE n > COALESCE((SELECT MAX(id) FROM leads), 0);
DELETE FROM leads WHERE campaign_id = 0 AND ig_user_id = '';
