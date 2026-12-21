-- The TERMS.md version a user accepted at sign-up, when the operator serves the legal pages
-- (LEGAL_PAGES). NULL for users who signed up without them, or before this migration.
ALTER TABLE users ADD COLUMN terms_version TEXT;
