import test from "node:test";
import assert from "node:assert/strict";
import {
  ADVISOR_TOOL,
  SELECTION_ENTRY,
  buildTranscript,
  createAdvisorCore,
  normalizeConfig,
  parseModelRef,
  selectionFromEntries,
  windowMessages,
} from "../src/core.ts";

const memoryStore = (value = {}) => {
  let current = normalizeConfig(value);
  return {
    read: () => current,
    setDefaultAdvisor(ref) {
      current = { ...current, defaultAdvisor: ref };
      return current;
    },
  };
};

function createRuntime(input = {}) {
  const handlers = new Map();
  let tool;
  const appended = [];
  const pi = {
    on(name, handler) {
      handlers.set(name, handler);
      return () => {};
    },
    registerTool(definition) {
      tool = definition;
    },
    appendEntry(type, data) {
      appended.push({ type, data });
    },
    appendUsage(record) {
      appended.push({ type: "usage", data: record });
    },
    registerCommand() {},
  };
  const model = {
    provider: "example",
    id: "family/model-a",
    name: "Model A",
    api: "anthropic-messages",
  };
  const calls = [];
  const uiEvents = [];
  const ctx = {
    model,
    ui: {
      setStatus(key, text) { uiEvents.push({ type: "status", key, text }); },
      setWorkingMessage(message) { uiEvents.push({ type: "working", message }); },
      notify(message, level) { uiEvents.push({ type: "notify", message, level }); },
    },
    signal: undefined,
    sessionManager: {
      getSessionId: () => input.sessionId,
      getBranch: () => input.branch ?? [{
        type: "custom",
        customType: SELECTION_ENTRY,
        data: { model: "example/family/model-a" },
      }],
      buildSessionProjection: () => ({
        messages: [
          { role: "user", content: [{ type: "text", text: "Fix the bug" }], timestamp: 1 },
          { role: "assistant", content: [{ type: "text", text: "I changed file.ts" }], timestamp: 2 },
        ],
      }),
    },
    modelRegistry: undefined,
  };
  const modelRegistry = {
    find: (provider, id) => provider === model.provider && id === model.id ? model : undefined,
    hasConfiguredAuth: () => true,
    getAvailable: () => [model],
    getProviderDisplayName: () => "Example",
    complete: async (_model, context, options) => {
      calls.push({ context, options });
      return {
        content: [{ type: "text", text: "Verdict: sound" }],
        usage: { input: 12, output: 4, totalTokens: 16 },
        stopReason: "stop",
      };
    },
  };
  modelRegistry.streamSimple = (target, context, options) => ({
    result: () => modelRegistry.complete(target, context, options),
  });
  ctx.modelRegistry = modelRegistry;
  const core = createAdvisorCore(pi, memoryStore(input.config ?? {}));
  return { pi, core, ctx, tool, handlers, appended, calls, uiEvents };
}

test("model references keep slashes in model ids", () => {
  assert.deepEqual(parseModelRef("example/family/model-a"), {
    provider: "example",
    modelId: "family/model-a",
  });
  assert.equal(parseModelRef("broken"), null);
});

test("session selection overrides the global default and supports off", () => {
  const entries = [
    { type: "custom", customType: SELECTION_ENTRY, data: { model: "p/a" } },
    { type: "custom", customType: SELECTION_ENTRY, data: { model: null } },
  ];
  assert.deepEqual(selectionFromEntries(entries), { found: true, model: null });
  assert.deepEqual(selectionFromEntries([]), { found: false, model: null });
});

test("config values are normalized", () => {
  assert.deepEqual(normalizeConfig({
    defaultAdvisor: "example/family/model-a",
    contextWindow: 200000,
    timeoutMs: 1,
  }), {
    defaultAdvisor: "example/family/model-a",
    contextWindow: 200000,
    timeoutMs: 30000,
    autoReview: true,
    reviewEverySteps: 10,
    reasoning: "low",
    contextMessages: 24,
    maxMessageTokens: 2000,
    enforceToolChoice: true,
    maxForcedTurns: 20,
  });
  const tuned = normalizeConfig({
    reasoning: "off",
    contextMessages: 2,
    maxMessageTokens: 50,
    enforceToolChoice: false,
    maxForcedTurns: 9999,
  });
  assert.equal(tuned.reasoning, "off");
  assert.equal(tuned.contextMessages, 4);
  assert.equal(tuned.maxMessageTokens, 200);
  assert.equal(tuned.enforceToolChoice, false);
  assert.equal(tuned.maxForcedTurns, 200);
  assert.equal(normalizeConfig({ reasoning: "bogus" }).reasoning, "low");
});

test("advisor context is windowed and per-message clipped", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "original task" }], timestamp: 1 },
    ...Array.from({ length: 10 }, (_, index) => ({
      role: "assistant",
      content: [{ type: "text", text: `step ${index} ${"x".repeat(400)}` }],
      timestamp: index + 2,
    })),
  ];
  const windowed = windowMessages(messages, 4);
  assert.equal(windowed.length, 5);
  assert.equal(windowed[0], messages[0]);
  assert.equal(windowed.at(-1), messages.at(-1));

  const transcript = buildTranscript(messages, 100000, { maxSegmentTokens: 30 });
  assert.equal(transcript.truncated, true);
  assert.match(transcript.text, /shortened or dropped/);
  assert.ok(transcript.text.length < messages.length * 400);
  assert.match(transcript.text, /original task/);

  const dropped = buildTranscript(messages.slice(-4), 100000, { droppedCount: 7 });
  assert.equal(dropped.truncated, true);
  assert.match(dropped.text, /shortened or dropped/);

  const untouched = buildTranscript(messages.slice(0, 1), 100000);
  assert.equal(untouched.truncated, false);
});

test("advisor reasoning level is forwarded and can be disabled", async () => {
  const runtime = createRuntime({ config: { reasoning: "off" } });
  await runtime.tool.execute("call-1", {}, undefined, undefined, runtime.ctx);
  assert.equal(runtime.calls[0].options.reasoning, undefined);

  const low = createRuntime({ config: { reasoning: "minimal" } });
  await low.tool.execute("call-1", {}, undefined, undefined, low.ctx);
  assert.equal(low.calls[0].options.reasoning, "minimal");
});

test("tool choice is forced until an advisor review succeeds", async () => {
  const runtime = createRuntime();
  const payload = { model: "m", tools: [{ name: "codemode" }], messages: [] };
  assert.equal(runtime.handlers.get("before_provider_request")({ payload }, runtime.ctx), undefined);

  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const forced = runtime.handlers.get("before_provider_request")({ payload }, runtime.ctx);
  assert.deepEqual(forced.tool_choice, { type: "any" });
  assert.equal(forced.tools, payload.tools);

  const withAdvisorTool = { ...payload, tools: [{ name: "codemode" }, { name: ADVISOR_TOOL }] };
  const forcedTool = runtime.handlers.get("before_provider_request")({ payload: withAdvisorTool }, runtime.ctx);
  assert.deepEqual(forcedTool.tool_choice, { type: "tool", name: ADVISOR_TOOL });

  await runtime.tool.execute("call-1", { draft: "final" }, undefined, undefined, runtime.ctx);
  assert.equal(runtime.handlers.get("before_provider_request")({ payload }, runtime.ctx), undefined);

  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  assert.ok(runtime.handlers.get("before_provider_request")({ payload }, runtime.ctx));
});

test("advisor calls in one session do not disable forcing in another session", async () => {
  const first = createRuntime({ sessionId: "session-a" });
  const second = createRuntime({ sessionId: "session-b" });
  first.handlers.get("tool_call")({ toolName: "read" }, first.ctx);
  second.handlers.get("tool_call")({ toolName: "read" }, second.ctx);
  const payload = { tools: [{ name: "codemode" }], messages: [] };

  let seenDuringFirstAdvisorCall;
  first.ctx.modelRegistry.complete = async () => {
    seenDuringFirstAdvisorCall = first.handlers.get("before_provider_request")({ payload }, first.ctx);
    return { content: [{ type: "text", text: "Verdict: sound" }], stopReason: "stop" };
  };
  const pending = first.tool.execute("call-1", {}, undefined, undefined, first.ctx);
  const forcedInSecond = second.handlers.get("before_provider_request")({ payload }, second.ctx);
  assert.deepEqual(forcedInSecond.tool_choice, { type: "any" });
  await pending;
  assert.equal(seenDuringFirstAdvisorCall, undefined);
});

test("tool choice forcing respects caps, settings and advisor calls", async () => {
  const capped = createRuntime({ config: { maxForcedTurns: 1 } });
  capped.handlers.get("tool_call")({ toolName: "read" }, capped.ctx);
  const payload = { tools: [{ name: "codemode" }], messages: [] };
  assert.ok(capped.handlers.get("before_provider_request")({ payload }, capped.ctx));
  assert.equal(capped.handlers.get("before_provider_request")({ payload }, capped.ctx), undefined);

  const disabled = createRuntime({ config: { enforceToolChoice: false } });
  disabled.handlers.get("tool_call")({ toolName: "read" }, disabled.ctx);
  assert.equal(disabled.handlers.get("before_provider_request")({ payload }, disabled.ctx), undefined);

  const noTools = createRuntime();
  noTools.handlers.get("tool_call")({ toolName: "read" }, noTools.ctx);
  assert.equal(noTools.handlers.get("before_provider_request")({ payload: { messages: [] } }, noTools.ctx), undefined);

  const advisorCall = createRuntime();
  advisorCall.handlers.get("tool_call")({ toolName: "read" }, advisorCall.ctx);
  let seenDuringAdvisorCall;
  advisorCall.ctx.modelRegistry.complete = async () => {
    seenDuringAdvisorCall = advisorCall.handlers.get("before_provider_request")({ payload }, advisorCall.ctx);
    return { content: [{ type: "text", text: "Verdict: sound" }], stopReason: "stop" };
  };
  await advisorCall.tool.execute("call-1", {}, undefined, undefined, advisorCall.ctx);
  assert.equal(seenDuringAdvisorCall, undefined);
});

test("trimmed transcripts retain the first request and recent work", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "original task" }], timestamp: 1 },
    ...Array.from({ length: 30 }, (_, index) => ({
      role: "assistant",
      content: [{ type: "text", text: `message ${index} ${"x".repeat(120)}` }],
      timestamp: index + 2,
    })),
    { role: "user", content: [{ type: "text", text: "latest correction" }], timestamp: 100 },
  ];
  const result = buildTranscript(messages, 220);
  assert.equal(result.truncated, true);
  assert.match(result.text, /original task/);
  assert.match(result.text, /latest correction/);
  assert.match(result.text, /Earlier conversation omitted/);
});

test("advisor calls a tool-less model and returns its review", async () => {
  const runtime = createRuntime();
  const result = await runtime.tool.execute(
    "call-1",
    { question: "Check whether the fix is complete" },
    undefined,
    undefined,
    runtime.ctx,
  );
  assert.equal(runtime.tool.name, ADVISOR_TOOL);
  assert.match(result.content[0].text, /Verdict: sound/);
  assert.equal(result.details.ok, true);
  assert.equal(runtime.calls.length, 1);
  assert.equal(runtime.calls[0].context.tools, undefined);
  assert.match(runtime.calls[0].context.messages[0].content[0].text, /Fix the bug/);
  assert.equal(runtime.appended.at(-1).type, "usage");
});

test("advisor failures are fail-open", async () => {
  const runtime = createRuntime();
  runtime.ctx.modelRegistry.complete = async () => {
    throw new Error("provider down");
  };
  const result = await runtime.tool.execute("call-1", {}, undefined, undefined, runtime.ctx);
  assert.match(result.content[0].text, /Advisor unavailable: provider down/);
  assert.match(result.content[0].text, /Continue with your own judgment/);
  assert.equal(result.details.ok, false);
});

test("task start requires a final advisor review before the final answer", () => {
  const runtime = createRuntime();
  const event = { messageType: "user", systemPromptOptions: { appendSystemPrompt: "Base prompt" } };
  runtime.handlers.get("before_agent_start")(event, runtime.ctx);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /Advisor final review/);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /before writing your final answer/);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /mandatory/);
});

test("final fallback review runs once after any tool work and broadcasts progress", async () => {
  const runtime = createRuntime();
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const event = { entries: [] };
  const result = await runtime.handlers.get("agent_before_settle")(event, runtime.ctx);
  assert.equal(result.continue, true);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].type, "custom_message");
  assert.match(result.entries[0].content, /Verdict: sound/);
  assert.ok(runtime.uiEvents.some((entry) => entry.type === "notify" && /顾问审查中/.test(entry.message)));
  assert.ok(runtime.uiEvents.some((entry) => entry.type === "status" && /顾问审查中/.test(entry.text ?? "")));
  assert.ok(runtime.uiEvents.some((entry) => entry.type === "status" && entry.text === undefined));
  const again = await runtime.handlers.get("agent_before_settle")(event, runtime.ctx);
  assert.equal(again, undefined);
});

test("ask_advisor as the last action is the final review and skips a duplicate settle review", async () => {
  const runtime = createRuntime();
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const updates = [];
  const result = await runtime.tool.execute(
    "call-1",
    { question: "Final check", draft: "Planned final answer" },
    undefined,
    (update) => updates.push(update),
    runtime.ctx,
  );
  assert.equal(result.details.ok, true);
  assert.ok(updates.length >= 1);
  assert.match(updates[0].content[0].text, /顾问审查中/);
  assert.ok(runtime.uiEvents.some((entry) => entry.type === "status" && /顾问审查中/.test(entry.text ?? "")));
  assert.ok(runtime.uiEvents.some((entry) => entry.type === "status" && entry.text === undefined));
  const settle = await runtime.handlers.get("agent_before_settle")({ entries: [] }, runtime.ctx);
  assert.equal(settle, undefined);
  assert.equal(runtime.calls.length, 1);
});

test("failed advisor call does not suppress the settle fallback", async () => {
  const runtime = createRuntime();
  const originalComplete = runtime.ctx.modelRegistry.complete;
  let attempts = 0;
  runtime.ctx.modelRegistry.complete = async (...args) => {
    attempts += 1;
    if (attempts === 1) throw new Error("advisor down");
    return originalComplete(...args);
  };
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const toolResult = await runtime.tool.execute("call-1", { draft: "final" }, undefined, undefined, runtime.ctx);
  assert.equal(toolResult.details.ok, false);
  const settle = await runtime.handlers.get("agent_before_settle")({ entries: [] }, runtime.ctx);
  assert.equal(settle.continue, true);
  assert.match(settle.entries[0].content, /Verdict: sound/);
  assert.equal(attempts, 2);
});

test("tool work after an advisor call still gets a final fallback review", async () => {
  const runtime = createRuntime();
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  await runtime.tool.execute("call-1", { draft: "mid-work" }, undefined, undefined, runtime.ctx);
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const settle = await runtime.handlers.get("agent_before_settle")({ entries: [] }, runtime.ctx);
  assert.equal(settle.continue, true);
  assert.match(settle.entries[0].content, /Verdict: sound/);
  assert.equal(runtime.calls.length, 2);
});

test("decision reminder starts only after 10 assistant steps", () => {
  const runtime = createRuntime();
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const event = { entries: [], toolResults: [{ id: "r1" }] };
  for (let step = 1; step <= 10; step += 1) {
    assert.equal(runtime.handlers.get("turn_end")(event, runtime.ctx), undefined);
  }
  const result = runtime.handlers.get("turn_end")(event, runtime.ctx);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].type, "custom_message");
  assert.equal(result.entries[0].customType, "pi-advisor:decision-reminder");
  assert.match(result.entries[0].content, /optional/i);
  assert.match(result.entries[0].content, /call ask_advisor/);
  assert.equal(runtime.calls.length, 0);
});
