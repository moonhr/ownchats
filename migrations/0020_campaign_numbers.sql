-- Campaign numbers are never used twice (decision of 2026-11-30). SQLite gave the next
-- campaign the number of a deleted newest one, and it took over what was still stored
-- under it: the log, comments (a waiting one got the new campaign's DM), emails and
-- webhook deliveries.

-- First, a copy where a number was already used again. What is plainly the earlier
-- campaign's keeps its number with a minus sign, which no campaign ever has, so it
-- reads as a deleted campaign's. Nothing is removed. Before the update, this counts
-- what would move (comments and emails: at most that many):
--   WITH s AS (SELECT id, created_at FROM campaigns c WHERE NOT EXISTS (SELECT 1 FROM conversations v WHERE v.campaign_id = c.id AND v.created_at < c.created_at))
--   SELECT (SELECT COUNT(*) FROM s JOIN activity a ON a.campaign_id = s.id AND a.at < s.created_at) AS log_rows,
--     (SELECT COUNT(*) FROM s JOIN comments k ON k.campaign_id = s.id AND k.received_at < s.created_at) AS comments,
--     (SELECT COUNT(*) FROM s JOIN leads l ON l.campaign_id = s.id AND l.consented_at < s.created_at) AS emails,
--     (SELECT COUNT(*) FROM s JOIN deliveries d ON d.campaign_id = s.id AND d.created_at < s.created_at) AS deliveries,
--     (SELECT COUNT(*) FROM s JOIN tracked_links t ON t.campaign_id = s.id AND t.created_at < s.created_at AND t.conversation_id IS NULL) AS sent_links

-- Only campaigns whose creation time can be trusted. Deleting a campaign deletes its
-- conversations, so one older than the campaign itself means the date is not when the
-- campaign was made (changed by hand), and that campaign is left as it is.
CREATE TABLE campaign_starts (id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL);
INSERT INTO campaign_starts (id, created_at)
  SELECT id, created_at FROM campaigns c
  WHERE NOT EXISTS (SELECT 1 FROM conversations v WHERE v.campaign_id = c.id AND v.created_at < c.created_at);

-- Comments that came in before the campaign existed and that it never logged anything
-- about. One it did handle (answered from To check, or skipped as written before it
-- started) stays. Runs before the log is changed, which it reads.
-- (EXCEPT rather than NOT IN, which compared every comment with the whole log.)
UPDATE comments SET campaign_id = -campaign_id
  WHERE id IN (
    SELECT id FROM (
      SELECT k.id AS id, k.campaign_id FROM comments k JOIN campaign_starts s ON s.id = k.campaign_id WHERE k.received_at < s.created_at
      EXCEPT
      SELECT a.comment_id, a.campaign_id FROM campaign_starts s JOIN activity a ON a.campaign_id = s.id AND a.at >= s.created_at));

-- Emails saved before the campaign existed. An email's own date is not enough: "Email
-- it to me" saves the date of the earlier consent. So it is the earlier campaign's when
-- this one never talked to the person, or, for a campaign young enough that the log
-- (90 days) still covers all of it, never logged saving their email.
UPDATE leads SET campaign_id = -campaign_id
  WHERE EXISTS (
    SELECT 1 FROM campaign_starts s WHERE s.id = leads.campaign_id AND leads.consented_at < s.created_at
      AND (
        NOT EXISTS (SELECT 1 FROM conversations v WHERE v.campaign_id = s.id AND v.ig_user_id = leads.ig_user_id)
        OR (s.created_at > (unixepoch() - 89 * 86400) * 1000
          AND NOT EXISTS (SELECT 1 FROM activity a WHERE a.outcome = 'saved' AND a.campaign_id = s.id AND a.ig_user_id = leads.ig_user_id AND a.kind = 'email' AND a.at >= s.created_at))
      ));

-- What the log says about the earlier campaign's webhook deliveries, which can be
-- later than the new campaign: a delivery is retried for about a day. Then everything
-- logged before the campaign existed. Then the deliveries themselves.
UPDATE activity SET campaign_id = -campaign_id
  WHERE kind = 'lead_webhook' AND (substr(detail, 1, 36), campaign_id) IN (
    SELECT d.id, d.campaign_id FROM deliveries d JOIN campaign_starts s ON s.id = d.campaign_id WHERE d.created_at < s.created_at);
UPDATE activity SET campaign_id = -campaign_id
  WHERE id IN (SELECT a.id FROM campaign_starts s JOIN activity a ON a.campaign_id = s.id AND a.at < s.created_at);
UPDATE deliveries SET campaign_id = -campaign_id
  WHERE EXISTS (SELECT 1 FROM campaign_starts s WHERE s.id = deliveries.campaign_id AND deliveries.created_at < s.created_at);

-- Links already sent for a deleted campaign. They keep working and count nowhere.
UPDATE tracked_links SET campaign_id = -campaign_id
  WHERE conversation_id IS NULL
    AND EXISTS (SELECT 1 FROM campaign_starts s WHERE s.id = tracked_links.campaign_id AND tracked_links.created_at < s.created_at);

DROP TABLE campaign_starts;

-- Then AUTOINCREMENT, which SQLite only takes when the table is created, so the table
-- is made again with the same columns. It then never gives a number twice, however the
-- row is added.
ALTER TABLE campaigns RENAME TO campaigns_before;

CREATE TABLE campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- never used again: buttons already sent and other tools name it
  name TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',      -- JSON array; the first one is the main keyword
  any_comment INTEGER NOT NULL DEFAULT 0,   -- 1: answer every comment, ignore keywords
  media_id TEXT,                            -- NULL: all posts
  media_label TEXT,                         -- caption snippet shown in the dashboard
  public_replies TEXT NOT NULL DEFAULT '[]', -- JSON array of variants, used in turn
  reply_cursor INTEGER NOT NULL DEFAULT 0,
  opening_text TEXT NOT NULL DEFAULT '',
  opening_button TEXT NOT NULL DEFAULT '',  -- empty: no opening button
  email_prompt TEXT NOT NULL DEFAULT '',
  email_reask TEXT NOT NULL DEFAULT '',
  link_text TEXT NOT NULL DEFAULT '',
  dm_keyword INTEGER NOT NULL DEFAULT 1,    -- 1: the keyword also works by DM
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  email_mode TEXT NOT NULL DEFAULT 'none',
  links TEXT NOT NULL DEFAULT '[]',
  email_thanks TEXT NOT NULL DEFAULT '',
  optional_prompt TEXT NOT NULL DEFAULT '',
  optional_thanks TEXT NOT NULL DEFAULT '',
  consent_text TEXT NOT NULL DEFAULT '',
  next_post_after INTEGER,
  email_tag TEXT NOT NULL DEFAULT '',
  link_title TEXT NOT NULL DEFAULT '',
  follow_check INTEGER NOT NULL DEFAULT 0,
  follow_prompt TEXT NOT NULL DEFAULT 'Almost there, {name}! Follow me first, then tap the button and I''ll send it over.',
  follow_reask TEXT NOT NULL DEFAULT 'I can''t see your follow yet. It can take a moment to show up. Follow me, then tap the button again.',
  follow_button TEXT NOT NULL DEFAULT 'I''m following',
  video_id TEXT NOT NULL DEFAULT '',
  optional_thanks_button TEXT NOT NULL DEFAULT '',
  active_changed_at INTEGER
);

INSERT INTO campaigns (
  id, name, keywords, any_comment, media_id, media_label, public_replies, reply_cursor, opening_text, opening_button, email_prompt,
  email_reask, link_text, dm_keyword, active, created_at, updated_at, email_mode, links, email_thanks, optional_prompt, optional_thanks,
  consent_text, next_post_after, email_tag, link_title, follow_check, follow_prompt, follow_reask, follow_button, video_id,
  optional_thanks_button, active_changed_at)
SELECT
  id, name, keywords, any_comment, media_id, media_label, public_replies, reply_cursor, opening_text, opening_button, email_prompt,
  email_reask, link_text, dm_keyword, active, created_at, updated_at, email_mode, links, email_thanks, optional_prompt, optional_thanks,
  consent_text, next_post_after, email_tag, link_title, follow_check, follow_prompt, follow_reask, follow_button, video_id,
  optional_thanks_button, active_changed_at
FROM campaigns_before;

DROP TABLE campaigns_before;

-- Numbering goes on from the highest number anything still remembers, not only the
-- highest campaign left: a newest campaign deleted before now must not get a successor
-- under its number either. A row with that number, added and removed at once, tells
-- SQLite it is taken.
INSERT INTO campaigns (id, name, created_at, updated_at)
  SELECT n, '', -1, -1 FROM (
    SELECT MAX(
      COALESCE((SELECT MAX(campaign_id) FROM activity), 0),
      COALESCE((SELECT MAX(campaign_id) FROM comments), 0),
      COALESCE((SELECT MAX(campaign_id) FROM conversations), 0),
      COALESCE((SELECT MAX(campaign_id) FROM leads), 0),
      COALESCE((SELECT MAX(campaign_id) FROM deliveries), 0),
      COALESCE((SELECT MAX(campaign_id) FROM tracked_links), 0)
    ) AS n)
  WHERE n > COALESCE((SELECT MAX(id) FROM campaigns), 0);
DELETE FROM campaigns WHERE created_at = -1;
