import assert from "node:assert/strict";
import test from "node:test";

import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";

import { buildPiModel, buildPiProvider, classifyCapabilityFailure, classifyPiFailure, createAiRuntime, normalizeBaseUrl, toPiContext } from "../src/main/ai-runtime.js";

const CONFIG = { id: "test-ai", model: "test-model", base: "http://localhost:11434/v1", thinking: true, key: "" };

function fauxRuntime(options = {}) {
  const faux = fauxProvider({ provider: "test-ai", models: [{ id: "test-model", reasoning: true }], ...options });
  const runtime = createAiRuntime({
    modelsFor: () => {
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  return { faux, runtime };
}

function collect() {
  const deltas = [];
  return { deltas, emit: (delta) => deltas.push(delta) };
}

test("stream maps text and thinking deltas into the reader delta contract", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxThinking("想一下"), fauxText("你好，世界")])]);
  const { deltas, emit } = collect();
  const result = await runtime.stream({ requestId: "r1", config: CONFIG, messages: [{ role: "user", content: "hi" }] }, emit);
  assert.deepEqual(result, { ok: true, answer: "你好，世界", toolCalls: [], stopReason: "stop" });
  assert.equal(deltas.every((delta) => delta.requestId === "r1" && delta.type === "delta"), true);
  assert.equal(deltas.map((delta) => delta.content || "").join(""), "你好，世界");
  assert.equal(deltas.map((delta) => delta.reasoning || "").join(""), "想一下");
  const last = deltas.at(-1);
  assert.equal(last.answer, "你好，世界");
  assert.equal(last.reasoningText, "想一下");
});

test("stream reports an empty answer without inventing content", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage([])]);
  const result = await runtime.stream({ requestId: "r2", config: CONFIG, messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(result, { ok: false, reason: "empty", received: false });
});

test("abort cancels an in-flight stream and keeps the partial flag", async () => {
  const { faux, runtime } = fauxRuntime({ tokensPerSecond: 2 });
  faux.setResponses([fauxAssistantMessage(fauxText("one two three four five six seven eight nine ten"))]);
  let firstDelta;
  const seen = new Promise((resolve) => { firstDelta = resolve; });
  const pending = runtime.stream({ requestId: "r3", config: CONFIG, messages: [{ role: "user", content: "hi" }] }, () => firstDelta());
  await seen;
  assert.equal(runtime.abort("r3"), true);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "cancelled");
  assert.equal(result.received, true);
  assert.equal(runtime.abort("r3"), false, "the controller is released after the stream settles");
});

test("connection test returns the answer and latency", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage("连接成功")]);
  const result = await runtime.test(CONFIG);
  assert.equal(result.ok, true);
  assert.equal(result.answer, "连接成功");
  assert.equal(typeof result.latency, "number");
});

test("failure classification maps provider errors onto reader reasons", () => {
  assert.equal(classifyPiFailure({ errorMessage: "401 Unauthorized" }), "auth");
  assert.equal(classifyPiFailure({ errorMessage: "403 Forbidden" }), "forbidden");
  assert.equal(classifyPiFailure({ errorMessage: "429 Too Many Requests" }), "limit");
  assert.equal(classifyPiFailure({ errorMessage: "request timed out" }), "timeout");
  assert.equal(classifyPiFailure({ errorMessage: "ECONNREFUSED" }, { base: "http://127.0.0.1:11434/v1" }), "local");
  assert.equal(classifyPiFailure({ errorMessage: "ECONNREFUSED" }, { base: "https://api.deepseek.com" }), "http");
  assert.equal(classifyPiFailure(new Error("boom")), "http");
});

test("history assistant turns keep the full message shape pi expects", () => {
  const context = toPiContext([
    { role: "system", content: "sys" },
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ], { id: "ollama", model: "hy-mt2" });
  assert.equal(context.systemPrompt, "sys");
  assert.equal(context.messages.length, 3);
  const assistant = context.messages[1];
  assert.equal(assistant.role, "assistant");
  assert.deepEqual(assistant.content, [{ type: "text", text: "a1" }]);
  assert.equal(assistant.provider, "ollama");
  assert.equal(assistant.model, "hy-mt2");
  assert.equal(assistant.stopReason, "stop");
  assert.equal(typeof assistant.usage.totalTokens, "number");
  assert.equal(typeof assistant.timestamp, "number");
  const empty = toPiContext([{ role: "user", content: "hi" }], {});
  assert.equal("systemPrompt" in empty, false);
});

test("image input is declared only when the request may carry images", () => {
  assert.deepEqual(buildPiModel(CONFIG).input, ["text"]);
  assert.deepEqual(buildPiModel({ ...CONFIG, vision: true }).input, ["text", "image"]);
  assert.deepEqual(buildPiModel(CONFIG, { imageInput: true }).input, ["text", "image"], "a probe must exercise the endpoint");
});

test("user turns keep image parts and text blocks while staying strings when plain", () => {
  const context = toPiContext([
    { role: "user", content: "plain" },
    {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "image", data: "" },
      ],
    },
  ], CONFIG);
  assert.equal(context.messages[0].content, "plain");
  assert.deepEqual(context.messages[1].content, [
    { type: "text", text: "看图" },
    { type: "image", data: "AAAA", mimeType: "image/png" },
  ], "an image without data is dropped instead of breaking the request");
});

test("capability failures become distinct reasons instead of generic transport errors", () => {
  assert.equal(classifyCapabilityFailure("image", { errorMessage: "unsupported content type image_url" }), "novision");
  assert.equal(classifyCapabilityFailure("image", { errorMessage: "this model does not support vision" }), "novision");
  assert.equal(classifyCapabilityFailure("tools", { errorMessage: "tools are not supported" }), "notools");
  assert.equal(classifyCapabilityFailure("tools", { errorMessage: "function calling not available" }), "notools");
  assert.equal(classifyCapabilityFailure("tools", { errorMessage: "invalid function name in tools" }), "notools");
  assert.equal(classifyCapabilityFailure("image", { errorMessage: "401 Unauthorized" }), "auth");
  assert.equal(classifyCapabilityFailure("tools", { errorMessage: "request timed out" }), "timeout");
});

test("the image probe sends the image part and reports the answer", async () => {
  const { faux, runtime } = fauxRuntime();
  let received = null;
  faux.setResponses([(context) => {
    received = context.messages.at(-1);
    return fauxAssistantMessage("7");
  }]);
  const result = await runtime.probe({
    config: CONFIG,
    kind: "image",
    image: { data: "aGVsbG8=", mimeType: "image/png" },
  });
  assert.equal(result.ok, true);
  assert.equal(result.kind, "image");
  assert.equal(result.answer, "7");
  assert.deepEqual(received.content[1], { type: "image", data: "aGVsbG8=", mimeType: "image/png" });
});

test("the image probe keeps provider rejections as a reason", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "image input is not supported by this model" })]);
  const result = await runtime.probe({ config: CONFIG, kind: "image", image: { data: "AA==", mimeType: "image/png" } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "novision");
});

test("the tools probe forces a call, passes a tool and reports it", async () => {
  const { faux, runtime } = fauxRuntime();
  let toolNames = [];
  const choices = [];
  faux.setResponses([(context, options) => {
    toolNames = (context.tools || []).map((tool) => tool.name);
    choices.push(options?.toolChoice);
    return fauxAssistantMessage([fauxToolCall("probe_number", { n: 7 })], { stopReason: "toolUse" });
  }]);
  const result = await runtime.probe({ config: CONFIG, kind: "tools", expected: "7" });
  assert.deepEqual(toolNames, ["probe_number"]);
  assert.deepEqual(choices, ["required"], "the first attempt forces the call");
  assert.equal(result.ok, true);
  assert.equal(result.toolCalled, true);
  assert.equal(result.toolArguments.n, 7);
});

test("an endpoint that rejects the forced choice gets one plain retry", async () => {
  const { faux, runtime } = fauxRuntime();
  const choices = [];
  faux.setResponses([
    (_context, options) => {
      choices.push(options?.toolChoice);
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "tool_choice is not supported" });
    },
    (_context, options) => {
      choices.push(options?.toolChoice);
      return fauxAssistantMessage([fauxToolCall("probe_number", { n: 7 })], { stopReason: "toolUse" });
    },
  ]);
  const result = await runtime.probe({ config: CONFIG, kind: "tools", expected: "7" });
  assert.deepEqual(choices, ["required", undefined], "the retry drops the forced choice");
  assert.equal(result.ok, true);
  assert.equal(result.toolCalled, true);
});

test("probes pass their image-input requirement to the model builder", async () => {
  const seen = [];
  const faux = fauxProvider({ provider: "test-ai", models: [{ id: "test-model", reasoning: true }] });
  faux.setResponses([fauxAssistantMessage("7"), fauxAssistantMessage("7")]);
  const runtime = createAiRuntime({
    modelsFor: (config, options) => {
      seen.push(options?.imageInput === true);
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  await runtime.probe({ config: CONFIG, kind: "image", image: { data: "AA==", mimeType: "image/png" } });
  await runtime.probe({ config: CONFIG, kind: "tools", expected: "7" });
  assert.deepEqual(seen, [true, false], "only the image probe needs image input declared");
});

test("the tools probe reports a refusal as notools", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "tools parameter is not supported" })]);
  const result = await runtime.probe({ config: CONFIG, kind: "tools", expected: "7" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "notools");
});

test("tool definitions, assistant calls and tool results survive the context mapping", () => {
  const context = toPiContext([
    { role: "user", content: "第三页讲了什么？" },
    { role: "assistant", content: "我查一下。", toolCalls: [{ id: "call_1", name: "read_page", arguments: { page: 3 } }], stopReason: "toolUse" },
    { role: "tool", toolCallId: "call_1", toolName: "read_page", content: "第 3 页正文", isError: false },
  ], CONFIG, { tools: [{ name: "read_page", description: "Read a page", parameters: { type: "object", properties: { page: { type: "number" } } } }] });
  assert.deepEqual(context.tools.map((tool) => tool.name), ["read_page"]);
  const assistant = context.messages[1];
  assert.deepEqual(assistant.content, [
    { type: "text", text: "我查一下。" },
    { type: "toolCall", id: "call_1", name: "read_page", arguments: { page: 3 } },
  ]);
  assert.equal(assistant.stopReason, "toolUse");
  assert.deepEqual(context.messages[2], {
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "read_page",
    content: [{ type: "text", text: "第 3 页正文" }],
    isError: false,
    timestamp: context.messages[2].timestamp,
  });
  const plain = toPiContext([{ role: "user", content: "hi" }], CONFIG);
  assert.equal("tools" in plain, false, "no tools are advertised unless requested");
});

test("tool results keep image blocks so a vision model can read a page", () => {
  const context = toPiContext([
    { role: "user", content: "看看第 26 页" },
    { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read_pages", arguments: { start: 26 } }], stopReason: "toolUse" },
    {
      role: "tool",
      toolCallId: "call_1",
      toolName: "read_pages",
      content: [
        { type: "text", text: "【第 26 页】文字层较差" },
        { type: "image", data: "AAAA", mimeType: "image/jpeg" },
      ],
      isError: false,
    },
  ], CONFIG);
  assert.deepEqual(context.messages[2].content, [
    { type: "text", text: "【第 26 页】文字层较差" },
    { type: "image", data: "AAAA", mimeType: "image/jpeg" },
  ]);
});

test("stream forwards tool calls and treats a call-only turn as complete", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("read_page", { page: 3 })], { stopReason: "toolUse" })]);
  const { deltas, emit } = collect();
  const result = await runtime.stream({ requestId: "r4", config: CONFIG, messages: [{ role: "user", content: "p3?" }], options: { tools: [{ name: "read_page", description: "Read a page", parameters: { type: "object" } }] } }, emit);
  assert.equal(result.ok, true);
  assert.equal(result.answer, "");
  assert.equal(result.stopReason, "toolUse");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, "read_page");
  assert.deepEqual(result.toolCalls[0].arguments, { page: 3 });
  assert.equal(deltas.some((delta) => delta.toolCall?.id), true, "the renderer sees the same call");
});

test("provider construction keeps the request shape stable", () => {
  assert.equal(normalizeBaseUrl("https://api.deepseek.com///"), "https://api.deepseek.com");
  const model = buildPiModel({ id: "deepseek", model: "deepseek-chat", base: "https://api.deepseek.com", thinking: true, supportsThinking: true, compat: { thinkingFormat: "deepseek" } });
  assert.equal(model.api, "openai-completions");
  assert.equal(model.provider, "deepseek");
  assert.equal(model.reasoning, true);
  assert.equal(model.compat.thinkingFormat, "deepseek");
  assert.equal(model.maxTokens, 2400);
  // The capability flag stays on when the user disables thinking, so the
  // request can carry an explicit "thinking disabled" field.
  assert.equal(buildPiModel({ id: "deepseek", model: "deepseek-chat", base: "https://api.deepseek.com", thinking: false, supportsThinking: true }).reasoning, true);
  // Local models that do not declare thinking support must not advertise it.
  assert.equal(buildPiModel({ id: "ollama", model: "hy-mt2", base: "http://localhost:11434/v1", thinking: true }).reasoning, false);
  // OpenCode Go routes by a session header; a missing one is a hard 400.
  const opencode = buildPiModel({ id: "opencode-go", model: "deepseek-v4.1-flash", base: "https://opencode.ai/inference/go/openai/v1" }, { sessionKey: "chat-1" });
  assert.equal(opencode.headers["x-opencode-session"], "chat-1");
  assert.equal(buildPiModel({ id: "opencode-go", model: "m", base: "b" }).headers["x-opencode-session"], "uvreader");
  const opencodeThinking = buildPiModel({
    id: "opencode-go",
    model: "deepseek-v4.1-flash",
    base: "https://opencode.ai/inference/go/openai/v1",
    supportsThinking: true,
    thinkingLevelMap: { off: "none", medium: "high" },
  });
  assert.equal(opencodeThinking.reasoning, true);
  assert.deepEqual(opencodeThinking.thinkingLevelMap, { off: "none", medium: "high" });
  assert.equal(buildPiModel({ id: "openai", model: "m", base: "b" }).headers, undefined);
  // Reasoning models can use the whole budget on hidden reasoning, so a
  // connection check keeps room for a short visible answer.
  assert.equal(buildPiModel({ id: "x", model: "m", base: "b" }, { connectionTest: true }).maxTokens, 512);
});

test("buildPiProvider builds keyed and keyless providers with normalized endpoints", async () => {
  const provider = buildPiProvider({
    id: "local",
    name: "Local AI",
    model: "m",
    base: "http://localhost:11434/v1///",
    key: "secret",
  });
  assert.equal(provider.id, "local");
  assert.equal(provider.name, "Local AI");
  assert.equal(provider.baseUrl, "http://localhost:11434/v1");
  assert.equal(typeof provider.getModels, "function");
  assert.deepEqual(await provider.auth.apiKey.resolve(), { auth: { apiKey: "secret" } });

  const unnamed = buildPiProvider({ id: "local", model: "m", base: "http://localhost:11434/v1" });
  assert.equal(unnamed.name, "local");
  assert.deepEqual(await unnamed.auth.apiKey.resolve(), { auth: { apiKey: "not-required" } });

  const noId = buildPiProvider({ model: "m", base: "http://localhost:1/v1" });
  assert.equal(noId.id, "");
  assert.equal(noId.name, "AI");
  assert.equal(normalizeBaseUrl(undefined), "");
});

test("buildPiModel applies defaults, compat merges and local endpoint detection", () => {
  assert.deepEqual(buildPiModel({}), {
    id: "",
    name: "",
    api: "openai-completions",
    provider: "",
    baseUrl: "",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 2400,
  });
  for (const base of [
    "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1",
    "http://0.0.0.0:1234/v1",
    "http://[::1]:1234/v1",
    "https://localhost/v1",
  ]) {
    assert.deepEqual(buildPiModel({ id: "x", model: "m", base }).compat, { supportsFinishReason: false }, base);
  }
  const remote = buildPiModel({
    id: "x",
    model: "m",
    base: "https://api.example.com/v1",
    compat: { custom: true },
    maxTokens: 999,
    contextWindow: 4096,
  });
  assert.deepEqual(remote.compat, { custom: true });
  assert.equal(remote.maxTokens, 999);
  assert.equal(remote.contextWindow, 4096);
  const localMerged = buildPiModel({
    id: "x",
    model: "m",
    base: "http://localhost:1/v1",
    compat: { supportsFinishReason: true, other: 1 },
  });
  assert.deepEqual(localMerged.compat, { supportsFinishReason: true, other: 1 }, "explicit compat overrides the local default");
  assert.equal("compat" in buildPiModel({ id: "x", model: "m", base: "https://api.example.com" }), false);
});

test("classifyCapabilityFailure falls back to generic failure classification", () => {
  assert.equal(classifyCapabilityFailure("image", { errorMessage: "tools are not supported" }), "notools");
  assert.equal(classifyCapabilityFailure("image", { errorMessage: "429 Too Many Requests" }), "limit");
  assert.equal(classifyCapabilityFailure("tools", "boom"), "http");
  assert.equal(classifyPiFailure({ errorMessage: "request aborted" }), "cancelled");
  assert.equal(classifyPiFailure({ errorMessage: "invalid api key" }), "auth");
  assert.equal(classifyPiFailure({ errorMessage: "NETWORK error" }, { base: "http://0.0.0.0:11434/v1" }), "local");
  assert.equal(classifyPiFailure(null), "http");
});

test("default model construction validates probe payloads without a network call", async () => {
  const runtime = createAiRuntime();
  for (const image of [undefined, {}, { data: "AA==" }, { mimeType: "image/png" }]) {
    const result = await runtime.probe({ config: CONFIG, kind: "image", image });
    assert.deepEqual(result, { ok: false, kind: "image", reason: "payload", message: "missing probe image" });
  }
});

test("notconfigured models are reported by stream, test and probe", async () => {
  const runtime = createAiRuntime({ modelsFor: () => ({ getModel: () => null }) });
  assert.deepEqual(await runtime.stream({ requestId: "none", config: CONFIG, messages: [] }), {
    ok: false,
    reason: "notconfigured",
    message: "AI model is not configured",
  });
  assert.deepEqual(await runtime.test(CONFIG), {
    ok: false,
    reason: "notconfigured",
    message: "AI model is not configured",
  });
  assert.deepEqual(
    await runtime.probe({ config: CONFIG, kind: "image", image: { data: "AA==", mimeType: "image/png" } }),
    { ok: false, kind: "image", reason: "notconfigured", message: "AI model is not configured" },
  );
});

test("a reasoning-only stream is reported as emptyanswer instead of empty", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxThinking("只有思考过程")])]);
  const { deltas, emit } = collect();
  const result = await runtime.stream(
    { requestId: "r-reason", config: CONFIG, messages: [{ role: "user", content: "hi" }] },
    emit,
  );
  assert.deepEqual(result, { ok: false, reason: "emptyanswer", received: true });
  assert.equal(deltas.some((delta) => delta.reasoning === "只有思考过程"), true);
});

test("stream maps provider error events to reader reasons", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 Too Many Requests" })]);
  const { deltas, emit } = collect();
  const result = await runtime.stream(
    { requestId: "r-err", config: CONFIG, messages: [{ role: "user", content: "hi" }] },
    emit,
  );
  assert.deepEqual(result, {
    ok: false,
    reason: "limit",
    message: "429 Too Many Requests",
    received: false,
    toolCalls: [],
  });
  assert.equal(deltas.length, 0);
});

test("stream classifies thrown transport failures and cancellation", async () => {
  const failing = createAiRuntime({
    modelsFor: () => ({
      getModel: () => ({ id: "test-model" }),
      streamSimple: () => {
        throw new Error("429 Too Many Requests");
      },
    }),
  });
  const failed = await failing.stream({
    requestId: "thrown",
    config: CONFIG,
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "limit");
  assert.match(failed.message, /429/);
  assert.equal(failed.received, false);
  assert.deepEqual(failed.toolCalls, []);

  const aborting = createAiRuntime({
    modelsFor: () => ({
      getModel: () => ({ id: "test-model" }),
      streamSimple: () => {
        aborting.abort("cancelled-stream");
        throw new Error("boom");
      },
    }),
  });
  const cancelled = await aborting.stream({
    requestId: "cancelled-stream",
    config: CONFIG,
    messages: [],
  });
  assert.deepEqual(cancelled, { ok: false, reason: "cancelled", received: false, toolCalls: [] });
});

test("stream supports thinking-capable and connection-test request configurations", async () => {
  const { faux, runtime } = fauxRuntime();
  faux.setResponses([fauxAssistantMessage("连接成功"), fauxAssistantMessage("思考回答"), fauxAssistantMessage("普通回答")]);
  const connection = await runtime.stream({
    requestId: "r-conn",
    config: { ...CONFIG, supportsThinking: true, maxTokens: 999 },
    messages: [{ role: "user", content: "ping" }],
    options: { connectionTest: true, timeoutMs: 1000, sessionKey: "sess-1" },
  });
  assert.equal(connection.ok, true);
  assert.equal(connection.answer, "连接成功");
  const thinking = await runtime.stream({
    requestId: "r-think",
    config: { ...CONFIG, supportsThinking: true, thinking: true },
    messages: [{ role: "user", content: "hi" }],
    options: { maxTokens: 123, sessionKey: "sess-2" },
  });
  assert.equal(thinking.ok, true);
  assert.equal(thinking.answer, "思考回答");
  const plain = await runtime.stream({
    requestId: "r-nothink",
    config: { ...CONFIG, supportsThinking: false, thinking: true },
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(plain.ok, true);
});

test("connection test reports provider errors and thrown exceptions", async () => {
  const responses = [
    async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 Unauthorized" }),
    async () => fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "request aborted" }),
    async () => {
      throw new Error("429 Too Many Requests");
    },
  ];
  const runtime = createAiRuntime({
    modelsFor: () => ({
      getModel: () => ({ id: "test-model" }),
      completeSimple: () => responses.shift()(),
    }),
  });
  assert.deepEqual(await runtime.test(CONFIG), { ok: false, reason: "auth", message: "401 Unauthorized" });
  assert.deepEqual(await runtime.test(CONFIG), { ok: false, reason: "cancelled", message: "request aborted" });
  const thrown = await runtime.test(CONFIG);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.reason, "limit");
  assert.match(thrown.message, /429/);
});

test("probes classify thrown errors and retry tool probes after transport failures", async () => {
  const throwing = (message, counter = null) => createAiRuntime({
    modelsFor: () => ({
      getModel: () => ({ id: "test-model" }),
      completeSimple: async () => {
        if (counter) counter.calls += 1;
        throw new Error(message);
      },
    }),
  });
  const image = await throwing("vision input is not supported").probe({
    config: CONFIG,
    kind: "image",
    image: { data: "AA==", mimeType: "image/png" },
  });
  assert.equal(image.ok, false);
  assert.equal(image.kind, "image");
  assert.equal(image.reason, "novision");
  assert.match(image.message, /vision/);

  const counter = { calls: 0 };
  const tools = await throwing("503 Service Unavailable", counter).probe({
    config: CONFIG,
    kind: "tools",
    expected: "7",
  });
  assert.equal(tools.ok, false);
  assert.equal(tools.kind, "tools");
  assert.equal(tools.reason, "http");
  assert.match(tools.message, /503/);
  assert.equal(counter.calls, 2, "a non-tool failure retries once without the forced choice");

  const refused = await throwing("tools parameter is not supported").probe({
    config: CONFIG,
    kind: "tools",
    expected: "7",
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "notools");
});

test("toPiContext joins system prompts, handles string tool results and filters invalid tools", () => {
  const context = toPiContext([
    { role: "system", content: "一" },
    { role: "system", content: "  " },
    { role: "system", content: "二" },
    { role: "tool", toolCallId: "c1", toolName: "read", content: "字符串结果", isError: true, timestamp: 42 },
    { role: "user", content: [] },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c2", name: "noop", arguments: "bad" }, { id: "", name: "dropped" }],
      stopReason: "toolUse",
      timestamp: 43,
    },
    { role: "assistant", content: "普通回答" },
    { role: "unknown", content: "当作普通用户" },
    {
      role: "user",
      content: [null, { type: "image", data: "AA==" }, { text: "无类型文本" }, { type: "other" }],
    },
  ], CONFIG, {
    tools: [
      { name: "ok", description: "好的工具", parameters: {} },
      { name: "", description: "缺少名称" },
      { name: "no-desc" },
      null,
    ],
  });
  assert.equal(context.systemPrompt, "一\n\n二");
  assert.equal(context.tools.length, 1);
  assert.equal(context.tools[0].name, "ok");

  const toolResult = context.messages[0];
  assert.equal(toolResult.role, "toolResult");
  assert.deepEqual(toolResult.content, [{ type: "text", text: "字符串结果" }]);
  assert.equal(toolResult.isError, true);
  assert.equal(toolResult.timestamp, 42);
  assert.equal(context.messages[1].content, "");

  const assistant = context.messages[2];
  assert.deepEqual(assistant.content, [{ type: "toolCall", id: "c2", name: "noop", arguments: {} }]);
  assert.equal(assistant.stopReason, "toolUse");
  assert.equal(assistant.timestamp, 43);
  const plain = context.messages[3];
  assert.equal(plain.role, "assistant");
  assert.equal(plain.stopReason, "stop");
  assert.equal(plain.content[0].text, "普通回答");
  const unknown = context.messages[4];
  assert.equal(unknown.role, "user");
  assert.equal(unknown.content, "当作普通用户");
  assert.deepEqual(context.messages[5].content, [{ type: "text", text: "无类型文本" }]);

  const noTools = toPiContext([{ role: "user", content: "hi" }], CONFIG, { tools: [{ name: "invalid" }] });
  assert.equal("tools" in noTools, false);
});
