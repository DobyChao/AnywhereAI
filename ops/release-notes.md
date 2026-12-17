## AnywhereAI v0.1.7

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.7 / 更新内容

- **System Worker Bots & Isolated Executor Improvements (`0090` / `0091`)**: Built-in Monitor and Reporter bots now dynamically follow Chief's executor, model, and effort configuration by default while supporting isolated CLI/ACP worker overrides. Restored dedicated DSH runtimes when switching isolated bots back (`bot_dsh_bindings`), routed Antigravity model/effort changes cleanly with queued/deferred feedback, and hardened executor token lifecycle against rotation races.
- **Receipt Markdown Preservation & ACP Form Elicitation**: Added defensive Markdown boundary repair (`markdown-bound.ts`, `receiptMarkdown.ts`) and turn-slot isolation so sub-session receipt bubbles preserve headings, lists, code fences, and emphasis cleanly; added ACP `elicitation/create` structured form parsing (`oneOf` / `items.anyOf` with `_other` fields).
- **Workbench Markdown Image Preview & OAuth2 In-Place Reconnect**: Right-hand workbench Markdown files now render local and SSH remote images over authenticated `/files/raw` with LRU caching, retry, zoom lightbox, and refresh invalidation; added in-place OAuth2 source reconnection (`OAuthReconnectBox`), Feishu/Slack connector hardening, structured circuit-breaker diagnostics, and onboarding Back navigation.
- **Desktop Updater System Proxy Support**: Routed Desktop in-app updater and Web hot-updater downloads through Electron `net.request` with safe manual 3xx redirect handling so GitHub Releases downloads work reliably behind system proxies.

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
