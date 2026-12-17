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
  const ctx = {
    model,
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
  return { pi, core, ctx, tool, handlers, appended, calls };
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

test("the executor receives advisor guidance only when a model is ready", () => {
  const runtime = createRuntime();
  const event = { systemPromptOptions: { appendSystemPrompt: "Base prompt" } };
  runtime.handlers.get("before_agent_start")(event, runtime.ctx);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /ask_advisor/);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /before the first change/i);
});

test("final fallback review runs once after any tool work", async () => {
  const runtime = createRuntime();
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const event = { entries: [] };
  const result = await runtime.handlers.get("agent_before_settle")(event, runtime.ctx);
  assert.equal(result.continue, true);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].type, "custom_message");
  assert.match(result.entries[0].content, /Verdict: sound/);
  const again = await runtime.handlers.get("agent_before_settle")(event, runtime.ctx);
  assert.equal(again, undefined);
});

test("final fallback still runs after a manual advisor call", async () => {
  const runtime = createRuntime();
  runtime.handlers.get("tool_call")({ toolName: ADVISOR_TOOL }, runtime.ctx);
  runtime.handlers.get("tool_call")({ toolName: "read" }, runtime.ctx);
  const result = await runtime.handlers.get("agent_before_settle")({ entries: [] }, runtime.ctx);
  assert.equal(result.continue, true);
  assert.match(result.entries[0].content, /Verdict: sound/);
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
  assert.match(result.entries[0].content, /call ask_advisor/);
  assert.equal(runtime.calls.length, 0);
});
