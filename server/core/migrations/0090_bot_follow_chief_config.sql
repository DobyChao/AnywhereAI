-- Allow built-in background worker bots (`monitor` / 信息源Bot, `reporter` / 简报Bot)
-- to follow Chief's executor & model configuration by default unless explicitly overridden.

ALTER TABLE bots
  ADD COLUMN IF NOT EXISTS follow_chief_config BOOLEAN NOT NULL DEFAULT FALSE;

-- Existing built-in worker bots that were mirrored from DSH boot defaults (not explicitly
-- customized via server API or switched to another executor) should follow Chief by default.
UPDATE bots
   SET follow_chief_config = TRUE,
       model = NULL,
       effort = NULL
 WHERE kind IN ('monitor', 'reporter')
   AND executor_kind = 'dsh-builtin'
   AND COALESCE(legacy_mirror_source, '') <> 'server_api';
