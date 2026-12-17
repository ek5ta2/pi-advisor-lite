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
    modelRegistry: {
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
    },
  };
  const core = createAdvisorCore(pi, memoryStore());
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
  });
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
