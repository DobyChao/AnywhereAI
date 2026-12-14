## AnywhereAI v0.1.6

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.6 / 更新内容

- **Privilege-Separated Server Self-Upgrader & Unified Update UX**: Added `anywhereai-upgrader` daemon (`ops/server-upgrader-daemon.mjs`, `server/core/src/http/serverUpgrader.ts`) so 24/7 Linux servers can safely self-upgrade via API with pre-upgrade backup and automatic rollback, paired with refreshed TopBar / About / Server upgrade flows in Desktop & Web.
- **Memory & Runtime Optimizations**: Reduced memory footprint and tightened lifecycle cleanup across Core (`hub`, `sse-replay`, `docs`, `imap`, `db/embedded`, `notifications`), Agents runtime (`adapter`, `bot-host`, `channel`, `vault-observer`, `playwright-wrapper`), and Device Node (`acp`, `claude`, `codex-pool`, `outbox`, `transcript-import`).
- **Onboarding, Local Chief & Model Gateway Polish**: Streamlined first-run onboarding and local Chief setup (`onboardingChief.ts`), improved Quick API / Model Gateway configuration, and enhanced Bot Executor isolation and picker UI.
- **Notification & Reminder Center Improvements**: Improved pending notification planning, push delivery, and reminder read-state synchronization.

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
