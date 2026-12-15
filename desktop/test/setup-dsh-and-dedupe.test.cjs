"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSetupRuntime } = require("../src/setup.cjs");
const { createBootstrapAgentManager } = require("../src/bootstrap-agent.cjs");

function makeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), "utf8"),
    decryptString: (b) => Buffer.from(b).toString("utf8"),
  };
}

function makeFakeApp(userDataDir, homeDir) {
  return {
    getPath: (key) => (key === "userData" ? userDataDir : homeDir),
    getVersion: () => "0.1.0-test",
    isPackaged: false,
  };
}

function makeFakeManager(initialState = "stopped") {
  let state = initialState;
  const calls = [];
  return {
    calls,
    setState: (next) => { state = next; },
    status: () => ({ state, node: state !== "stopped" }),
    stop: async () => { calls.push("stop"); state = "stopped"; },
    start: async () => { calls.push("start"); state = "online"; },
    wake: () => { calls.push("wake"); state = "online"; },
    adoptDevice: async (input) => { calls.push({ op: "adoptDevice", ...input }); },
    pair: async (input) => { calls.push({ op: "pair", ...input }); return { deviceId: "dev_paired_new", deviceToken: "tok_new" }; },
    resetDiscoveryAgent: () => {},
  };
}

test("desktop discovers ZCode CLI and enables it as a structured device agent", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-zcode-setup-"));
  const oldPath = process.env.PATH;
  const manager = makeFakeManager();
  const rt = createSetupRuntime({
    app: makeFakeApp(root, root), safeStorage: makeSafeStorage(),
    webIndex: path.join(root, "index.html"), getManager: () => manager,
  });
  t.after(async () => {
    process.env.PATH = oldPath;
    await rt.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const win = process.platform === "win32";
  const cli = path.join(root, win ? "zcode.cjs" : "zcode");
  fs.writeFileSync(cli, "#!/usr/bin/env node\nconsole.log('zcode --prompt --json --mode --resume')\n", { mode: 0o755 });
  if (win) fs.writeFileSync(path.join(root, "zcode.cmd"), '@node "%~dp0\\zcode.cjs" %*\r\n');
  process.env.PATH = [root, path.dirname(process.execPath), oldPath].join(path.delimiter);
  const card = (await rt.scanAgents()).find(a => a.id === "zcode");
  assert.equal(card?.installed, true);
  assert.equal(card.transport, undefined);
  await rt.enableAgents({ ids: ["zcode"] });
  assert.equal(rt.configuredAgents().find(a => a.id === "zcode")?.adapter.kind, "zcode");
});

test("scanAgents, configureModel, enableAgents, and remote adapters never expose or register bundled dsh as a standalone device CLI", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-no-dsh-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  // Seed a legacy v0.1.0 setup-secrets.bin that previously had 'dsh' in agentIds in remote mode.
  const secretsFile = path.join(userDataDir, "setup-secrets.bin");
  fs.writeFileSync(
    secretsFile,
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: "http://127.0.0.1:19999",
        clientToken: "aat_legacy_client_token_123456",
        device: { deviceId: "dev_mac_1", deviceToken: "aat_dev_1", hubUrl: "ws://127.0.0.1:19999/api/v1/link" },
        agentIds: ["dsh"],
        model: {
          protocol: "openai",
          wireApi: "openai-completions",
          url: "https://api.deepseek.com/v1",
          key: "sk-deepseek-test-12345678",
          model: "deepseek-chat",
          models: ["deepseek-chat"],
        },
      }),
      "utf8",
    ),
  );

  const mgr = makeFakeManager("stopped");
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => mgr,
    machineFingerprint: "fp-test-mac-1",
  });

  t.after(async () => {
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. scanAgents() must NEVER list bundled `dsh`
  const scanned = await rt.scanAgents();
  assert.equal(scanned.some((a) => a.id === "dsh"), false, "scanAgents must not expose bundled DSH as a local CLI agent");

  // 2. restoreAdapters() in remote mode must skip legacy 'dsh' and produce ZERO local dsh adapters
  await rt.restoreAdapters();
  assert.deepEqual(rt.configuredAgents(), [], "remote mode must not register bundled DSH as a device CLI adapter");

  // 3. enableAgents({ ids: ['dsh'] }) (e.g. from stale persisted preferences) must silently strip 'dsh' and never fail
  await rt.enableAgents({ ids: ["dsh"] });
  assert.deepEqual(rt.configuredAgents(), [], "enableAgents must strip legacy 'dsh' instead of registering it");
  const saved = JSON.parse(fs.readFileSync(secretsFile, "utf8"));
  assert.deepEqual(saved.agentIds, [], "persisted agentIds must not retain 'dsh'");

  // 4. nodeMeta exposes machineFingerprint cleanly
  assert.deepEqual(rt.nodeMeta(), { machineFingerprint: "fp-test-mac-1" });

  // 5. Custom ACP: reserved IDs (`dsh`, `ds-bot`) and bundled runtime paths stay blocked,
  //    while a user's standalone local `dsh` CLI can be registered under a custom id (issue #16).
  await assert.rejects(
    () => rt.saveCustomAcp({ id: "dsh", name: "Shadow", command: "dsh", args: ["--profile", "acp"] }),
    (err) => err?.code === "E_VALIDATION",
  );
  await assert.rejects(
    () => rt.saveCustomAcp({ id: "ds-bot", name: "Shadow", command: "dsh", args: ["--profile", "acp"] }),
    (err) => err?.code === "E_VALIDATION",
  );
  await assert.rejects(
    () => rt.saveCustomAcp({ id: "bad-ds-bot", name: "Bad", command: "ds-bot", args: [] }),
    (err) => err?.code === "E_VALIDATION",
  );
  await assert.rejects(
    () => rt.saveCustomAcp({ id: "bad-bundled", name: "Bad", command: "/app/resources/runtime/node_modules/@deepseek-ai/dsh-acp/bin/dsh", args: [] }),
    (err) => err?.code === "E_VALIDATION",
  );
  const savedCustom = await rt.saveCustomAcp({
    id: "local-dsh-custom",
    name: "Local DSH",
    command: "dsh",
    args: ["--profile", "acp"],
  });
  assert.ok(
    savedCustom.customAcpAgents.some((a) => a.id === "local-dsh-custom" && a.command === "dsh"),
    "user-installed local dsh CLI must be allowed as a custom ACP agent under a non-reserved id",
  );
  assert.ok(
    savedCustom.agents.some((a) => a.id === "dsh-acp" && a.transport === "acp"),
    "built-in dsh-acp dialect must be exposed in scanAgents without exposing reserved id 'dsh'",
  );
});

test("joinRemote revokes superseded same-server device and same-machine offline duplicates while protecting super/relay/other devices", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-dedupe-"));
  const userDataDir = path.join(tmpDir, "userdata");
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const revokedIds = [];
  let joinSeq = 0;
  const hubDevices = [
    { id: "dev_chief_server", name: "AnywhereAI Super Agent", platform: "linux", revoked: false, online: true, agents: [{ id: "chief", kind: "super" }], meta: { machineFingerprint: "fp-same-mac" } },
    { id: "dev_prev_same_app", name: "Mac", platform: "macos", revoked: false, online: false, agents: [{ id: "dsh", kind: "cli" }] },
    { id: "dev_old_reinstall_offline", name: "TEST-MACBOOK-PRO", platform: "macos", revoked: false, online: false, agents: [{ id: "codex", kind: "cli" }], meta: { machineFingerprint: "fp-same-mac" } },
    { id: "dev_same_mac_online_other", name: "TEST-MACBOOK-PRO-2", platform: "macos", revoked: false, online: true, agents: [], meta: { machineFingerprint: "fp-same-mac" } },
    { id: "dev_other_mac_offline", name: "Mac-Studio", platform: "macos", revoked: false, online: false, agents: [], meta: { machineFingerprint: "fp-different-mac" } },
    { id: "dev_ssh_relay_offline", name: "devbox", platform: "linux", revoked: false, online: false, agents: [], meta: { transport: "ssh-relay", machineFingerprint: "fp-same-mac" } },
  ];

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/healthz") return send(200, { ok: true });
      if (req.url === "/api/v1/join" && req.method === "POST") {
        joinSeq++;
        const newId = `dev_joined_${joinSeq}`;
        hubDevices.push({ id: newId, name: "TEST-MACBOOK-PRO", platform: "macos", revoked: false, online: true, agents: [], meta: { machineFingerprint: "fp-same-mac" } });
        return send(200, {
          role: "device",
          deviceId: newId,
          deviceToken: `aat_dev_${joinSeq}_valid_token`,
          clientToken: `aat_client_${joinSeq}_valid_token`,
          scope: "full",
        });
      }
      if (req.url === "/api/v1/devices" && req.method === "GET") {
        return send(200, { devices: hubDevices });
      }
      const m = /^\/api\/v1\/devices\/([^/]+)\/revoke$/.exec(req.url || "");
      if (m && req.method === "POST") {
        const id = decodeURIComponent(m[1]);
        revokedIds.push(id);
        const row = hubDevices.find((d) => d.id === id);
        if (row) row.revoked = true;
        return send(200, { revoked: true });
      }
      if (req.url === "/api/v1/server/chief-model" || req.url === "/api/v1/digest/settings/gateway-sync") {
        return send(200, { ok: true, configured: true, chiefOnline: true });
      }
      return send(404, { error: { code: "E_NOT_FOUND" } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Seed prior pairing on the same server (with legacy 'dsh' in agentIds).
  const secretsFile = path.join(userDataDir, "setup-secrets.bin");
  fs.writeFileSync(
    secretsFile,
    Buffer.from(
      JSON.stringify({
        mode: "remote",
        target: baseUrl,
        clientToken: "aat_old_client_token_123456",
        device: { deviceId: "dev_prev_same_app", deviceToken: "aat_old_dev_token", hubUrl: baseUrl.replace("http", "ws") + "/api/v1/link" },
        agentIds: ["dsh"],
      }),
      "utf8",
    ),
  );

  const mgr = makeFakeManager("stopped");
  const rt = createSetupRuntime({
    app: makeFakeApp(userDataDir, fakeHome),
    safeStorage: makeSafeStorage(),
    webIndex,
    getManager: () => mgr,
    machineFingerprint: "fp-same-mac",
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await rt.startGateway();
  const joined = await rt.joinRemote({ url: baseUrl, code: "DEV1-2345" });
  assert.equal(joined.deviceId, "dev_joined_1");

  // Must revoke prevDeviceId AND the offline same-machine reinstall duplicate, and NOTHING else.
  assert.deepEqual(revokedIds.sort(), ["dev_old_reinstall_offline", "dev_prev_same_app"]);

  // Legacy 'dsh' must have been stripped on joinRemote.
  const saved = JSON.parse(fs.readFileSync(secretsFile, "utf8"));
  assert.deepEqual(saved.agentIds, []);

  // Subsequent reuseConnectedRemote() on the same server must reuse dev_joined_1 without calling /api/v1/join again!
  const reused = await rt.reuseConnectedRemote({ url: baseUrl });
  assert.ok(reused);
  assert.equal(reused.reused, true);
  assert.equal(reused.deviceId, "dev_joined_1");
  assert.equal(joinSeq, 1, "reuseConnectedRemote must not trigger a second /api/v1/join");

  // During a transient disconnect (`backoff` with active node), reuseConnectedRemote() must wake the existing
  // DeviceNode instead of calling stop() so running local sessions continue uninterrupted.
  mgr.calls.length = 0;
  mgr.setState("backoff");
  const woken = await rt.reuseConnectedRemote({ url: baseUrl });
  assert.ok(woken);
  assert.equal(woken.reused, true);
  assert.ok(mgr.calls.includes("wake"), "reuseConnectedRemote must wake an existing reconnecting manager");
  assert.ok(!mgr.calls.includes("stop"), "reuseConnectedRemote must NOT stop an active manager during transient backoff");

  // If dev_joined_1 is later revoked on the Hub, reuseConnectedRemote() returns null so fresh pairing can proceed.
  hubDevices.find((d) => d.id === "dev_joined_1").revoked = true;
  const afterRevoke = await rt.reuseConnectedRemote({ url: baseUrl });
  assert.equal(afterRevoke, null);
});

test("BootstrapAgent connect_client_and_sync reuses existing valid same-server pairing instead of creating a duplicate device", async () => {
  const calls = [];
  const events = [];
  let turn = 0;

  const setup = {
    status: async () => ({
      mode: "remote",
      serverUrl: "https://hub.example.test",
      deviceId: "dev_existing_mac",
      model: { configured: true, model: "deepseek-chat", protocol: "openai", url: "https://api.deepseek.com/v1" },
      sshHosts: [],
      sshKeys: [],
    }),
    getModelConfigInternal: () => ({
      protocol: "openai",
      url: "https://api.deepseek.com/v1",
      key: "sk-test-12345678",
      model: "deepseek-chat",
    }),
    reuseConnectedRemote: async (input) => {
      calls.push({ op: "reuseConnectedRemote", url: input.url });
      return { hub: { url: "http://127.0.0.1:51234", token: "tok_existing" }, deviceId: "dev_existing_mac", reused: true };
    },
    joinRemote: async (input) => {
      calls.push({ op: "joinRemote", url: input.url, code: input.code });
      return { hub: { url: "http://127.0.0.1:51234", token: "tok_new" }, deviceId: "dev_duplicate_mac" };
    },
    connectRemote: async () => {
      calls.push({ op: "connectRemote" });
      return { hub: { url: "http://127.0.0.1:51234", token: "tok_conn" }, deviceId: "dev_conn" };
    },
    syncModelToServer: async () => ({ synced: true, chief: { configured: true, chiefOnline: true } }),
    getChiefModelStatus: async () => ({ ok: true, configured: true, chiefOnline: true }),
  };

  let capturedKickoff = "";
  const mgr = createBootstrapAgentManager({
    setup,
    emitEvent: (evt) => events.push(evt),
    chiefOnlinePollMs: 0,
    fetchImpl: async (_url, init) => {
      turn++;
      const body = JSON.parse(init.body);
      if (turn === 1) {
        capturedKickoff = String(body.messages?.[1]?.content || "");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: "",
                tool_calls: [{
                  id: "tc_1",
                  type: "function",
                  function: {
                    name: "connect_client_and_sync",
                    arguments: JSON.stringify({ url: "https://hub.example.test", deviceCode: "DEV-UNUSED-1" }),
                  },
                }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "已复用本机连接并同步总管。" } }] }),
      };
    },
  });

  const started = await mgr.start({ mode: "manage-server", lang: "zh", engine: "api", errorContext: "E_SSH_AUTH (key rejected)" });
  for (let i = 0; i < 40; i++) {
    if (events.some((e) => e.type === "assistant_message")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  await mgr.close({ sessionId: started.sessionId });

  assert.ok(capturedKickoff.includes("E_SSH_AUTH (key rejected)"), "errorContext must be forwarded into bootstrap kickoff");
  assert.equal(calls.filter((c) => c.op === "reuseConnectedRemote").length, 1);
  assert.equal(calls.filter((c) => c.op === "joinRemote").length, 0, "must NOT call joinRemote when existing same-server pairing is valid");
  const card = events.find((e) => e.type === "connected_card");
  assert.ok(card);
  assert.equal(card.deviceId, "dev_existing_mac");
  assert.equal(card.chiefOnline, true);
});
