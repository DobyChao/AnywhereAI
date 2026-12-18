-- Per-Bot behavioral stance (`delegate_only` default for stewards, `hands_on` for custom, `readonly_mcp`/`vault_mcp_only` for workers),
-- project legacy root path aliases (preserves historical session linkage after moving/migrating a project directory),
-- and session git_common_dir (attributes linked git worktree sessions to the owning project).

ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS execution_stance TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bots_execution_stance_check'
  ) THEN
    ALTER TABLE bots
      ADD CONSTRAINT bots_execution_stance_check
      CHECK (execution_stance IS NULL OR execution_stance IN ('delegate_only', 'hands_on', 'readonly_mcp', 'vault_mcp_only'));
  END IF;
END $$;

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS legacy_root_paths JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS git_common_dir TEXT;
