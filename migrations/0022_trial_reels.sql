-- Trial Reels. Meta's API marks nothing on them, so a campaign says its post is one,
-- and for a trial copy of an earlier video, that video's id (empty: none).
ALTER TABLE campaigns ADD COLUMN trial INTEGER NOT NULL DEFAULT 0;
ALTER TABLE campaigns ADD COLUMN trial_of TEXT NOT NULL DEFAULT '';
