## AnywhereAI v0.1.4

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.4 / 更新内容

- **Silent Turn Folding & Transcript Hygiene**: Added `OrcaSilentDivider` and silent-turn collapsing so `[NO_REPLY]` / internal automation turns stay cleanly tucked away without cluttering chat timelines.
- **Queue Control, Reconnect & Streaming Resilience**: Improved session queue RPC controls, link reconnect handling, nginx proxy configuration, and Bot handoff / hello-revision synchronization across Core, Node, and Agents.
- **macOS Release Packaging Verification Fix**: Fixed `ENOBUFS` in `desktop/scripts/verify-package.mjs` when verifying large macOS `.zip` update archives so both `arm64` and `x64` macOS installers publish cleanly.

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
