const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

const PLUGIN_DIR = path.join(__dirname, "..");

// Loads init.js with the Desktop host modules replaced by the given stand-ins.
function loadPlugin(hostModules) {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(hostModules, request)) return hostModules[request];
    return origLoad.apply(this, arguments);
  };
  try {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(PLUGIN_DIR + path.sep)) delete require.cache[key];
    }
    return require(path.join(PLUGIN_DIR, "init.js"));
  } finally {
    Module._load = origLoad;
  }
}

function fakeUi() {
  return {
    text: (content, style, props) => ({ kind: "text", content, style, props }),
    row: (style, props, children) => ({ kind: "row", style, props, children }),
    hex: (c) => c,
  };
}

function makeEnv(resource) {
  const state = { slots: [], connections: [], calls: [], version: 7 };
  const Server = {
    EncodeUri: (s) => encodeURIComponent(s),
    OnEvent: (prefix) => ({
      Connect: (cb) => {
        state.connections.push({ prefix, cb });
        return { Disconnect() {} };
      },
    }),
    Resource: (p, version) => {
      state.calls.push({ path: p, version });
      return resource(p, version);
    },
  };
  const Sessions = { Get: (id) => (id === "s1" ? { version: state.version } : null) };
  const I18n = {
    // Deterministic stand-in for the host's locale-aware local time format.
    Date: (ms, style) => `${style}@${ms}`,
  };
  const ctx = {
    GetService: (name) =>
      name === "Server" ? Server : name === "Sessions" ? Sessions : name === "I18n" ? I18n : null,
    CreateSignal: () => {
      let v = 0;
      return { Fire: () => { v++; }, Version: () => v };
    },
    AddSlot: (spec) => {
      state.slots.push(spec);
    },
  };

  const hostModules = {
    "@opencode/plugin": { defineWindow: (setup) => ({ setup }) },
    "@opencode/ui": fakeUi(),
  };
  const plugin = loadPlugin(hostModules);
  plugin.setup(ctx);

  const view = { Memo: (key, version, build) => build() };
  return { state, view };
}

function flatten(node, out = []) {
  if (node == null) return out;
  if (Array.isArray(node)) {
    for (const item of node) flatten(item, out);
    return out;
  }
  if (node.kind === "text") out.push(node.content);
  if (node.kind === "row") {
    out.push(`[row gap=${node.style.gap} help=${node.props.help.length}]`);
    for (const child of node.children) flatten(child, out);
  }
  return out;
}

function visibleTexts(node) {
  return flatten(node).filter((s) => !s.startsWith("[row"));
}

const user = { id: "u1", type: "user", time: { created: 1000 } };
const assistant = {
  id: "a1",
  type: "assistant",
  time: { created: 1000, firstToken: 1400, streamed: 3400, completed: 3500 },
  tokens: { input: 10, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
  content: [{ type: "text", text: "hello" }],
  finish: "stop",
};
const idle = { id: "i1", type: "idle", time: { created: 3600 } };

test("registers the footer slot and subscribes to step and execution events", () => {
  const { state } = makeEnv(() => ({ status: "pending", generation: 0 }));
  assert.equal(state.slots.length, 1);
  assert.equal(state.slots[0].id, "ttft");
  assert.equal(state.slots[0].at, "session.message.footer");
  assert.deepEqual(state.connections.map((c) => c.prefix), ["session.step.", "session.execution."]);
});

test("renders TTFT, TPS, ETPS and TOTAL from the newest-first message page", () => {
  const { state, view } = makeEnv(() => ({
    status: "ready",
    generation: 1,
    json: { data: [idle, assistant, user], cursor: { next: null } },
  }));
  const tree = state.slots[0].render(view, { sessionId: "s1", messageId: "a1", completed: true });
  assert.deepEqual(visibleTexts(tree), [
    "TTFT", "400ms", "·", "TPS", "50.0 tok/s", "·", "ETPS", "41.7 tok/s", "·", "TOTAL", "2.5s", "·", "START", "time@1000",
  ]);
  assert.equal(flatten(tree)[0].startsWith("[row gap=6 help="), true);
  assert.equal(state.calls[0].path, "/api/session/s1/message?limit=200&order=desc");
  assert.equal(state.calls[0].version, "7:0");
});

test("step events bump the resource version so the footer refreshes live", () => {
  const { state, view } = makeEnv(() => ({
    status: "ready",
    generation: 1,
    json: { data: [idle, assistant, user], cursor: { next: null } },
  }));
  state.slots[0].render(view, { sessionId: "s1", messageId: "a1", completed: true });
  state.connections[0].cb({ type: "session.step.first-token" });
  state.slots[0].render(view, { sessionId: "s1", messageId: "a1", completed: false });
  assert.equal(state.calls[state.calls.length - 1].version, "7:1");
  assert.ok(state.calls.length >= 2);
});

test("returns null while the first token has not arrived or the message is unknown", () => {
  const pending = { id: "a2", type: "assistant", time: { created: 5000 }, content: [] };
  const { state, view } = makeEnv(() => ({
    status: "ready",
    generation: 1,
    json: {
      data: [{ id: "i2", type: "idle", time: { created: 6000 } }, pending, { id: "u2", type: "user", time: { created: 5000 } }],
      cursor: { next: null },
    },
  }));
  assert.equal(state.slots[0].render(view, { sessionId: "s1", messageId: "a2", completed: false }), null);
  assert.equal(state.slots[0].render(view, { sessionId: "s1", messageId: "nope", completed: true }), null);
});

test("paginates newest-first with cursor.next; older pages use a constant version", () => {
  const step1 = {
    id: "a1",
    type: "assistant",
    time: { created: 1000, firstToken: 1400, streamed: 3400, completed: 3500 },
    tokens: { output: 100, reasoning: 0 },
    content: [],
    finish: "tool-calls",
  };
  const step2 = {
    id: "a2",
    type: "assistant",
    time: { created: 4000, firstToken: 4400, streamed: 6400, completed: 6500 },
    tokens: { output: 100, reasoning: 0 },
    content: [],
    finish: "stop",
  };
  const pages = {
    desc: { data: [{ id: "i9", type: "idle", time: { created: 7000 } }, step2], cursor: { next: "c2" } },
    cursor: { data: [step1, { id: "u1", type: "user", time: { created: 1000 } }], cursor: {} },
  };
  const { state, view } = makeEnv((p) => ({
    status: "ready",
    generation: 1,
    json: p.includes("cursor=c2") ? pages.cursor : pages.desc,
  }));
  const tree = state.slots[0].render(view, { sessionId: "s1", messageId: "a1", completed: true });
  // TTFT 400ms; TPS = 200 / (2s + 2s) = 50; ETPS = 200 / (2.4s + 2.4s) = 41.67; TOTAL = 6500 - 1000 = 5.5s
  assert.deepEqual(visibleTexts(tree), [
    "TTFT", "400ms", "·", "TPS", "50.0 tok/s", "·", "ETPS", "41.7 tok/s", "·", "TOTAL", "5.5s", "·", "START", "time@1000",
  ]);
  assert.deepEqual(state.calls.map((c) => c.version), ["7:0", 0]);
  assert.match(state.calls[1].path, /cursor=c2/);
});

test("renders nothing before the paginated answer is available", () => {
  const { state, view } = makeEnv(() => ({ status: "pending", generation: 0 }));
  assert.equal(state.slots[0].render(view, { sessionId: "s1", messageId: "a1", completed: true }), null);
});
