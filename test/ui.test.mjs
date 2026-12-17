import test from "node:test";
import assert from "node:assert/strict";
import { ADVISOR_COMMAND, registerAdvisorUi } from "../src/ui.ts";

test("the pi-web status button opens a model picker and persists the choice", async () => {
  const handlers = new Map();
  let command;
  const pi = {
    on(name, handler) {
      handlers.set(name, handler);
      return () => {};
    },
    registerCommand(name, definition) {
      command = { name, ...definition };
    },
    appendEntry() {},
  };
  const selected = [];
  const core = {
    selectedRef: () => null,
    setSelectedRef: (_pi, _ctx, ref) => selected.push(ref),
    choices: () => [{
      ref: "example/family/model-a",
      label: "Example / Model A — example/family/model-a",
    }],
    status: () => "顾问 · 关",
    statusForRef: () => "顾问 · Model A",
    labelForRef: () => "example/family/model-a · Model A",
  };
  registerAdvisorUi(pi, core);

  const statuses = [];
  const notices = [];
  const ctx = {
    hasUI: true,
    ui: {
      async select(_title, options) {
        return options[1];
      },
      setStatus(key, text) {
        statuses.push({ key, text });
      },
      notify(message, level) {
        notices.push({ message, level });
      },
    },
  };

  handlers.get("session_start")({}, ctx);
  assert.deepEqual(statuses[0], { key: `command:/${ADVISOR_COMMAND}`, text: "顾问 · 关" });

  await command.handler("", ctx);
  assert.deepEqual(selected, ["example/family/model-a"]);
  assert.equal(statuses.at(-1).text, "顾问 · Model A");
  assert.match(notices.at(-1).message, /顾问已设置为/);
});
