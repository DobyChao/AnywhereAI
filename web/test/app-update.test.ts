import test from 'node:test'
import assert from 'node:assert/strict'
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
  makeIdleServerAutoState,
  managedServerMatchesUrl,
  nextSnoozePrefs,
  normalizeClientRelease,
  parseReleaseNotesBlocks,
  quotePosixShellUrl,
  resolveClientAutoSshCandidate,
  shouldOfferLinkedServerUpgrade,
  REMINDER_BACKOFF_MS,
  DEFAULT_RELEASES_PAGE_URL,
  type RemoteServerUpdateSummary,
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
