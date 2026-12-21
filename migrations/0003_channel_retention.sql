-- Days to keep a channel's messages. NULL uses the MESSAGE_RETENTION_DAYS default; 0 keeps them forever.
ALTER TABLE channels ADD COLUMN retention_days INTEGER
  CHECK (retention_days IS NULL OR retention_days >= 0);
