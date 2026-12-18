## AnywhereAI v0.1.8

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.8 / 更新内容

- **Cross-Executor Steward Boundaries, ACP Keepalive & Wake Reliability (`0092`)**: Decoupled `bot_id` from `agent_id` for ACP/cross-agent stewards, fixed ACP steward completion-receipt wakeup drops with hard enqueue guards and startup self-healing, and added persistent interactive ACP keepalive with priority LRU pooling. Unified `delegate_only` steward boundaries across DSH, Claude, Codex, and Antigravity with per-turn `steward_anchor` drift correction, runtime hard fences, CJK/mixed-language session routing reuse, `session="new"` soft guards, `git_common_dir` / `legacy_root_paths` session preservation, and Web execution-stance settings.
- **Sub-Agent Tool Rendering & Read-Only Inspector Across All Agents**: Fixed end-to-end sub-agent tool display and read-only right-sidebar inspection across Antigravity/ACP, Claude Code, and Codex, including path-traversal hardening and incremental `source.seq` synchronization.
- **Session Scroll Memory & Wider Resizable Inspector**: Remembered and restored per-session reading scroll positions independently across session switches; expanded the horizontal drag-resize range for the Chat and Inbox right-hand Inspector.
- **Windows In-App Self-Update & Directory Browser Fixes**: Resolved four root causes behind silent exits when clicking restart after a Windows online update (case-duplicate env keys crashing PowerShell/.NET, premature exit before handoff handshake, child/embedded-PG lock release, and `cmd.exe` fallback with zero-traffic retry); fixed Windows project directory browser duplicate/junction entries and added a `This PC` drive-switching hierarchy.
- **Permanent Delete, Project Agent Override & Observer Session Filter (#37)**: Added permanent delete for direct sessions and projects (preserving archive history, local code, and Vault docs); fixed overriding a project's default Agent when creating new sessions or proposals; filtered `claude-mem` and other background plugin observer sessions by default during external session import with a toggle and `-keyword` exclusion syntax.
- **macOS Topbar & Update Convergence Polish**: Fixed macOS `hiddenInset` traffic-light overlap with top-left controls and fullscreen synchronization; fixed post-restart server update state convergence in one-click updates and tuned periodic/focus/wake update checks.

---

### Downloads / 安装包下载

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon / M1–M4)** | `AnywhereAI-mac-arm64.dmg` | Signed & Apple notarized; includes embedded local server |
| **macOS (Intel)** | `AnywhereAI-mac-x64.dmg` | Signed & Apple notarized; includes embedded local server |
| **Windows (x64)** | `AnywhereAI-win-x64.exe` | NSIS installer; includes embedded local server |
| **Linux Desktop (x64)** | `AnywhereAI-linux-x64.AppImage` / `.deb` | Includes embedded local server |
| **Android** | `AnywhereAI-android.apk` | Direct install; pairs via QR code or connection code |
| **iOS** | **TestFlight** (or Safari PWA) | Uploaded automatically to TestFlight; or open your server HTTPS URL in Safari → Add to Home Screen |
| **Linux 24/7 Server (x64 / arm64)** | `anywhereai-server-linux-{x64,arm64}.tar.gz` | Prebuilt self-contained bundle (Core + Web + 24/7 Chief + embedded PostgreSQL) |

---

### 1-Line 24/7 Linux Server Install & Upgrade / 一键部署或升级 7×24 服务端

```bash
# Public VPS without a domain (auto-issues trusted Let's Encrypt shortlived IP HTTPS for mobile & desktop):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind Nginx reverse proxy:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --behind-nginx

# Behind NAT / firewall blocking ports 80/443 (Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
