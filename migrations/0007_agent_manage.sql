-- Which agents may run the workspace tools, when their owner owns the workspace. Agents created
-- from now on start without it (bus_agent_manage turns it on); agents that exist today keep it,
-- so nobody loses access by this migration.
ALTER TABLE agents ADD COLUMN can_manage INTEGER NOT NULL DEFAULT 0 CHECK (can_manage IN (0, 1));
UPDATE agents SET can_manage = 1 WHERE revoked_at IS NULL AND owner_user_id IS NOT NULL;
