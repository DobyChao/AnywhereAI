"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  normalizeGatewayBaseUrl,
  buildModelListCandidates,
  extractGatewayInputModalities,
  parseGatewayModelRows,
  listGatewayModels,
  verifyGatewayModel,
} = require("../src/model-gateway.cjs");
const { createSetupRuntime } = require("../src/setup.cjs");
const { createBootstrapAgentManager } = require("../src/bootstrap-agent.cjs");

test("normalizeGatewayBaseUrl strips accidentally pasted endpoint suffixes cleanly", () => {
  assert.equal(normalizeGatewayBaseUrl("https://api.deepseek.com/v1/chat/completions/"), "https://api.deepseek.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://api.openai.com/v1/responses"), "https://api.openai.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://api.anthropic.com/v1/messages"), "https://api.anthropic.com/v1");
  assert.equal(normalizeGatewayBaseUrl("https://openrouter.ai/api/v1/models"), "https://openrouter.ai/api/v1");
  assert.equal(normalizeGatewayBaseUrl("https://open.bigmodel.cn/api/paas/v4/"), "https://open.bigmodel.cn/api/paas/v4");
});

test("buildModelListCandidates covers all major gateway URL patterns without duplicate /v1/v1", () => {
  assert.deepEqual(
    buildModelListCandidates("https://api.anthropic.com", "anthropic").slice(0, 2),
    ["https://api.anthropic.com/v1/models", "https://api.anthropic.com/models"],
  );
  const anthV1 = buildModelListCandidates("https://api.anthropic.com/v1", "anthropic");
  assert.equal(anthV1[0], "https://api.anthropic.com/v1/models");
  assert.ok(!anthV1.some((u) => u.includes("/v1/v1")), "Must never generate /v1/v1/models");

  const dsAnthV1 = buildModelListCandidates("https://api.deepseek.com/anthropic/v1", "anthropic");
  assert.equal(dsAnthV1[0], "https://api.deepseek.com/anthropic/v1/models");
  assert.ok(dsAnthV1.includes("https://api.deepseek.com/v1/models"), "Multi-segment /anthropic/v1 must strip down to root /v1/models");

  const qwen = buildModelListCandidates("https://dashscope.aliyuncs.com/compatible-mode/v1", "openai");
  assert.equal(qwen[0], "https://dashscope.aliyuncs.com/compatible-mode/v1/models");

  const zhipu = buildModelListCandidates("https://open.bigmodel.cn/api/paas/v4", "openai");
  assert.equal(zhipu[0], "https://open.bigmodel.cn/api/paas/v4/models");

  const gemini = buildModelListCandidates("https://generativelanguage.googleapis.com/v1beta/openai", "openai");
  assert.equal(gemini[0], "https://generativelanguage.googleapis.com/v1beta/openai/models");

  const customPrefix = buildModelListCandidates("https://gw.example.com/tenant", "openai");
  assert.deepEqual(customPrefix.slice(0, 2), [
    "https://gw.example.com/tenant/models",
    "https://gw.example.com/tenant/v1/models",
  ]);

  const ollama = buildModelListCandidates("http://127.0.0.1:11434", "openai");
  assert.equal(ollama[0], "http://127.0.0.1:11434/v1/models");
  assert.ok(ollama.includes("http://127.0.0.1:11434/api/tags"));
});

test("listGatewayModels handles Anthropic x-api-key + cursor pagination, Bearer proxy fallback, and large OpenRouter catalogs", async () => {
  // 1. Official Anthropic: sends x-api-key WITHOUT conflicting Authorization header and follows has_more pagination
  const anthSeen = [];
  const anthRes = await listGatewayModels({
    protocol: "anthropic",
    url: "https://api.anthropic.com",
    key: "sk-ant-test-123456",
    fetchImpl: async (url, opts) => {
      anthSeen.push({ url, headers: opts.headers });
      assert.equal(opts.headers["x-api-key"], "sk-ant-test-123456");
      assert.equal(opts.headers["anthropic-version"], "2023-06-01");
      assert.equal(opts.headers.authorization, undefined, "Must not send conflicting Authorization header on primary Anthropic attempt");
      if (!url.includes("after_id=")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }],
            has_more: true,
            last_id: "claude-sonnet-4-5",
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "claude-opus-4-5", display_name: "Claude Opus 4.5" }],
          has_more: false,
        }),
      };
    },
  });
  assert.deepEqual(anthRes.models, [
    { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
    { id: "claude-opus-4-5", name: "Claude Opus 4.5" },
  ]);
  assert.equal(anthSeen.length, 2);

  // 2. Bearer-only Anthropic proxy / DeepSeek /anthropic fallback retries with Authorization: Bearer on 401
  const proxyRes = await listGatewayModels({
    protocol: "anthropic",
    url: "https://api.deepseek.com/anthropic",
    key: "sk-ds-test-123456",
    fetchImpl: async (url, opts) => {
      if (url.includes("/anthropic/")) {
        return { ok: false, status: 404, body: { cancel: async () => {} } };
      }
      if (!opts.headers.authorization) {
        return { ok: false, status: 401, body: { cancel: async () => {} } };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
        }),
      };
    },
  });
  assert.deepEqual(proxyRes.models.map((m) => m.id), ["deepseek-chat", "deepseek-reasoner"]);

  // 3. Large OpenRouter-style catalog (> 200 models) is NOT prematurely truncated at 200
  const bigRows = Array.from({ length: 260 }, (_, idx) => ({ id: `vendor/model-${idx}`, name: `Model ${idx}` }));
  const openRouterRes = await listGatewayModels({
    protocol: "openai",
    url: "https://openrouter.ai/api/v1",
    key: "sk-or-test-123456",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: bigRows }) }),
  });
  assert.equal(openRouterRes.models.length, 260);

  // 4. Ollama /api/tags fallback (`{ models: [{ name, model }] }`)
  const ollamaRes = await listGatewayModels({
    protocol: "openai",
    url: "http://127.0.0.1:11434",
    key: "ollama-local-key",
    fetchImpl: async (url) => {
      if (!url.endsWith("/api/tags")) return { ok: false, status: 404, body: { cancel: async () => {} } };
      return { ok: true, status: 200, json: async () => ({ models: [{ name: "qwen2.5:14b", model: "qwen2.5:14b" }] }) };
    },
  });
  assert.deepEqual(ollamaRes.models, [{ id: "qwen2.5:14b" }]);
});

test("verifyGatewayModel handles OpenAI missing /v1, GPT-5 max_completion_tokens retry, Responses-only gateways, and Anthropic Bearer fallback", async () => {
  // 1. OpenAI missing /v1 auto-recovers /v1/responses and returns canonical effectiveUrl
  const oaiRes = await verifyGatewayModel({
    protocol: "openai",
    url: "https://api.openai.com",
    key: "sk-openai-123456",
    model: "gpt-5",
    fetchImpl: async (url) => {
      if (url === "https://api.openai.com/v1/responses") {
        return { ok: true, status: 200, json: async () => ({ object: "response", output: [] }) };
      }
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    },
  });
  assert.equal(oaiRes.wireApi, "openai-responses");
  assert.equal(oaiRes.effectiveUrl, "https://api.openai.com/v1");

  // 2. Third-party proxy serving GPT-5/o3 rejecting `max_tokens` retries with `max_completion_tokens`
  const seenBodies = [];
  const o3Res = await verifyGatewayModel({
    protocol: "openai",
    url: "https://proxy.example.test/v1",
    key: "sk-proxy-123456",
    model: "o3",
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      seenBodies.push(body);
      if ("max_tokens" in body) {
        return { ok: false, status: 400, body: { cancel: async () => {} } };
      }
      assert.ok("max_completion_tokens" in body);
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "OK" } }] }) };
    },
  });
  assert.equal(o3Res.wireApi, "openai-completions");
  assert.equal(seenBodies.length, 2);

  // 3. Anthropic Bearer-only proxy retries with Authorization: Bearer on 401
  const anthProxy = await verifyGatewayModel({
    protocol: "anthropic",
    url: "https://anth-proxy.example.test",
    key: "sk-anth-proxy-1234",
    model: "claude-sonnet-4-5",
    fetchImpl: async (_url, opts) => {
      if (!opts.headers.authorization) return { ok: false, status: 401, body: { cancel: async () => {} } };
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "OK" }] }) };
    },
  });
  assert.equal(anthProxy.wireApi, "anthropic-messages");
});

test("setup.cjs listModels + configureModel persists ALL selected models and syncs full list to server Chief", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-models-e2e-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  let syncedChiefBody = null;
  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/v1/models" && req.method === "GET") {
        return send(200, {
          data: [
            { id: "deepseek-chat", name: "DeepSeek Chat" },
            { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
          ],
        });
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        return send(200, { choices: [{ message: { content: "OK" } }] });
      }
      if (req.url === "/api/v1/server/chief-model" && req.method === "PUT") {
        syncedChiefBody = JSON.parse(raw || "{}");
        return send(200, {
          configured: true,
          protocol: syncedChiefBody.protocol,
          wireApi: syncedChiefBody.wireApi,
          baseUrl: syncedChiefBody.baseUrl,
          primaryModel: syncedChiefBody.primaryModel,
          models: syncedChiefBody.models,
          hasApiKey: true,
          updatedAt: Date.now(),
          chiefOnline: true,
        });
      }
      if (req.url === "/api/v1/digest/settings/gateway-sync") {
        return send(200, { ok: true });
      }
      send(404, { error: { code: "E_NOT_FOUND" } });
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${mockServer.address().port}`;

  // Seed remote mode coordinates in setup-secrets BEFORE configuring model via QuickApiModal (`skipAutoLocal: true`)
  const rt = createSetupRuntime({
    app: {
      getPath: (key) => (key === "userData" ? userDataDir : os.homedir()),
      getVersion: () => "0.1.0-test",
      isPackaged: false,
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(String(s), "utf8"),
      decryptString: (b) => Buffer.from(b).toString("utf8"),
    },
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Fetch models from gateway
  const listed = await rt.listModels({ protocol: "openai", url: `${base}/v1`, key: "sk-deepseek-12345678" });
  assert.deepEqual(listed.models.map((m) => m.id), ["deepseek-chat", "deepseek-reasoner"]);

  // 2. Configure with ALL fetched models (QuickApiModal path: `skipAutoLocal: true`)
  const saved = await rt.configureModel({
    protocol: "openai",
    url: `${base}/v1`,
    key: "sk-deepseek-12345678",
    model: "deepseek-reasoner",
    models: ["deepseek-reasoner", "deepseek-chat"],
    skipAutoLocal: true,
  });
  assert.deepEqual(saved.models, ["deepseek-reasoner", "deepseek-chat"]);

  // 3. Subsequent listModels with key omitted reuses saved key
  const relisted = await rt.listModels({ protocol: "openai", url: `${base}/v1` });
  assert.deepEqual(relisted.models.map((m) => m.id), ["deepseek-chat", "deepseek-reasoner"]);

  // 4. Once connected to remote server, syncModelToServer pushes the FULL selected model list to Chief (never truncated to 1)
  const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, "setup-secrets.bin"), "utf8"));
  persisted.mode = "remote";
  persisted.target = base;
  persisted.clientToken = "aat_remote_valid_token_123456";
  fs.writeFileSync(path.join(userDataDir, "setup-secrets.bin"), Buffer.from(JSON.stringify(persisted), "utf8"));

  const syncRes = await rt.syncModelToServer();
  assert.equal(syncRes.synced, true);
  assert.ok(syncedChiefBody, "Chief model sync should have been called");
  assert.equal(syncedChiefBody.primaryModel, "deepseek-reasoner");
  assert.deepEqual(syncedChiefBody.models, ["deepseek-reasoner", "deepseek-chat"]);
});

test("bootstrap-agent supports OpenAI Responses API wireApi and tool calls", async () => {
  const events = [];
  const seenUrls = [];
  let turn = 0;

  const manager = createBootstrapAgentManager({
    setup: {
      getModelConfigInternal: () => ({
        protocol: "openai",
        wireApi: "openai-responses",
        url: "https://api.openai.com/v1",
        key: "sk-openai-responses-123456",
        model: "gpt-5",
      }),
      status: async () => ({ mode: undefined, sshHosts: [], sshKeys: [], model: { configured: true, model: "gpt-5" } }),
    },
    emitEvent: (evt) => events.push(evt),
    fetchImpl: async (url, opts) => {
      seenUrls.push(url);
      turn += 1;
      const body = JSON.parse(opts.body);
      assert.ok(Array.isArray(body.input), "Responses API must send input array");
      if (turn === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: "response",
            output: [{ type: "function_call", call_id: "call_1", name: "scan_local_env", arguments: "{}" }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: "response",
          output: [{ type: "message", content: [{ type: "output_text", text: "你好，已扫描完成！" }] }],
        }),
      };
    },
  });

  const { sessionId } = await manager.start({ mode: "install-remote", lang: "zh", engine: "api" });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (events.some((e) => e.type === "assistant_message" && e.text.includes("已扫描完成"))) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  manager.close({ sessionId });

  assert.ok(seenUrls.every((u) => u === "https://api.openai.com/v1/responses"));
  assert.ok(events.some((e) => e.type === "tool_done" && e.tool === "scan_local_env" && e.ok === true));
  assert.ok(events.some((e) => e.type === "assistant_message" && e.text.includes("已扫描完成")));
});

test("desktop model-gateway extracts optional input modality hints across gateway formats and omits input on bare rows", async (t) => {
  // Pure unit checks on extractGatewayInputModalities & parseGatewayModelRows
  assert.deepEqual(extractGatewayInputModalities({ id: "m1", input_modalities: ["image"] }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m2", inputModalities: ["text", "image"] }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m3", architecture: { input_modalities: ["text", "image", "audio"] } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m4", architecture: { modality: "text+image->text" } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m5", capabilities: { vision: true } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m6", capabilities: { image: true } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m7", capabilities: { images: true } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m8", capabilities: { image_input: true } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m9", capabilities: { multimodal: true } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m10", capabilities: { input_modalities: ["text", "image"] } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m11", supports_vision: true }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m12", supports_image_input: true }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m13", multimodal: true }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m14", model_info: { supports_vision: true } }), ["text", "image"]);
  assert.deepEqual(extractGatewayInputModalities({ id: "m15", modalities: ["text"] }), ["text"]);
  assert.equal(extractGatewayInputModalities({ id: "bare-proxy", object: "model", owned_by: "one-api" }), undefined);

  const parsedOut = [];
  const ok = parseGatewayModelRows(
    {
      data: [
        { id: "bare-proxy", object: "model", owned_by: "one-api" },
        { id: "openrouter-vl", display_name: "OpenRouter VL", architecture: { modality: "text+image->text" } },
        { id: "litellm-vl", model_info: { supports_vision: true } },
        { id: "text-only", input_modalities: ["text"] },
      ],
    },
    new Set(),
    parsedOut,
  );
  assert.equal(ok, true);
  const byId = Object.fromEntries(parsedOut.map((m) => [m.id, m]));
  assert.equal("input" in byId["bare-proxy"], false);
  assert.deepEqual(byId["openrouter-vl"], { id: "openrouter-vl", name: "OpenRouter VL", input: ["text", "image"] });
  assert.deepEqual(byId["litellm-vl"], { id: "litellm-vl", input: ["text", "image"] });
  assert.deepEqual(byId["text-only"], { id: "text-only", input: ["text"] });

  // End-to-end through listGatewayModels & setup.cjs listModels()
  const mockServer = http.createServer((req, res) => {
    if (req.url === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: [
          { id: "bare-custom", object: "model" },
          { id: "vision-model", supports_image_input: true },
          { id: "text-model", input_modalities: ["text"] },
        ],
      }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({}));
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${mockServer.address().port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-modalities-list-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");
  const rt = createSetupRuntime({
    app: { getPath: (k) => (k === "userData" ? userDataDir : os.homedir()), getVersion: () => "0.1.2-test", isPackaged: false },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(String(s), "utf8"), decryptString: (b) => Buffer.from(b).toString("utf8") },
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });
  t.after(async () => {
    await rt.shutdown();
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const listedDirect = await listGatewayModels({ protocol: "openai", url: `${base}/v1`, key: "sk-custom-key-123456" });
  const listedViaSetup = await rt.listModels({ protocol: "openai", url: `${base}/v1`, key: "sk-custom-key-123456" });
  for (const list of [listedDirect.models, listedViaSetup.models]) {
    const map = Object.fromEntries(list.map((m) => [m.id, m]));
    assert.equal(map["bare-custom"].input, undefined);
    assert.deepEqual(map["vision-model"].input, ["text", "image"]);
    assert.deepEqual(map["text-model"].input, ["text"]);
  }
});

test("GLM/BigModel gateway diagnostics: HTTP 200 auth envelope, 429 quota/plan/rate-limit codes, 5xx upstream, thinking max_tokens retry, and key redaction", async () => {
  // 1. Zhipu /api/anthropic/v1/models returns HTTP 200 with { code: 401, success: false } on invalid key
  await assert.rejects(
    listGatewayModels({
      protocol: "anthropic",
      url: "https://open.bigmodel.cn/api/anthropic",
      key: "bad-zhipu-secret-key-9999",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ code: 401, msg: "令牌已过期或验证不正确", success: false }),
      }),
    }),
    (err) => err?.message === "E_MODEL_AUTH" && err?.detail?.includes("令牌已过期或验证不正确"),
  );

  // 2. Zhipu /api/anthropic/v1/messages returns HTTP 429 code 1113 (insufficient balance) -> E_MODEL_QUOTA with detail
  await assert.rejects(
    verifyGatewayModel({
      protocol: "anthropic",
      url: "https://open.bigmodel.cn/api/anthropic",
      key: "zhipu-valid-key-12345678",
      model: "glm-5.3-flash",
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: { code: "1113", message: "余额不足或无可用资源包,请充值。" } }),
      }),
    }),
    (err) => err?.message === "E_MODEL_QUOTA" && err?.detail === "HTTP 429 (1113): 余额不足或无可用资源包,请充值。",
  );

  // 3. Zhipu /api/anthropic/v1/messages returns HTTP 429 code 1311 (model not in plan) -> E_MODEL_REJECTED with exact detail
  await assert.rejects(
    verifyGatewayModel({
      protocol: "anthropic",
      url: "https://open.bigmodel.cn/api/anthropic",
      key: "zhipu-valid-key-12345678",
      model: "glm-5.3-flash",
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: { code: "1311", message: "当前订阅套餐暂未开放 glm-5.3-flash 权限" } }),
      }),
    }),
    (err) => err?.message === "E_MODEL_REJECTED" && err?.detail?.includes("1311") && err?.detail?.includes("glm-5.3-flash"),
  );

  // 4. Zhipu /api/anthropic/v1/messages returns HTTP 429 code 1302 -> E_MODEL_RATE_LIMIT
  await assert.rejects(
    verifyGatewayModel({
      protocol: "anthropic",
      url: "https://open.bigmodel.cn/api/anthropic",
      key: "zhipu-valid-key-12345678",
      model: "glm-5.4",
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: { code: "1302", message: "并发数过高，请降低并发" } }),
      }),
    }),
    (err) => err?.message === "E_MODEL_RATE_LIMIT" && err?.detail?.includes("1302"),
  );

  // 5. Anthropic thinking model rejecting small max_tokens automatically retries with max_tokens=1024 and succeeds
  const seenMaxTokens = [];
  const anthRetry = await verifyGatewayModel({
    protocol: "anthropic",
    url: "https://open.bigmodel.cn/api/anthropic",
    key: "zhipu-valid-key-12345678",
    model: "glm-5.3-flash",
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      seenMaxTokens.push(body.max_tokens);
      if (body.max_tokens < 1024) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: { type: "invalid_request_error", message: "max_tokens must be larger for thinking" } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "thinking", thinking: "ok" }, { type: "text", text: "OK" }] }) };
    },
  });
  assert.equal(anthRetry.wireApi, "anthropic-messages");
  assert.deepEqual(seenMaxTokens, [64, 1024]);

  // 6. Upstream 502 maps to E_MODEL_UPSTREAM and redacts echoed API key
  const secretKey = "sk-echoed-secret-key-987654";
  await assert.rejects(
    verifyGatewayModel({
      protocol: "anthropic",
      url: "https://open.bigmodel.cn/api/anthropic",
      key: secretKey,
      model: "glm-5.4",
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        text: async () => JSON.stringify({ error: { message: `upstream gateway error for ${secretKey}` } }),
      }),
    }),
    (err) => err?.message === "E_MODEL_UPSTREAM" && !err?.detail?.includes(secretKey) && err?.detail?.includes("[redacted]"),
  );

  // 7. OpenAI-compatible GLM Coding endpoint returning 429 (1113) on /chat/completions is NOT masked by /responses 404
  const codingPaths = [];
  await assert.rejects(
    verifyGatewayModel({
      protocol: "openai",
      url: "https://open.bigmodel.cn/api/coding/paas/v4",
      key: "zhipu-coding-key-12345678",
      model: "glm-5.3-flash",
      fetchImpl: async (url) => {
        codingPaths.push(url);
        if (url.endsWith("/chat/completions")) {
          return {
            ok: false,
            status: 429,
            text: async () => JSON.stringify({ error: { code: "1113", message: "余额不足或无可用资源包" } }),
          };
        }
        return { ok: false, status: 404, text: async () => "not found" };
      },
    }),
    (err) => err?.message === "E_MODEL_QUOTA" && err?.detail?.includes("1113"),
  );
  assert.deepEqual(codingPaths, ["https://open.bigmodel.cn/api/coding/paas/v4/chat/completions"]);
});

test("setup.cjs listModels + configureModel require allowInsecureHttp for non-loopback HTTP gateways and succeed when opted in", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-setup-http-gateway-"));
  const userDataDir = path.join(tmpDir, "userdata");
  fs.mkdirSync(userDataDir, { recursive: true });
  const webIndex = path.join(tmpDir, "index.html");
  fs.writeFileSync(webIndex, "<!doctype html><html></html>");

  const origFetch = globalThis.fetch;
  const seenUrls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    seenUrls.push(`${init?.method || "GET"} ${url}`);
    if (url === "http://198.51.100.42:8080/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "http://198.51.100.42:8080/v1/chat/completions") {
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: { message: "not found" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  const rt = createSetupRuntime({
    app: { getPath: (k) => (k === "userData" ? userDataDir : os.homedir()), getVersion: () => "0.1.5-test", isPackaged: false },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(String(s), "utf8"), decryptString: (b) => Buffer.from(b).toString("utf8") },
    webIndex,
    getManager: () => ({ stop: async () => {}, start: async () => {}, status: () => ({ state: "stopped" }) }),
  });

  t.after(async () => {
    globalThis.fetch = origFetch;
    await rt.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Non-loopback HTTP is rejected by default with E_HTTPS_REQUIRED
  await assert.rejects(
    rt.listModels({ protocol: "openai", url: "http://198.51.100.42:8080", key: "sk-http-test-123456" }),
    (err) => err?.message === "E_HTTPS_REQUIRED",
  );
  await assert.rejects(
    rt.configureModel({
      protocol: "openai",
      url: "http://198.51.100.42:8080",
      key: "sk-http-test-123456",
      model: "gpt-6.1-sol",
      skipAutoLocal: true,
    }),
    (err) => err?.message === "E_HTTPS_REQUIRED",
  );
  assert.equal(seenUrls.length, 0, "must reject before making any network request when allowInsecureHttp is false");

  // 2. Embedded credentials remain rejected even with allowInsecureHttp: true
  await assert.rejects(
    rt.listModels({ protocol: "openai", url: "http://user:pass@198.51.100.42:8080/v1", key: "sk-http-test-123456", allowInsecureHttp: true }),
    (err) => err?.message === "E_VALIDATION",
  );

  // 3. Explicit allowInsecureHttp: true allows listing and configuring (including /v1 effectiveUrl recovery)
  const listed = await rt.listModels({
    protocol: "openai",
    url: "http://198.51.100.42:8080",
    key: "sk-http-test-123456",
    allowInsecureHttp: true,
  });
  assert.deepEqual(listed.models.map((m) => m.id), ["gpt-6.1-sol"]);

  const configured = await rt.configureModel({
    protocol: "openai",
    url: "http://198.51.100.42:8080",
    key: "sk-http-test-123456",
    model: "gpt-6.1-sol",
    models: ["gpt-6.1-sol"],
    skipAutoLocal: true,
    allowInsecureHttp: true,
  });
  assert.equal(configured.url, "http://198.51.100.42:8080/v1");
  assert.equal(configured.wireApi, "openai-completions");
  assert.deepEqual(configured.models, ["gpt-6.1-sol"]);

  const status = await rt.status();
  assert.equal(status.model?.configured, true);
  assert.equal(status.model?.url, "http://198.51.100.42:8080/v1");
  assert.equal(status.model?.model, "gpt-6.1-sol");
});
