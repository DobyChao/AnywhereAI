-- A DSH host mints its own agent ID. Keep ownership when the Bot temporarily runs elsewhere.
CREATE TABLE IF NOT EXISTS bot_dsh_bindings (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  PRIMARY KEY (bot_id, device_id),
  UNIQUE (device_id, agent_id)
);

-- Recover existing fallback bindings only for declared subordinate agents, never the Chief.
INSERT INTO bot_dsh_bindings (bot_id, device_id, agent_id)
SELECT b.id, d.id, b.host_agent_id
  FROM bots b JOIN devices d ON d.id = b.host_device_id
 WHERE b.kind <> 'chief' AND b.executor_kind = 'dsh-builtin' AND b.host_agent_id <> b.id
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.node_hello->'agents') a
                WHERE a->>'kind' = 'server-bot' AND a->>'id' = b.host_agent_id)
ON CONFLICT DO NOTHING;
