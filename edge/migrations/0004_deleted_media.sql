-- What was removed from a listing and how to put it back. Etsy keeps the file itself.
CREATE TABLE IF NOT EXISTS hub_deleted_media (
  alias TEXT NOT NULL,
  listing_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  media_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (alias, listing_id, kind, media_id)
);
CREATE INDEX IF NOT EXISTS hub_deleted_media_time ON hub_deleted_media(alias, at);
