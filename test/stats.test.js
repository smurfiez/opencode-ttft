const { test } = require("node:test");
const assert = require("node:assert/strict");
const stats = require("../stats.js");

function user(id, created) {
  return { id, type: "user", time: { created } };
}

function idle(id, created) {
  return { id, type: "idle", time: { created } };
}

function assistant(id, o) {
  return {
    id,
    type: "assistant",
    time: { created: o.created, firstToken: o.firstToken, streamed: o.streamed, completed: o.completed },
    tokens: o.tokens,
    content: o.content ?? [{ type: "text", text: "hi" }],
    finish: o.finish ?? "stop",
  };
}

function near(actual, expected, label) {
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) < 1e-9,
    `${label}: got ${actual}, want ${expected}`,
  );
}

test("single-step turn: TTFT, TPS and ETPS", () => {
  const messages = [
    user("u1", 1000),
    assistant("a1", {
      created: 1000,
      firstToken: 1400,
      streamed: 3400,
      completed: 3500,
      tokens: { output: 100, reasoning: 0 },
    }),
    idle("i1", 3600),
  ];
  const m = stats.measure(messages, "a1", true);
  assert.equal(m.steps, 1);
  assert.equal(m.streaming, false);
  assert.equal(m.ttftMs, 400);
  near(m.tps, 50, "TPS: 100 tokens over 2s decode");
  near(m.etps, 100 / 2.4, "ETPS: 100 tokens over 2.4s total");
  assert.ok(m.etps < m.tps);
  assert.equal(m.totalMs, 2500, "TOTAL: prompt created 1000 -> step completed 3500");
  assert.equal(m.startedMs, 1000, "START: the prompt's created time");
  assert.equal(stats.formatTtft(m.ttftMs), "400ms");
  assert.equal(stats.formatRate(m.tps), "50.0");
  assert.equal(stats.formatDuration(m.totalMs), "2.5s");
});

test("multi-step turn aggregates tokens and durations per step", () => {
  const messages = [
    user("u1", 1000),
    assistant("a1", {
      created: 1000,
      firstToken: 1500,
      streamed: 2500,
      completed: 2600,
      tokens: { output: 50, reasoning: 0 },
      finish: "tool-calls",
    }),
    assistant("a2", {
      created: 3000,
      firstToken: 3100,
      streamed: 4100,
      completed: 4200,
      tokens: { output: 100, reasoning: 0 },
    }),
    idle("i1", 4300),
  ];
  const m = stats.measure(messages, "a1", true);
  assert.equal(m.steps, 2);
  assert.equal(m.ttftMs, 500);
  near(m.tps, 75, "TPS: (50 + 100) / (1s + 1s)");
  near(m.etps, 150 / 2.6, "ETPS: 150 / (1.5s + 1.1s)");
  assert.equal(m.totalMs, 3200, "TOTAL: prompt created 1000 -> last step completed 4200");
  assert.equal(m.startedMs, 1000);
});

test("hidden reasoning falls back to the request window for TPS; ETPS is always full request time", () => {
  const messages = [
    user("u1", 0),
    assistant("a1", {
      created: 500,
      firstToken: 1000,
      streamed: 3000,
      completed: 3100,
      tokens: { output: 0, reasoning: 100 },
      content: [{ type: "reasoning", text: "short" }],
    }),
    idle("i1", 3200),
  ];
  const m = stats.measure(messages, "a1", true);
  assert.equal(m.ttftMs, 500);
  near(m.tps, 40, "TPS: request window 2.5s");
  near(m.etps, 40, "ETPS: request window 2.5s");
  assert.equal(m.totalMs, 3100);
});

test("buffered burst guard falls back to the request window", () => {
  const messages = [
    user("u1", 0),
    assistant("a1", {
      created: 0,
      firstToken: 1000,
      streamed: 1001,
      completed: 1100,
      tokens: { output: 100, reasoning: 0 },
    }),
    idle("i1", 1200),
  ];
  const m = stats.measure(messages, "a1", true);
  assert.equal(m.ttftMs, 1000);
  near(m.tps, 100 / 1.001, "TPS: burst of 100 tok in 1ms is not trusted");
  near(m.etps, 100 / 1.001, "ETPS");
  assert.equal(m.totalMs, 1100);
});

test("legacy session without idle markers ends a turn at the next prompt", () => {
  const messages = [
    user("u1", 0),
    assistant("a1", {
      created: 0,
      firstToken: 1000,
      streamed: 3000,
      completed: 3100,
      tokens: { output: 100, reasoning: 0 },
      finish: "tool-calls",
    }),
    assistant("a2", {
      created: 3200,
      firstToken: 3300,
      streamed: 4300,
      completed: 4400,
      tokens: { output: 100, reasoning: 0 },
    }),
    user("u2", 5000),
    assistant("a3", {
      created: 5000,
      firstToken: 5500,
      streamed: 6500,
      completed: 6600,
      tokens: { output: 50, reasoning: 0 },
    }),
  ];
  const first = stats.measure(messages, "a1", true);
  assert.equal(first.steps, 2);
  assert.equal(first.ttftMs, 1000);
  near(first.tps, 200 / 3.0, "first turn TPS");
  near(first.etps, 200 / 4.1, "first turn ETPS");
  assert.equal(first.totalMs, 4400, "first turn TOTAL");

  const second = stats.measure(messages, "a3", true);
  assert.equal(second.steps, 1);
  assert.equal(second.ttftMs, 500);
  near(second.tps, 50, "second turn TPS");
  near(second.etps, 50 / 1.5, "second turn ETPS");
  assert.equal(second.totalMs, 1600, "second turn TOTAL: prompt created 5000 -> completed 6600");
  assert.equal(second.startedMs, 5000, "second turn START: its own prompt, not the first");
});

test("running turn: partial skips unfinished steps; completed turn with a missing stream end is null", () => {
  const messages = [
    user("u1", 0),
    assistant("a1", {
      created: 0,
      firstToken: 1000,
      streamed: 3000,
      completed: 3100,
      tokens: { output: 100, reasoning: 0 },
      finish: "tool-calls",
    }),
    { id: "a2", type: "assistant", time: { created: 4000, firstToken: 4100 }, content: [] },
  ];
  const running = stats.measure(messages, "a1", false);
  assert.equal(running.steps, 2);
  assert.equal(running.ttftMs, 1000);
  near(running.tps, 50, "running TPS");
  near(running.etps, 100 / 3.0, "running ETPS");
  assert.equal(running.totalMs, null, "TOTAL waits for the final step to complete");
  assert.equal(running.streaming, true);

  const done = stats.measure(messages, "a1", true);
  assert.equal(done.tps, null);
  assert.equal(done.etps, null);
  assert.equal(done.totalMs, null, "last step never completed");
});

test("before the first token there is nothing to show", () => {
  const messages = [user("u1", 0), { id: "a1", type: "assistant", time: { created: 100 }, content: [] }];
  const m = stats.measure(messages, "a1", false);
  assert.equal(m.ttftMs, null);
  assert.equal(m.tps, null);
  assert.equal(m.etps, null);
  assert.equal(m.totalMs, null);
});

test("step between stream end and step end (tokens not recorded yet) is skipped while running", () => {
  const messages = [
    user("u1", 0),
    assistant("a1", {
      created: 0,
      firstToken: 1000,
      streamed: 3000,
      completed: 3100,
      tokens: { output: 100, reasoning: 0 },
      finish: "tool-calls",
    }),
    { id: "a2", type: "assistant", time: { created: 3000, firstToken: 3200, streamed: 4000 }, content: [] },
  ];
  const m = stats.measure(messages, "a1", false);
  near(m.tps, 50, "TPS");
  near(m.etps, 100 / 3.0, "ETPS");
});

test("modern session: consecutive prompts before the first assistant belong to one turn", () => {
  const messages = [
    idle("i0", 0),
    user("u1", 100),
    user("u2", 150),
    assistant("a1", {
      created: 200,
      firstToken: 400,
      streamed: 2400,
      completed: 2500,
      tokens: { output: 100, reasoning: 0 },
    }),
    idle("i1", 2600),
  ];
  const m = stats.measure(messages, "a1", true);
  assert.equal(m.ttftMs, 200);
  near(m.tps, 50, "TPS");
  near(m.etps, 100 / 2.2, "ETPS");
  assert.equal(m.totalMs, 2400);
  assert.equal(m.startedMs, 100, "START: the earliest queued prompt");
});

test("modern session: steering input mid-turn stays in the same turn", () => {
  const messages = [
    idle("i0", 0),
    user("u1", 100),
    assistant("a1", {
      created: 100,
      firstToken: 300,
      streamed: 1300,
      completed: 1400,
      tokens: { output: 50, reasoning: 0 },
      finish: "tool-calls",
    }),
    user("u2", 1500),
    assistant("a2", {
      created: 1500,
      firstToken: 1700,
      streamed: 2700,
      completed: 2800,
      tokens: { output: 50, reasoning: 0 },
    }),
    idle("i1", 2900),
  ];
  const m = stats.measure(messages, "a1", true);
  assert.equal(m.steps, 2);
  assert.equal(m.ttftMs, 200);
  near(m.tps, 50, "TPS");
  near(m.etps, 100 / 2.4, "ETPS");
  assert.equal(m.totalMs, 2700);
});

test("Total Time includes tool time between steps while ETPS excludes it", () => {
  const messages = [
    idle("i0", 0),
    user("u1", 100),
    assistant("a1", {
      created: 200,
      firstToken: 400,
      streamed: 1200,
      completed: 1300,
      tokens: { output: 100, reasoning: 0 },
      finish: "tool-calls",
    }),
    // The model waits 3.7s for the tool to run before the next step is dispatched.
    assistant("a2", {
      created: 5000,
      firstToken: 5200,
      streamed: 6200,
      completed: 6300,
      tokens: { output: 100, reasoning: 0 },
    }),
    idle("i1", 6400),
  ];
  const m = stats.measure(messages, "a1", true);
  assert.equal(m.ttftMs, 200);
  near(m.tps, 200 / 1.8, "TPS: 100 tok / 0.8s + 100 tok / 1.0s");
  near(m.etps, 200 / 2.2, "ETPS: 200 tok / (1.0s + 1.2s request time)");
  assert.equal(m.totalMs, 6200, "TOTAL: prompt 100 -> final completion 6300, tool gap included");
  assert.ok(m.totalMs > 2000);
});

test("between steps, a completed step does not show TOTAL while the turn is still running", () => {
  const messages = [
    user("u1", 0),
    assistant("a1", {
      created: 0,
      firstToken: 500,
      streamed: 1500,
      completed: 1600,
      tokens: { output: 100, reasoning: 0 },
      finish: "tool-calls",
    }),
  ];
  const running = stats.measure(messages, "a1", false);
  near(running.tps, 100, "TPS");
  near(running.etps, 100 / 1.5, "ETPS");
  assert.equal(running.totalMs, null);
  assert.equal(stats.measure(messages, "a1", true).totalMs, 1600);
});

test("unknown message id returns null", () => {
  assert.equal(stats.measure([user("u1", 0), idle("i1", 1)], "missing", true), null);
  assert.equal(stats.measure([], "a1", true), null);
  assert.equal(stats.measure(null, "a1", true), null);
});

test("formatting", () => {
  assert.equal(stats.formatTtft(0), "0ms");
  assert.equal(stats.formatTtft(999), "999ms");
  assert.equal(stats.formatTtft(1000), "1.00s");
  assert.equal(stats.formatTtft(1234), "1.23s");
  assert.equal(stats.formatTtft(12345), "12.3s");
  assert.equal(stats.formatRate(99.96), "100.0");
  assert.equal(stats.formatRate(100), "100");
  assert.equal(stats.formatRate(123.6), "124");
  assert.equal(stats.formatRate(0), null);

  assert.equal(stats.formatDuration(0), "0ms");
  assert.equal(stats.formatDuration(999), "999ms");
  assert.equal(stats.formatDuration(1000), "1.0s");
  assert.equal(stats.formatDuration(12400), "12.4s");
  assert.equal(stats.formatDuration(60000), "1m 0s");
  assert.equal(stats.formatDuration(185000), "3m 5s");
  assert.equal(stats.formatDuration(3900000), "1h 5m");
  assert.equal(stats.formatDuration(93600000), "1d 2h");
  assert.equal(stats.formatDuration(-1), null);
  assert.equal(stats.formatDuration(NaN), null);
});
