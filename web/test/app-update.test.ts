import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import zhUpdate from '../src/i18n/zh/update.ts'
import enUpdate from '../src/i18n/en/update.ts'
import {
  compareSemver,
  deriveCombinedUpdateStatus,
  evaluateReminderCadence,
  extractCompactReleaseHighlights,
  formatBytes,
  formatSpeed,
  hasVisibleUpdateBadge,
  isNewerVersion,
  isRemoteServerOutdated,
  isSafeHttpsUrl,
  isSelfUpgradeApplyingActive,
  isSelfUpgradeDoneForTarget,
  makeIdleServerAutoState,
  managedServerMatchesUrl,
  nextSnoozePrefs,
  normalizeClientRelease,
  parseReleaseNotesBlocks,
  quotePosixShellUrl,
  reconcileServerSelfUpgrade,
  resolveClientAutoSshCandidate,
  shouldOfferLinkedServerUpgrade,
  REMINDER_BACKOFF_MS,
  DEFAULT_RELEASES_PAGE_URL,
  type RemoteServerUpdateSummary,
  type ServerSelfUpgradeInfo,
} from '../src/features/update/updateModel.ts'

test('updateModel: semver comparison & badge visibility auto-clear once upgraded', () => {
  assert.equal(compareSemver('0.1.2', '0.1.1'), 1)
  assert.equal(compareSemver('v0.1.1', '0.1.1'), 0)
  assert.equal(isNewerVersion('0.2.0', '0.1.1'), true)
  assert.equal(isNewerVersion('0.1.1', '0.1.1'), false)
  assert.equal(isNewerVersion('0.1.0', '0.1.1'), false)

  assert.equal(hasVisibleUpdateBadge({ phase: 'available', currentVersion: '0.1.1', latestVersion: '0.1.2' }), true)
  assert.equal(hasVisibleUpdateBadge({ phase: 'downloaded', currentVersion: '0.1.1', latestVersion: '0.1.2' }), true)
  assert.equal(hasVisibleUpdateBadge({ phase: 'up-to-date', currentVersion: '0.1.2', latestVersion: '0.1.2' }), false)
  assert.equal(hasVisibleUpdateBadge({ phase: 'available', currentVersion: '0.1.2', latestVersion: '0.1.2' }), false)
})

test('updateModel: remind-only cadence backs off 24h -> 72h -> 7d without nagging and respects skippedVersion', () => {
  const t0 = 1_760_000_000_000
  assert.equal(evaluateReminderCadence({}, '0.1.2', '0.1.1', t0).shouldPrompt, true)

  const s1 = nextSnoozePrefs({}, 'later', '0.1.2', t0)
  assert.equal(s1.snoozeUntil, t0 + REMINDER_BACKOFF_MS[0])
  assert.equal(evaluateReminderCadence(s1, '0.1.2', '0.1.1', t0 + 60_000).shouldPrompt, false)
  assert.equal(evaluateReminderCadence(s1, '0.1.2', '0.1.1', t0 + REMINDER_BACKOFF_MS[0] + 1).shouldPrompt, true)

  const s2 = nextSnoozePrefs(s1, 'later', '0.1.2', t0 + REMINDER_BACKOFF_MS[0] + 10)
  assert.equal(s2.snoozeCount, 2)
  assert.equal(s2.snoozeUntil, t0 + REMINDER_BACKOFF_MS[0] + 10 + REMINDER_BACKOFF_MS[1])

  const sSkip = nextSnoozePrefs(s2, 'skip', '0.1.2', t0 + 999_999)
  assert.equal(evaluateReminderCadence(sSkip, '0.1.2', '0.1.1', t0 + 9_999_999_999).shouldPrompt, false)
  assert.equal(evaluateReminderCadence(sSkip, '0.1.3', '0.1.1', t0 + 9_999_999_999).shouldPrompt, true)

  // Snooze on 0.1.2 must not silence a newer 0.1.3 release, and malformed skippedVersion must not suppress valid updates
  assert.equal(evaluateReminderCadence(s1, '0.1.3', '0.1.1', t0 + 60_000).shouldPrompt, true)
  assert.equal(evaluateReminderCadence({ skippedVersion: 'corrupt-ver' }, '0.1.2', '0.1.1', t0).shouldPrompt, true)
})

test('updateModel: normalizeClientRelease supports both update-manifest.json and GitHub Releases API for Android/iOS/Linux deb', () => {
  const fromManifest = normalizeClientRelease(
    {
      schemaVersion: 1,
      version: '0.2.0',
      tag: 'v0.2.0',
      publishedAt: '2026-12-07T00:00:00Z',
      releaseUrl: 'https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.2.0',
      releaseNotes: '## v0.2.0\n- **Feature**: One-click update',
      platforms: {
        android: { filename: 'AnywhereAI-android.apk', url: 'https://example.com/AnywhereAI-android.apk', size: 12345 },
        ios: { url: 'https://testflight.apple.com/join/demo' },
      },
    },
    'android',
  )
  assert.ok(fromManifest)
  assert.equal(fromManifest.version, '0.2.0')
  assert.equal(fromManifest.downloadUrl, 'https://example.com/AnywhereAI-android.apk')

  const fromGh = normalizeClientRelease(
    {
      tag_name: 'v0.2.1',
      html_url: 'https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.2.1',
      body: '### Highlights\n- **Fix**: Mobile update link\n\n---\n\n### Downloads\n| x |',
      assets: [
        { name: 'AnywhereAI-linux-x64.deb', browser_download_url: 'https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.1/AnywhereAI-linux-x64.deb', size: 99999 },
      ],
    },
    'linux-x64-deb',
  )
  assert.ok(fromGh)
  assert.equal(fromGh.version, '0.2.1')
  assert.equal(fromGh.downloadFilename, 'AnywhereAI-linux-x64.deb')
  assert.ok(!fromGh.releaseNotes.includes('### Downloads'))
})

test('updateModel: parseReleaseNotesBlocks parses headings, bold-lead bullets, and strips links safely', () => {
  const blocks = parseReleaseNotesBlocks('## What is new\n- **In-app update ([#25](https://github.com/a/b))**: Seamless upgrade\nPlain line')
  assert.deepEqual(blocks, [
    { kind: 'heading', text: 'What is new' },
    { kind: 'bullet', lead: 'In-app update (#25)', text: 'Seamless upgrade' },
    { kind: 'paragraph', text: 'Plain line' },
  ])
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB')
  assert.equal(formatSpeed(512 * 1024), '512.0 KB/s')
})

test('updateModel: badge visibility includes webHotUpdate, normalizeClientRelease preserves sha256/installKind, and zh/en i18n keys match', () => {
  const sha = 'a'.repeat(64)
  const rel = normalizeClientRelease(
    {
      schemaVersion: 1,
      version: '0.2.0',
      tag: 'v0.2.0',
      platforms: {
        android: {
          filename: 'AnywhereAI-android.apk',
          url: 'https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.0/AnywhereAI-android.apk',
          size: 33_000_000,
          sha256: sha,
          strategy: 'in-app',
          installKind: 'apk',
        },
      },
    },
    'android',
  )
  assert.ok(rel)
  assert.equal(rel.downloadSha256, sha)
  assert.equal(rel.strategy, 'in-app')
  assert.equal(rel.installKind, 'apk')

  assert.equal(
    hasVisibleUpdateBadge({
      phase: 'up-to-date',
      currentVersion: '0.1.2',
      latestVersion: '0.1.2',
      webHotUpdate: {
        phase: 'available',
        nativeVersion: '0.1.2',
        activeWebVersion: '0.1.2',
        usingHotBundle: false,
        pendingConfirm: false,
        available: true,
        availableVersion: '0.1.3',
        minNativeVersion: '0.1.2',
        downloadSize: 6_000_000,
        unavailableReason: null,
        progress: null,
        error: null,
        lastAppliedAt: null,
        lastRollbackReason: null,
      },
    }),
    true,
  )

  // C2: URL sanitization and POSIX shell quoting prevent scheme/command injection
  assert.equal(isSafeHttpsUrl('https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.0/AnywhereAI-linux-x64.deb'), true)
  assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false)
  assert.equal(isSafeHttpsUrl('http://insecure.example.com/a.deb'), false)
  assert.equal(isSafeHttpsUrl('https://evil.com/a.deb; rm -rf /'), false)
  assert.equal(quotePosixShellUrl('https://evil.com/a.deb; rm -rf /'), null)
  assert.equal(quotePosixShellUrl('https://evil.com/a.deb;id'), "'https://evil.com/a.deb;id'")
  assert.equal(
    quotePosixShellUrl("https://example.com/o'hare.deb"),
    "'https://example.com/o'\\''hare.deb'",
  )
  const sanitized = normalizeClientRelease(
    {
      schemaVersion: 1,
      version: '0.2.0',
      tag: 'v0.2.0',
      releaseUrl: 'javascript:alert(1)',
      platforms: {
        'linux-x64-deb': { url: 'https://evil.com/a.deb; rm -rf /', filename: 'a.deb' },
      },
    },
    'linux-x64-deb',
  )
  assert.ok(sanitized)
  assert.equal(sanitized.releaseUrl, DEFAULT_RELEASES_PAGE_URL)
  assert.equal(sanitized.downloadUrl, DEFAULT_RELEASES_PAGE_URL)

  const requiredReasons = [
    'windows_unsigned',
    'unpackaged',
    'unsupported_platform',
    'asset_not_in_app',
    'missing_checksum',
    'untrusted_mirror_manifest',
    'asset_missing',
    'system_package',
    'app_translocated',
    'read_only_volume',
    'permission_denied',
    'ios',
    'android',
    'web',
  ]
  for (const r of requiredReasons) {
    assert.ok(zhUpdate[`update.reason.${r}` as keyof typeof zhUpdate], `zh missing update.reason.${r}`)
    assert.ok(enUpdate[`update.reason.${r}` as keyof typeof enUpdate], `en missing update.reason.${r}`)
  }
  const requiredErrors = [
    'E_UPDATE_MIRROR_INVALID',
    'E_WEB_BUNDLE_CHECKSUM_MISMATCH',
    'E_WEB_BUNDLE_SIGNATURE_INVALID',
    'E_WEB_BUNDLE_INCOMPATIBLE',
    'E_WEB_BUNDLE_UNSAFE_PATH',
  ]
  for (const e of requiredErrors) {
    assert.ok(zhUpdate[`update.err.${e}` as keyof typeof zhUpdate], `zh missing update.err.${e}`)
    assert.ok(enUpdate[`update.err.${e}` as keyof typeof enUpdate], `en missing update.err.${e}`)
  }
  assert.deepEqual(Object.keys(zhUpdate).sort(), Object.keys(enUpdate).sort(), 'zh and en update i18n keys must match')
})

test('updateModel: linked remote server upgrade visibility, restart blocking, and safe SSH host resolution', () => {
  const remoteOutdated: RemoteServerUpdateSummary = {
    mode: 'remote',
    connected: true,
    serverUrl: 'https://203.0.113.10',
    currentVersion: '0.1.3',
    latestVersion: '0.1.4',
    canAutoSsh: true,
    autoSshLabel: 'prod-vps',
    autoSshReason: null,
    autoState: makeIdleServerAutoState(),
  }

  // 1. Even when desktop client is already on 0.1.4, outdated remote server (0.1.3) keeps badge visible as server-only update
  assert.equal(isRemoteServerOutdated(remoteOutdated, '0.1.4'), true)
  assert.equal(shouldOfferLinkedServerUpgrade(remoteOutdated, '0.1.4'), true)
  assert.equal(
    hasVisibleUpdateBadge(
      { phase: 'up-to-date', currentVersion: '0.1.4', latestVersion: '0.1.4', webHotUpdate: null },
      remoteOutdated,
    ),
    true,
  )
  const serverOnly = deriveCombinedUpdateStatus(
    { phase: 'up-to-date', currentVersion: '0.1.4', latestVersion: '0.1.4', webHotUpdate: null },
    remoteOutdated,
  )
  assert.equal(serverOnly.serverOnlyUpdate, true)
  assert.equal(serverOnly.serverOutdated, true)
  assert.equal(serverOnly.restartBlockedByServer, false)

  // 2. While server is actively upgrading, restartBlockedByServer is true so desktop will not quit mid-SSH
  const upgradingServer: RemoteServerUpdateSummary = {
    ...remoteOutdated,
    autoState: {
      ...makeIdleServerAutoState(),
      phase: 'upgrading',
      fromVersion: '0.1.3',
      toVersion: '0.1.4',
      progress: { phase: 'backup', percent: 45, message: 'Backing up DB' },
    },
  }
  const combinedUpgrading = deriveCombinedUpdateStatus(
    { phase: 'downloaded', currentVersion: '0.1.3', latestVersion: '0.1.4', webHotUpdate: null },
    upgradingServer,
  )
  assert.equal(combinedUpgrading.restartBlockedByServer, true)
  assert.equal(combinedUpgrading.serverBusy, true)

  // 3. Once server finishes upgrading to 0.1.4 and client is on 0.1.4, badge clears automatically
  const doneServer: RemoteServerUpdateSummary = {
    ...remoteOutdated,
    autoState: {
      ...makeIdleServerAutoState(),
      phase: 'done',
      fromVersion: '0.1.3',
      toVersion: '0.1.4',
    },
  }
  assert.equal(isRemoteServerOutdated(doneServer, '0.1.4'), false)
  assert.equal(shouldOfferLinkedServerUpgrade(doneServer, '0.1.4'), false)
  assert.equal(
    hasVisibleUpdateBadge(
      { phase: 'up-to-date', currentVersion: '0.1.4', latestVersion: '0.1.4', webHotUpdate: null },
      doneServer,
    ),
    false,
  )

  // 4. Staged Web UI hot-update keeps badge visible until reloaded
  assert.equal(
    hasVisibleUpdateBadge({
      phase: 'up-to-date',
      currentVersion: '0.1.3',
      latestVersion: '0.1.4',
      webHotUpdate: {
        phase: 'staged',
        nativeVersion: '0.1.3',
        activeWebVersion: '0.1.4',
        usingHotBundle: true,
        pendingConfirm: true,
        pendingReload: true,
        available: false,
        availableVersion: null,
        minNativeVersion: '0.1.2',
        downloadSize: 0,
        unavailableReason: null,
        progress: null,
        error: null,
        lastAppliedAt: Date.now(),
        lastRollbackReason: null,
      },
    }),
    true,
  )

  // 5. Local mode never offers remote SSH server upgrade
  const localServer: RemoteServerUpdateSummary = {
    ...remoteOutdated,
    mode: 'local',
    serverUrl: 'http://127.0.0.1:8787',
  }
  assert.equal(shouldOfferLinkedServerUpgrade(localServer, '0.1.4'), false)

  // 6. Client SSH fallback matcher rejects stale managedServer for another host and matches ~/.ssh/config safely
  const matched = resolveClientAutoSshCandidate({
    serverUrl: 'https://203.0.113.10',
    managedServer: { authMode: 'keyFile', host: '10.0.0.9', keyPath: '~/.ssh/id_ed25519', url: 'https://other.example.com' },
    sshHosts: [{ alias: 'my-prod', hostName: '203.0.113.10', user: 'root' }],
  })
  assert.equal(matched.ready, true)
  assert.equal(matched.source, 'ssh-config')
  assert.equal(matched.label, 'my-prod')

  // 7. New release (0.1.5) arriving after previous server upgrade done (0.1.4) clears serverDone & offers linked upgrade again
  const newReleaseAfterDone = deriveCombinedUpdateStatus(
    { phase: 'available', currentVersion: '0.1.4', latestVersion: '0.1.5', webHotUpdate: null },
    { ...doneServer, latestVersion: '0.1.5' },
  )
  assert.equal(newReleaseAfterDone.serverOutdated, true)
  assert.equal(newReleaseAfterDone.serverDone, false)
  assert.equal(newReleaseAfterDone.serverOfferLinked, true)

  // 8. Local / disconnected mode never surfaces stale remote server error/needs_auth state
  const localWithStaleErr = deriveCombinedUpdateStatus(
    { phase: 'available', currentVersion: '0.1.3', latestVersion: '0.1.4', webHotUpdate: null },
    {
      ...localServer,
      autoState: { ...makeIdleServerAutoState(), phase: 'needs_auth', error: { code: 'E_SSH_AUTH', message: 'auth' } },
    },
  )
  assert.equal(localWithStaleErr.serverNeedsAction, false)
  assert.equal(localWithStaleErr.serverBusy, false)
  assert.equal(localWithStaleErr.serverDone, false)

  // 9. managedServerMatchesUrl & resolveClientAutoSshCandidate fail closed on missing URL, loopback, keyless keyFile, and match IPv6
  assert.equal(managedServerMatchesUrl({ authMode: 'alias', sshAlias: 'missing' }, 'https://203.0.113.10', []), false)
  assert.equal(managedServerMatchesUrl({ authMode: 'keyFile', host: '127.0.0.1', url: 'http://127.0.0.1:47921' }, 'http://127.0.0.1:47921', []), false)
  assert.equal(
    resolveClientAutoSshCandidate({
      serverUrl: 'https://203.0.113.10',
      managedServer: { authMode: 'keyFile', host: '203.0.113.10', url: 'https://203.0.113.10' },
      sshHosts: [],
    }).ready,
    false,
  )
  const ipv6Match = resolveClientAutoSshCandidate({
    serverUrl: 'https://[2001:db8::1]',
    managedServer: null,
    sshHosts: [{ alias: 'v6', hostName: '2001:db8::1' }],
  })
  assert.equal(ipv6Match.ready, true)
  assert.equal(ipv6Match.label, 'v6')
})

test('updateModel: Plan B silent background staging, zero-SSH self-upgrade parallel restart, and compact highlights', () => {
  // 1. Silent background downloading stays invisible in topbar until ready ('downloaded')
  assert.equal(
    hasVisibleUpdateBadge({
      phase: 'downloading',
      backgroundDownloading: true,
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      webHotUpdate: {
        phase: 'available',
        nativeVersion: '0.1.5',
        activeWebVersion: '0.1.5',
        usingHotBundle: false,
        pendingConfirm: false,
        available: true,
        availableVersion: '0.1.6',
        minNativeVersion: '0.1.2',
        downloadSize: 6_000_000,
        unavailableReason: null,
        progress: null,
        error: null,
        lastAppliedAt: null,
        lastRollbackReason: null,
      },
    }),
    false,
  )
  assert.equal(
    hasVisibleUpdateBadge({
      phase: 'downloaded',
      backgroundDownloading: false,
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
    }),
    true,
  )

  // 2. Standard release with canInstallInApp=true does NOT prefer competing hot-reload path
  const stdCombined = deriveCombinedUpdateStatus(
    {
      phase: 'downloaded',
      canInstallInApp: true,
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      webHotUpdate: {
        phase: 'available',
        nativeVersion: '0.1.5',
        activeWebVersion: '0.1.5',
        usingHotBundle: false,
        pendingConfirm: false,
        webOnly: false,
        available: true,
        availableVersion: '0.1.6',
        minNativeVersion: '0.1.2',
        downloadSize: 6_000_000,
        unavailableReason: null,
        progress: null,
        error: null,
        lastAppliedAt: null,
        lastRollbackReason: null,
      },
    },
    {
      mode: 'remote',
      connected: true,
      serverUrl: 'https://hub.example.com',
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      canAutoSsh: false,
      autoSshLabel: null,
      autoSshReason: 'no_ssh_config',
      selfUpgrade: {
        supported: true,
        phase: 'staged',
        currentVersion: '0.1.5',
        targetVersion: '0.1.6',
        stagedVersion: '0.1.6',
        staged: { version: '0.1.6', sha256: 'a'.repeat(64), hasMigrations: false, newMigrationsCount: 0, stagedAt: '2026-12-14T00:00:00Z' },
        progress: null,
        lastResult: null,
        error: null,
        activeSessionsCount: 0,
        updatedAt: Date.now(),
      },
      autoState: makeIdleServerAutoState(),
    },
  )
  assert.equal(stdCombined.preferHotPath, false)
  assert.equal(stdCombined.clientReady, true)
  assert.equal(stdCombined.serverSelfUpgradeSupported, true)
  assert.equal(stdCombined.serverStaged, true)
  assert.equal(stdCombined.canAutoUpgradeServer, true, 'zero-SSH self-upgrader enables auto server upgrade even without SSH config')
  assert.equal(stdCombined.restartBlockedByServer, false)

  // 3. Server applying via self-upgrader does NOT block parallel Desktop restart (unlike local SSH)
  const parallelCombined = deriveCombinedUpdateStatus(
    { phase: 'downloaded', canInstallInApp: true, currentVersion: '0.1.5', latestVersion: '0.1.6', webHotUpdate: null },
    {
      mode: 'remote',
      connected: true,
      serverUrl: 'https://hub.example.com',
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      canAutoSsh: false,
      autoSshLabel: null,
      autoSshReason: null,
      selfUpgrade: {
        supported: true,
        phase: 'applying',
        currentVersion: '0.1.5',
        targetVersion: '0.1.6',
        stagedVersion: null,
        staged: null,
        progress: { phase: 'switch', percent: 70, message: 'Switching' },
        lastResult: null,
        error: null,
        activeSessionsCount: 0,
        updatedAt: Date.now(),
      },
      autoState: makeIdleServerAutoState(),
    },
  )
  assert.equal(parallelCombined.serverApplying, true)
  assert.equal(parallelCombined.restartBlockedByServer, false)

  // 4. webOnly hot update hides badge cleanly once activeWebVersion reaches latestVersion
  assert.equal(
    hasVisibleUpdateBadge({
      phase: 'available',
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      webHotUpdate: {
        phase: 'applied',
        nativeVersion: '0.1.5',
        activeWebVersion: '0.1.6',
        usingHotBundle: true,
        pendingConfirm: false,
        webOnly: true,
        available: false,
        availableVersion: null,
        minNativeVersion: '0.1.2',
        downloadSize: 0,
        unavailableReason: null,
        progress: null,
        error: null,
        lastAppliedAt: Date.now(),
        lastRollbackReason: null,
      },
    }),
    false,
  )

  // 5. Compact highlights caps visible list and sets hasMore accurately
  const parsed = parseReleaseNotesBlocks('## Highlights\n- **A**: one\n- **B**: two\n- **C**: three\n- **D**: four')
  const compact = extractCompactReleaseHighlights(parsed, 3)
  assert.equal(compact.highlights.length, 3)
  assert.equal(compact.totalCount, 4)
  assert.equal(compact.hasMore, true)

  // 6. Silent background web-hot staging does NOT flash badge; hotBusy excludes serverOnlyUpdate
  assert.equal(
    hasVisibleUpdateBadge({
      phase: 'available',
      backgroundDownloading: false,
      currentVersion: '0.1.5',
      latestVersion: '0.1.5',
      webHotUpdate: {
        phase: 'downloading',
        backgroundDownloading: true,
        nativeVersion: '0.1.5',
        activeWebVersion: '0.1.5',
        usingHotBundle: false,
        pendingConfirm: false,
        webOnly: true,
        available: true,
        availableVersion: '0.1.6',
        minNativeVersion: '0.1.2',
        downloadSize: 6_000_000,
        unavailableReason: null,
        progress: { percent: 25, receivedBytes: 1_500_000, totalBytes: 6_000_000, bytesPerSecond: 500_000 },
        error: null,
        lastAppliedAt: null,
        lastRollbackReason: null,
      },
    }),
    false,
  )

  const hotBusyCombined = deriveCombinedUpdateStatus(
    {
      phase: 'up-to-date',
      currentVersion: '0.1.5',
      latestVersion: '0.1.5',
      webHotUpdate: {
        phase: 'downloading',
        nativeVersion: '0.1.5',
        activeWebVersion: '0.1.5',
        usingHotBundle: false,
        pendingConfirm: false,
        webOnly: true,
        available: false,
        availableVersion: '0.1.6',
        minNativeVersion: '0.1.2',
        downloadSize: 6_000_000,
        unavailableReason: null,
        progress: { percent: 40, receivedBytes: 2_400_000, totalBytes: 6_000_000, bytesPerSecond: 500_000 },
        error: null,
        lastAppliedAt: null,
        lastRollbackReason: null,
      },
    },
    {
      mode: 'remote',
      connected: true,
      serverUrl: 'https://hub.example.com',
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      canAutoSsh: false,
      autoSshLabel: null,
      autoSshReason: null,
      selfUpgrade: null,
      autoState: makeIdleServerAutoState(),
    },
  )
  assert.equal(hotBusyCombined.hotBusy, true)
  assert.equal(hotBusyCombined.serverOnlyUpdate, false, 'active web hot-update must not misclassify as serverOnlyUpdate')

  // 7. Server self-upgrade daemon error/rollback surfaces in serverSelfError, serverError, serverNeedsAction, and badge
  const selfErrServer = {
    mode: 'remote' as const,
    connected: true,
    serverUrl: 'https://hub.example.com',
    currentVersion: '0.1.5',
    latestVersion: '0.1.6',
    canAutoSsh: false,
    autoSshLabel: null,
    autoSshReason: null,
    selfUpgrade: {
      supported: true,
      phase: 'error' as const,
      currentVersion: '0.1.5',
      targetVersion: '0.1.6',
      stagedVersion: null,
      staged: null,
      progress: null,
      lastResult: { ok: false, rolledBack: true, rollbackHealthy: true, restoredVersion: '0.1.5', code: 'E_SERVER_MIGRATION_FAILED' },
      error: { code: 'E_SERVER_MIGRATION_FAILED', message: 'Migration failed' },
      activeSessionsCount: 0,
      updatedAt: Date.now(),
    },
    autoState: makeIdleServerAutoState(),
  }
  const errCombined = deriveCombinedUpdateStatus(
    { phase: 'up-to-date', currentVersion: '0.1.6', latestVersion: '0.1.6', webHotUpdate: null },
    selfErrServer,
  )
  assert.equal(errCombined.serverSelfError, true)
  assert.equal(errCombined.serverError, true)
  assert.equal(errCombined.serverNeedsAction, true)
  assert.equal(errCombined.serverOnlyUpdate, true)
  assert.equal(
    hasVisibleUpdateBadge(
      { phase: 'up-to-date', currentVersion: '0.1.6', latestVersion: '0.1.6', webHotUpdate: null },
      selfErrServer,
    ),
    true,
  )
})

test('updateModel: stale post-cutover applying/staged/error states converge cleanly once live server reaches target version', () => {
  const baseApplying: ServerSelfUpgradeInfo = {
    supported: true,
    phase: 'applying',
    currentVersion: '0.1.7',
    targetVersion: '0.1.7',
    stagedVersion: null,
    staged: null,
    progress: { phase: 'verify', percent: 92, message: 'Starting Chief Super Agent...' },
    lastResult: null,
    error: null,
    activeSessionsCount: 0,
    updatedAt: Date.now(),
  }

  // 1. Live server ALREADY runs 0.1.7 while upgrade-server.sh is still finishing post-healthz cleanup:
  //    serverApplying & badge MUST converge immediately to false!
  const convergedServer: RemoteServerUpdateSummary = {
    mode: 'remote',
    connected: true,
    serverUrl: 'https://hub.example.com',
    currentVersion: '0.1.7',
    latestVersion: '0.1.7',
    canAutoSsh: false,
    autoSshLabel: null,
    autoSshReason: null,
    selfUpgrade: baseApplying,
    autoState: makeIdleServerAutoState(),
  }
  assert.equal(isSelfUpgradeApplyingActive(convergedServer, '0.1.7'), false)
  const combinedConverged = deriveCombinedUpdateStatus(
    { phase: 'up-to-date', currentVersion: '0.1.7', latestVersion: '0.1.7', webHotUpdate: null },
    convergedServer,
  )
  assert.equal(combinedConverged.serverApplying, false)
  assert.equal(combinedConverged.serverBusy, false)
  assert.equal(combinedConverged.serverUpToDate, true)
  assert.equal(combinedConverged.serverOnlyUpdate, false)
  assert.equal(
    hasVisibleUpdateBadge(
      { phase: 'up-to-date', currentVersion: '0.1.7', latestVersion: '0.1.7', webHotUpdate: null },
      convergedServer,
    ),
    false,
  )

  // 2. While live server is still on 0.1.6 (< target 0.1.7), applying remains genuinely active
  const stillApplying: RemoteServerUpdateSummary = {
    ...convergedServer,
    currentVersion: '0.1.6',
    selfUpgrade: { ...baseApplying, currentVersion: '0.1.6' },
  }
  assert.equal(isSelfUpgradeApplyingActive(stillApplying, '0.1.7'), true)
  assert.equal(
    hasVisibleUpdateBadge(
      { phase: 'up-to-date', currentVersion: '0.1.7', latestVersion: '0.1.7', webHotUpdate: null },
      stillApplying,
    ),
    true,
  )

  // 3. reconcileServerSelfUpgrade converges applying -> done both on live selfUpgrade AND on /healthz fallback (liveSelfUpgrade=null)
  const recDirect = reconcileServerSelfUpgrade('0.1.7', baseApplying, null, false, '0.1.7')
  assert.equal(recDirect?.phase, 'done')
  assert.equal(recDirect?.lastResult?.ok, true)
  assert.equal(recDirect?.lastResult?.toVersion, '0.1.7')

  const recFallback = reconcileServerSelfUpgrade('0.1.7', null, { ...baseApplying, currentVersion: '0.1.6' }, false, '0.1.7')
  assert.equal(recFallback?.phase, 'done')
  assert.equal(recFallback?.currentVersion, '0.1.7')

  // 4. Stale staged/staging/error for already-installed version clear cleanly to idle
  const recStaged = reconcileServerSelfUpgrade(
    '0.1.7',
    { ...baseApplying, phase: 'staged', stagedVersion: '0.1.7', staged: { version: '0.1.7', sha256: 'a'.repeat(64), hasMigrations: false, newMigrationsCount: 0, stagedAt: null } },
    null,
    false,
    '0.1.7',
  )
  assert.equal(recStaged?.phase, 'idle')
  assert.equal(recStaged?.staged, null)

  const recErr = reconcileServerSelfUpgrade(
    '0.1.7',
    { ...baseApplying, phase: 'error', error: { code: 'E_SERVER_UPGRADE_FAILED', message: 'old error' } },
    null,
    false,
    '0.1.7',
  )
  assert.equal(recErr?.phase, 'idle')
  assert.equal(recErr?.error, null)

  // 5. isSelfUpgradeDoneForTarget handles explicit target, null target with done result, and null target with newer live version
  assert.equal(isSelfUpgradeDoneForTarget('0.1.7', baseApplying, '0.1.7'), true)
  assert.equal(isSelfUpgradeDoneForTarget('0.1.6', baseApplying, '0.1.7'), false)
  assert.equal(isSelfUpgradeDoneForTarget(null, { ...baseApplying, phase: 'done', lastResult: { ok: true, toVersion: '0.1.7' } }, null), true)
  assert.equal(isSelfUpgradeDoneForTarget('0.1.7', null, null, '0.1.6'), true)
})

test('useAppUpdate store: post-restart watcher, passive applying auto-poll, SSE reconnect refresh, and cadence constants', async () => {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
  const prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage
  const prevFetch = globalThis.fetch

  const winListeners = new Map<string, Set<(...a: unknown[]) => void>>()
  const docListeners = new Map<string, Set<(...a: unknown[]) => void>>()
  const storeMap = new Map<string, string>()
  const sessMap = new Map<string, string>()

  const streamStateListeners = new Set<(state: string) => void>()
  let mockStreamState = 'reconnecting'
  let versionResponse: { status: number; body: Record<string, unknown> } | 'throw' = 'throw'
  let versionCalls = 0
  let onStateCallback: ((st: Record<string, unknown>) => void) | null = null

  const makeStorage = (m: Map<string, string>) => ({
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)) },
    removeItem: (k: string) => { m.delete(k) },
    clear: () => { m.clear() },
  })
  const makeTarget = (map: Map<string, Set<(...a: unknown[]) => void>>) => ({
    addEventListener: (ev: string, fn: (...a: unknown[]) => void) => {
      if (!map.has(ev)) map.set(ev, new Set())
      map.get(ev)!.add(fn)
    },
    removeEventListener: (ev: string, fn: (...a: unknown[]) => void) => {
      map.get(ev)?.delete(fn)
    },
    dispatchEvent: (ev: Event) => {
      for (const fn of map.get(ev.type) ?? []) fn(ev)
      return true
    },
  })

  try {
    const winObj: Record<string, unknown> = {
      ...makeTarget(winListeners),
      location: { protocol: 'http:', origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/', hash: '' },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      sessionStorage: makeStorage(sessMap),
      localStorage: makeStorage(storeMap),
      aaUpdater: {
        getState: async () => ({
          ok: true,
          value: {
            phase: 'up-to-date',
            currentVersion: '0.1.7',
            platform: 'darwin',
            arch: 'arm64',
            platformKey: 'darwin-arm64',
            mode: 'in-app',
            canInstallInApp: true,
            inAppUnavailableReason: null,
            latestVersion: '0.1.7',
            tag: 'v0.1.7',
            publishedAt: null,
            releaseNotes: '',
            releaseUrl: DEFAULT_RELEASES_PAGE_URL,
            downloadUrl: null,
            downloadFilename: null,
            downloadSize: 0,
            downloadSha256: null,
            checkedAt: Date.now(),
            progress: null,
            error: null,
            justUpdated: null,
            reminder: { skippedVersion: null, snoozeUntil: 0, snoozeCount: 0, shouldPrompt: false },
            serverManifest: null,
            webHotUpdate: null,
          },
        }),
        onState: (cb: (st: Record<string, unknown>) => void) => { onStateCallback = cb; return () => {} },
        getServerContext: async () => ({
          ok: true,
          value: {
            mode: 'remote',
            connected: true,
            serverUrl: 'https://hub.example.test',
            managedServer: null,
            sshHosts: [],
            sshKeys: [],
            latestServerRelease: { version: '0.1.7', tag: 'v0.1.7' },
            latestVersion: '0.1.7',
            upgrading: false,
            canAutoSsh: false,
            autoSshLabel: null,
            autoSshReason: 'no_ssh_config',
            autoState: makeIdleServerAutoState(),
          },
        }),
        getServerAutoState: async () => ({ ok: true, value: makeIdleServerAutoState() }),
        onServerAutoState: () => () => {},
        onServerProgress: () => () => {},
        resetServerAutoState: async () => ({ ok: true, value: makeIdleServerAutoState() }),
        confirmWebBundle: async () => ({ ok: true, value: {} }),
        clearJustUpdated: async () => ({ ok: true, value: {} }),
      },
    }
    ;(globalThis as Record<string, unknown>).window = winObj
    ;(globalThis as Record<string, unknown>).document = { ...makeTarget(docListeners), visibilityState: 'visible' }
    ;(globalThis as Record<string, unknown>).localStorage = makeStorage(storeMap)
    ;(globalThis as Record<string, unknown>).sessionStorage = makeStorage(sessMap)
    storeMap.set('aa.hub', JSON.stringify({ url: 'https://hub.example.test', token: 'tok-test' }))

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/v1/server/version')) {
        versionCalls += 1
        if (versionResponse === 'throw') throw new Error('ECONNREFUSED')
        return new Response(JSON.stringify(versionResponse.body), {
          status: versionResponse.status,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/v1/healthz')) {
        if (versionResponse === 'throw' || versionResponse.status >= 500) {
          return new Response('down', { status: 502 })
        }
        return new Response(JSON.stringify({ ok: true, version: versionResponse.body.version }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const out = await build({
      stdin: {
        contents: `
          export * from './src/features/update/useAppUpdate.ts'
          export * from './src/features/update/updateModel.ts'
        `,
        resolveDir: webRoot,
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
      plugins: [
        {
          name: 'mock-stream-and-react',
          setup(b) {
            b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'mock-react' }))
            b.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
              contents: `
                export const useEffect = (fn) => { try { fn() } catch {} };
                export const useSyncExternalStore = (sub, get) => { const unsub = sub(() => {}); const v = get(); unsub?.(); return v; };
                export const useCallback = (fn) => fn;
                export const useMemo = (fn) => fn();
                export const useRef = (v) => ({ current: v });
                export const useState = (v) => [typeof v === 'function' ? v() : v, () => {}];
              `,
              loader: 'js',
            }))
            b.onLoad({ filter: /src\/lib\/api\/clientStream\.ts$/ }, () => ({
              contents: `
                export const clientStream = () => ({
                  get state() { return globalThis.__aaTestStreamState?.get?.() ?? 'idle' },
                  onState(fn) { globalThis.__aaTestStreamState?.add?.(fn); return () => {} },
                })
              `,
              loader: 'js',
            }))
          },
        },
      ],
    })

    ;(globalThis as Record<string, unknown>).__aaTestStreamState = {
      get: () => mockStreamState,
      add: (fn: (st: string) => void) => streamStateListeners.add(fn),
    }

    const modUrl = `data:text/javascript;base64,${Buffer.from(out.outputFiles[0]!.text).toString('base64')}`
    const mod = await import(modUrl) as {
      MOBILE_CHECK_INTERVAL_MS: number
      RESUME_MIN_GAP_MS: number
      getAppUpdateSnapshot: () => {
        state: Record<string, unknown>
        serverSummary: RemoteServerUpdateSummary
        postRestartSync: { status: string; toServerVersion: string | null } | null
      }
      startPostRestartServerWatcher: (notice: Record<string, unknown>, opts?: { pollIntervalMs?: number; timeoutMs?: number }) => void
      refreshServerUpdateInfo: () => Promise<RemoteServerUpdateSummary>
      wakeServerWatchers: () => void
      clearPostRestartSync: () => void
      hasVisibleUpdateBadge: typeof hasVisibleUpdateBadge
      useAppUpdate: () => unknown
      __resetAppUpdateForTests: () => void
    }

    // Cadence constants updated to responsive 30m periodic / 15m foreground cooldown
    assert.equal(mod.MOBILE_CHECK_INTERVAL_MS, 30 * 60 * 1000)
    assert.equal(mod.RESUME_MIN_GAP_MS, 15 * 60 * 1000)

    // Trigger initOnce() by calling useAppUpdate() (subscribes our mocked store & stream listeners)
    mod.useAppUpdate()
    await new Promise((r) => setTimeout(r, 30))

    // Scenario A: Client restarted to 0.1.7 while server is down, then server comes up on 0.1.7
    // with daemon STILL reporting trailing phase='applying' during post-healthz cleanup.
    // Waking via SSE reconnect MUST converge postRestartSync AND serverSummary immediately (zero stuck badge)!
    versionResponse = 'throw'
    mod.startPostRestartServerWatcher(
      {
        fromVersion: '0.1.6',
        toVersion: '0.1.7',
        completedAt: Date.now(),
        serverUpgrade: { triggered: true, fromVersion: '0.1.6', toVersion: '0.1.7' },
      },
      { pollIntervalMs: 5_000, timeoutMs: 10_000 },
    )
    assert.equal(mod.getAppUpdateSnapshot().postRestartSync?.status, 'waiting')
    await new Promise((r) => setTimeout(r, 30))

    // Server boots on 0.1.7 (daemon still transiently says applying) + SSE stream reconnects to live!
    versionResponse = {
      status: 200,
      body: {
        version: '0.1.7',
        selfUpgrade: {
          supported: true,
          phase: 'applying',
          currentVersion: '0.1.7',
          targetVersion: '0.1.7',
          stagedVersion: null,
          staged: null,
          progress: { phase: 'verify', percent: 92, message: 'Starting Chief' },
          lastResult: null,
          error: null,
          activeSessionsCount: 0,
          updatedAt: Date.now(),
        },
      },
    }
    mockStreamState = 'live'
    for (const fn of streamStateListeners) fn('live')

    const deadlineA = Date.now() + 1_500
    while (mod.getAppUpdateSnapshot().postRestartSync?.status === 'waiting' && Date.now() < deadlineA) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const snapA = mod.getAppUpdateSnapshot()
    assert.equal(snapA.postRestartSync?.status, 'done', 'post-restart watcher must converge immediately on reconnect')
    assert.equal(snapA.serverSummary.currentVersion, '0.1.7')
    assert.equal(snapA.serverSummary.selfUpgrade?.phase, 'done', 'trailing applying must reconcile to done once live version >= target')
    mod.clearPostRestartSync()
    assert.equal(
      mod.hasVisibleUpdateBadge(
        { phase: 'up-to-date', currentVersion: '0.1.7', latestVersion: '0.1.7', webHotUpdate: null },
        mod.getAppUpdateSnapshot().serverSummary,
      ),
      false,
      'top-bar update badge must disappear immediately after convergence',
    )

    // Scenario B: Passive `refreshServerUpdateInfo` observes server genuinely applying 0.1.6 -> 0.1.7
    // without justUpdated, and auto-polls + converges via wake when 0.1.7 comes online!
    mod.__resetAppUpdateForTests()
    versionResponse = {
      status: 200,
      body: {
        version: '0.1.6',
        selfUpgrade: {
          supported: true,
          phase: 'applying',
          currentVersion: '0.1.6',
          targetVersion: '0.1.7',
          stagedVersion: null,
          staged: null,
          progress: { phase: 'backup', percent: 50, message: 'Backing up' },
          lastResult: null,
          error: null,
          activeSessionsCount: 0,
          updatedAt: Date.now(),
        },
      },
    }
    const midSnap = await mod.refreshServerUpdateInfo()
    assert.equal(midSnap.currentVersion, '0.1.6')
    assert.equal(midSnap.selfUpgrade?.phase, 'applying')

    // Now server finishes upgrade to 0.1.7 and SSE reconnect wakes the passive applying watcher!
    versionResponse = {
      status: 200,
      body: {
        version: '0.1.7',
        selfUpgrade: {
          supported: true,
          phase: 'done',
          currentVersion: '0.1.7',
          targetVersion: '0.1.7',
          stagedVersion: null,
          staged: null,
          progress: { phase: 'done', percent: 100, message: 'Done' },
          lastResult: { ok: true, fromVersion: '0.1.6', toVersion: '0.1.7' },
          error: null,
          activeSessionsCount: 0,
          updatedAt: Date.now(),
        },
      },
    }
    mod.wakeServerWatchers()
    const deadlineB = Date.now() + 1_500
    while (mod.getAppUpdateSnapshot().serverSummary.currentVersion !== '0.1.7' && Date.now() < deadlineB) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const snapB = mod.getAppUpdateSnapshot()
    assert.equal(snapB.serverSummary.currentVersion, '0.1.7')
    assert.equal(snapB.serverSummary.selfUpgrade?.phase, 'done')
    assert.equal(snapB.serverSummary.autoState.phase, 'done')

    // Scenario C: Standalone SSE reconnect from offline -> live triggers server version refresh automatically
    const callsBeforeReconnect = versionCalls
    mockStreamState = 'offline'
    for (const fn of streamStateListeners) fn('offline')
    versionResponse = {
      status: 200,
      body: { version: '0.1.8', selfUpgrade: null },
    }
    // Wait for reconnect refresh throttle window only if needed -> here serverSummary is up to date,
    // mark outdated first via onState so reconnect refreshes immediately!
    onStateCallback?.({
      ...mod.getAppUpdateSnapshot().state,
      latestVersion: '0.1.8',
    })
    await new Promise((r) => setTimeout(r, 25))
    mockStreamState = 'live'
    for (const fn of streamStateListeners) fn('live')
    await new Promise((r) => setTimeout(r, 40))
    assert.ok(versionCalls > callsBeforeReconnect, 'SSE reconnect to live must refresh /api/v1/server/version')
    assert.equal(mod.getAppUpdateSnapshot().serverSummary.currentVersion, '0.1.8')

    mod.__resetAppUpdateForTests()
  } finally {
    delete (globalThis as Record<string, unknown>).__aaTestStreamState
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWindow
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDocument
    if (prevLocalStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage
    else (globalThis as Record<string, unknown>).localStorage = prevLocalStorage
    if (prevSessionStorage === undefined) delete (globalThis as Record<string, unknown>).sessionStorage
    else (globalThis as Record<string, unknown>).sessionStorage = prevSessionStorage
    globalThis.fetch = prevFetch
  }
})
