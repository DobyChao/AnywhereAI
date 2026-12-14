/** Server config: everything from env (data-locations.md §2 server side: AA_DATA_DIR). Zod-validated, no personal paths. */
import { z } from 'zod'
import { homedir } from 'node:os'
import { isAbsolute, resolve, sep, parse } from 'node:path'

const int = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def)
const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')

export const ConfigSchema = z.object({
  AA_DATA_DIR: z.string().min(1),
  AA_VAULT: z.string().min(1).optional(),
  AA_DB_URL: z.string().min(1).optional(),
  AA_HOST: z.string().default('127.0.0.1'),
  AA_PORT: int(8787, 0, 65_535),
  AA_ADMIN_TOKEN: z.string().min(24).max(256).optional(),
  AA_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  AA_TRUST_PROXY: bool.default(false),
  AA_HEARTBEAT_MS: int(20_000, 1_000, 300_000),
  AA_HELLO_TIMEOUT_MS: int(10_000, 500, 120_000),
  AA_RPC_TIMEOUT_MS: int(30_000, 100, 600_000),
  AA_MAX_FRAME_BYTES: int(1_048_576, 4_096, 16_777_216),
  AA_SOCKET_MAX_BUFFER: int(4_194_304, 16_384, 268_435_456),
  AA_PAIRING_TTL_SEC: int(600, 30, 3_600),
  AA_CATCHUP_MAX_EVENTS: int(50_000, 100, 5_000_000),
  AA_COALESCE_MS: int(33, 0, 1_000),
  AA_STREAM_MAX_BACKLOG: int(1_048_576, 1_024, 268_435_456),
  /** grace period (ms) before an unexpected device WS disconnect is broadcast as offline */
  AA_DEVICE_OFFLINE_GRACE_MS: int(10_000, 0, 60_000),
  /** max raw replay frames per SSE reconnect before falling back to a single `reset` snapshot */
  AA_SSE_REPLAY_MAX_FRAMES: int(2_000, 100, 50_000),
  AA_REST_RATE_PER_MIN: int(600, 10, 100_000),
  /** document writes (commit / revert / approvals / mark-read) per principal per minute */
  AA_DOC_WRITES_PER_MIN: int(120, 1, 100_000),
  AA_MAINT_INTERVAL_MS: int(3_600_000, 1_000, 86_400_000),
  AA_TICKET_SWEEP_MS: int(60_000, 1_000, 3_600_000),
  AA_RAW_RETENTION_DAYS: int(30, 1, 3_650),
  AA_IDEMPOTENCY_TTL_HOURS: int(48, 1, 8_760),
  AA_PAIRING_RETENTION_HOURS: int(24, 1, 8_760),
  /** finished answer_ledger / deliveries / tool_requests rows older than this many days are deleted (maintenance job `ledgers`) */
  AA_LEDGER_TTL_DAYS: int(7, 1, 3_650),
  /** device is "degraded" in digest freshness after being offline this long */
  AA_DIGEST_OFFLINE_DEGRADED_MIN: int(10, 1, 10_080),
  /** Chief permission tier of a device that has no explicit tier row */
  AA_CHIEF_DEFAULT_TIER: z.enum(['none', 'read', 'act']).default('act'),
  AA_CHIEF_MAX_INFLIGHT: int(8, 1, 1_000),
  AA_CHIEF_ASK_PER_HOUR: int(30, 1, 100_000),
  AA_CHIEF_CALLS_PER_MIN: int(120, 1, 100_000),
  /** a running session without new events for this long is reported to the Chief as stuck */
  AA_CHIEF_STUCK_MIN: int(15, 1, 10_080),
  AA_CHIEF_BOARD_CHARS: int(2_500, 500, 20_000),
  AA_CHIEF_VAULT_CHARS: int(2_400, 400, 20_000),
  /** extraction pipeline: OpenAI-compatible model provider. Empty base URL/key = analysis off (nothing is faked). */
  AA_LLM_BASE_URL: z.string().url().max(500).optional(),
  AA_LLM_API_KEY: z.string().min(1).max(1000).optional(),
  AA_LLM_MODEL: z.string().min(1).max(200).default('deepseek-v4.1-flash'),
  AA_LLM_SCREEN_MODEL: z.string().min(1).max(200).optional(),
  AA_LLM_TIMEOUT_MS: int(120_000, 1_000, 600_000),
  AA_LLM_MAX_TOKENS: int(4_000, 256, 32_000),
  /** master switch of the monitor worker (also requires a model) */
  AA_EXTRACT_ENABLED: bool.default(true),
  AA_EXTRACT_INTERVAL_MS: int(60_000, 5_000, 3_600_000),
  AA_EXTRACT_WINDOW_IDLE_MIN: int(10, 1, 10_080),
  AA_EXTRACT_WINDOW_MAX_EVENTS: int(50, 5, 500),
  /** cheap pre-screen before the extraction call; per-source off is not a thing yet (docs say it is, code keeps one switch) */
  AA_EXTRACT_SCREEN: bool.default(true),
  /** who runs extraction: 'worker' = core calls the model directly (default); 'bot' = hand each window to the 监控员 server-bot */
  /** who runs extraction windows: 'auto' = use the 监控员 bot when it is online, else the core worker (same model config as the Super Agent when it runs in the runtime);
   *  'bot' = only the bot; 'worker' = only the core worker (needs AA_LLM_*). */
  AA_MONITOR_MODE: z.enum(['auto', 'worker', 'bot']).default('auto'),
  /** agent id of the monitor bot (used by AA_MONITOR_MODE=auto/bot; it must be a server-bot declared by a device) */
  AA_MONITOR_AGENT_ID: z.string().min(1).max(200).default('ag_monitor'),
  /** a window handed to the bot must be completed within this many minutes, else it is requeued */
  AA_MONITOR_BOT_TIMEOUT_MIN: int(15, 2, 240),
  /** worker sessions: every window runs in its OWN isolated monitor conversation (context isolation), archived when done.
   *  false = the legacy behaviour: every window goes to the monitor bot's one permanent conversation. */
  AA_MONITOR_WORKER_SESSIONS: bool.default(true),
  /** max windows processed in parallel per tick when worker sessions are on (each is an independent session) */
  AA_MONITOR_WORKER_CONCURRENCY: int(2, 1, 5),
  /** finished windows' worker sessions are archived after this many minutes (terminal windows archive immediately;
   *  this age also covers retry leftovers that went back to `closed`) */
  AA_MONITOR_WORKER_ARCHIVE_MIN: int(10, 1, 1_440),
  /** periodic report workers: daily (shared across morning/evening/daily_digest), weekly, monthly reports run in isolated
   *  `报告员` server-bot worker sessions and hand off rich briefings to Super Agent via `report_deliver`. */
  AA_REPORT_WORKER_SESSIONS: bool.default(true),
  /** agent id of the built-in 报告员 server-bot */
  AA_REPORTER_AGENT_ID: z.string().min(1).max(200).default('ag_reporter'),
  /** grace window (minutes) after final report delivery before archiving a periodic report worker session */
  AA_REPORT_WORKER_ARCHIVE_MIN: int(15, 1, 1_440),
  /** timeout (minutes) before nudging a running report worker that has not called report_deliver */
  AA_REPORT_TIMEOUT_MIN: int(15, 2, 240),
  /** who turns a task candidate into a concrete proposal: 'anywhere' = wake Anywhere and let it write the proposal (default);
   *  'worker' = Core calls the model directly (no wake, used when no Chief runtime is configured) */
  AA_MONITOR_ASSESS: z.enum(['anywhere', 'worker']).default('anywhere'),
  AA_EXTRACT_TOKENS_PER_DAY: int(300_000, 0, 100_000_000),
  AA_EXTRACT_CANDIDATES_PER_DAY: int(500, 0, 100_000),
  AA_PGVECTOR: bool.default(false),
  /** Optional OpenAI-compatible embedding provider for hybrid document search; falls back to AA_LLM_BASE_URL / AA_LLM_API_KEY when unset. */
  AA_EMBED_URL: z.string().url().max(500).optional(),
  AA_EMBED_API_KEY: z.string().min(1).max(1000).optional(),
  AA_EMBED_MODEL: z.string().min(1).max(200).optional(),
  AA_EMBED_TIMEOUT_MS: int(15_000, 500, 120_000),
  AA_EMBED_DIMS: z.coerce.number().int().min(1).max(4096).optional(),
  AA_SETUP_MAX_FAILURES: int(5, 1, 100),
  AA_SETUP_LOCK_SEC: int(900, 10, 86_400),
  /** Optional static master key for source connector credential encryption (defaults to ${AA_DATA_DIR}/keys/source-secrets.key). */
  AA_SOURCE_SECRET_KEY: z.string().min(16).max(512).optional(),
  /** Auto-start configured cloud source connectors on Core boot. */
  AA_CONNECTORS_AUTOSTART: bool.default(true),
  /** Optional public base URL for OAuth redirect URIs and pairing cards (defaults to request Host / X-Forwarded-Proto). */
  AA_PUBLIC_URL: z.string().url().max(300).optional(),
  /** Optional advertised base URL written by install-server.sh (e.g. intranet HTTP or public HTTPS) for pairing cards. */
  AA_ADVERTISE_URL: z.string().url().max(300).optional(),
  /** Optional pre-configured OAuth2 app credentials (admins can also configure these in the UI). */
  AA_OAUTH_GOOGLE_CLIENT_ID: z.string().min(1).max(300).optional(),
  AA_OAUTH_GOOGLE_CLIENT_SECRET: z.string().min(1).max(500).optional(),
  AA_OAUTH_MICROSOFT_CLIENT_ID: z.string().min(1).max(300).optional(),
  AA_OAUTH_MICROSOFT_CLIENT_SECRET: z.string().min(1).max(500).optional(),
  AA_OAUTH_SLACK_CLIENT_ID: z.string().min(1).max(300).optional(),
  AA_OAUTH_SLACK_CLIENT_SECRET: z.string().min(1).max(500).optional(),
  AA_OAUTH_FEISHU_CLIENT_ID: z.string().min(1).max(300).optional(),
  AA_OAUTH_FEISHU_CLIENT_SECRET: z.string().min(1).max(500).optional(),
  AA_OAUTH_LARK_CLIENT_ID: z.string().min(1).max(300).optional(),
  AA_OAUTH_LARK_CLIENT_SECRET: z.string().min(1).max(500).optional(),
  AA_OAUTH_DISCORD_CLIENT_ID: z.string().min(1).max(300).optional(),
  AA_OAUTH_DISCORD_CLIENT_SECRET: z.string().min(1).max(500).optional(),
  AA_OAUTH_DISCORD_BOT_TOKEN: z.string().min(1).max(500).optional(),
  /** Optional VAPID Web Push keys; auto-generated and persisted in `push_config` on boot when unset. */
  AA_VAPID_PUBLIC_KEY: z.string().min(40).max(256).optional(),
  AA_VAPID_PRIVATE_KEY: z.string().min(20).max(2048).optional(),
  AA_VAPID_SUBJECT: z.string().min(3).max(300).default('mailto:noreply@anywhereai.local'),
  /** Allow loopback endpoints (127.0.0.1 / localhost / ::1) for Web Push delivery (local dev/tests only). */
  AA_PUSH_ALLOW_LOOPBACK: bool.default(false),
  /** SSE durable replay retention & row cap per stream kind (`client` / `chief`). */
  AA_SSE_REPLAY_RETENTION_HOURS: int(6, 1, 720),
  AA_SSE_REPLAY_MAX_ROWS: int(10_000, 100, 5_000_000),
  /** Allow plain http:// for non-loopback CalDAV/ICS hosts (self-hosted LAN servers). */
  AA_CALENDAR_ALLOW_INSECURE_HTTP: bool.default(false),
  /** Allow loopback hosts (127.0.0.1 / localhost / ::1) for CalDAV/ICS/Feishu calendar sync (local dev/tests only). */
  AA_CALENDAR_ALLOW_LOOPBACK: bool.default(false),
  /** Background usage analytics & traceable summary persistence (no UI entry; fail-open). */
  AA_ANALYTICS_ENABLED: bool.default(true),
  /** How often materialized cumulative + daily snapshots refresh into DB and ${AA_DATA_DIR}/analytics/ (default 15 min). */
  AA_ANALYTICS_SNAPSHOT_INTERVAL_MS: int(900_000, 5_000, 86_400_000),
  /** Delay after boot before running idempotent historical backfill + initial snapshot (default 5 s). */
  AA_ANALYTICS_BACKFILL_DELAY_MS: int(5_000, 0, 3_600_000),
  /** Write atomic JSON snapshot files under ${AA_DATA_DIR}/analytics/ alongside DB snapshots. */
  AA_ANALYTICS_FILE_EXPORT: bool.default(true),
})
export type Config = Omit<z.infer<typeof ConfigSchema>, 'AA_DB_URL' | 'AA_ADMIN_TOKEN'> & { AA_DB_URL: string | undefined; AA_ADMIN_TOKEN: string | undefined }

/** data-locations.md §2: reject disk roots, the home dir itself and other tools' dirs. */
export function validateDataDir(dir: string): string {
  if (!isAbsolute(dir)) throw new Error('AA_DATA_DIR must be an absolute path')
  const p = resolve(dir)
  if (p === parse(p).root) throw new Error('AA_DATA_DIR must not be a disk root')
  const home = homedir()
  if (p === home) throw new Error('AA_DATA_DIR must not be the home directory itself')
  for (const bad of ['.dsh', '.claude', '.codex']) {
    const b = resolve(home, bad)
    if (p === b || p.startsWith(b + sep)) throw new Error(`AA_DATA_DIR must not be inside ~/${bad}`)
  }
  return p
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // compose passes unset variables as empty strings: treat '' as unset
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''))
  const r = ConfigSchema.safeParse(clean)
  if (!r.success) throw new Error('invalid configuration: ' + r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
  return { ...r.data, ...(r.data.AA_VAULT?{AA_VAULT:validateDataDir(r.data.AA_VAULT)}:{}), AA_DATA_DIR: validateDataDir(r.data.AA_DATA_DIR), AA_DB_URL: r.data.AA_DB_URL, AA_ADMIN_TOKEN: r.data.AA_ADMIN_TOKEN }
}
