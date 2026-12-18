-- Only the first session of a linked history carries the other browser
-- hashes. Older generations and visitors without aliases have no links.
ALTER TABLE history_sessions ADD COLUMN IF NOT EXISTS linked_browsers Array(String);
