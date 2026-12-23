// Turn timing for the TTFT & tok/s Desktop plugin.
//
// The throughput formula mirrors OpenCode's own SessionTurn.tokensPerSecond
// (packages/util/src/session-turn.ts) and Desktop's debug bar (debug/turn.js),
// so the rate agrees with the TUI. Each step counts output + reasoning tokens
// over the provider's streaming window (firstToken -> streamed), with the same
// burst and hidden-reasoning fallbacks to the request window (created -> streamed).

const MAX_DECODE_TOKENS_PER_SECOND = 3000;

function num(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function timeOf(message, field) {
    const time = message && message.time;
    return time && typeof time === "object" ? num(time[field]) : null;
}

function stepTokens(step) {
    const tokens = step && step.tokens;
    if (!tokens || typeof tokens !== "object") return 0;
    return (num(tokens.output) ?? 0) + (num(tokens.reasoning) ?? 0);
}

// Streamed reasoning text shorter than one character per reported reasoning token
// means the provider reasoned out of view (hidden or summarized thinking).
function hiddenReasoning(step) {
    const reasoning = num(step && step.tokens && step.tokens.reasoning) ?? 0;
    if (reasoning <= 0) return false;
    const content = step.content;
    if (!Array.isArray(content)) return false;
    let visible = 0;
    for (const part of content) {
        if (part && part.type === "reasoning" && typeof part.text === "string") visible += part.text.length;
    }
    return visible < reasoning;
}

// Index of the prompt that started the turn containing `end - 1`, or -1.
// Mirrors inputIndex in session-turn.ts.
function inputIndex(messages, end, legacy) {
    let input = -1;
    for (let i = end - 1; i >= 0; i--) {
        const type = messages[i] && messages[i].type;
        if (type === "idle") return input;
        if (type !== "user" && type !== "synthetic") continue;
        if (legacy) return i;
        input = i;
    }
    return input;
}

// Output + reasoning tokens per second while the provider streamed them, or null.
// `steps` are the turn's assistant steps in chronological order. `partial` skips
// steps that have not finished streaming yet (a turn that is still running).
function tokensPerSecond(steps, partial) {
    const durations = [];
    let output = 0;
    for (const step of steps) {
        const streamed = timeOf(step, "streamed");
        if (streamed == null) {
            if (partial) continue;
            return null;
        }
        const tokens = stepTokens(step);
        // Between session.step.streamed and session.step.ended the step has ended
        // its body but its token counts are not recorded yet; skip it while running.
        if (partial && tokens <= 0) continue;
        const created = timeOf(step, "created");
        const request = Math.max(0, streamed - (created ?? streamed));
        const firstToken = timeOf(step, "firstToken");
        let duration = request;
        if (firstToken != null && !hiddenReasoning(step)) {
            const decode = Math.max(0, streamed - firstToken);
            if (!(tokens > (decode / 1000) * MAX_DECODE_TOKENS_PER_SECOND)) duration = decode;
        }
        durations.push(duration);
        output += tokens;
    }
    if (durations.length === 0 || output <= 0) return null;
    let total = 0;
    for (const duration of durations) total += duration;
    if (total <= 0) return null;
    return output / (total / 1000);
}

// Effective TPS (ETPS): output + reasoning tokens over the full request time,
// from request dispatch (time.created) to the end of the provider response body
// (time.streamed). Unlike tokensPerSecond, this includes the wait for the first
// byte / first token, so ETPS <= TPS. Aggregated per step before dividing.
function effectiveTokensPerSecond(steps, partial) {
    let output = 0;
    let total = 0;
    for (const step of steps) {
        const created = timeOf(step, "created");
        const streamed = timeOf(step, "streamed");
        if (created == null || streamed == null) {
            if (partial) continue;
            return null;
        }
        const tokens = stepTokens(step);
        if (partial && tokens <= 0) continue;
        output += tokens;
        total += Math.max(0, streamed - created);
    }
    if (output <= 0 || total <= 0) return null;
    return output / (total / 1000);
}

// Find the turn containing `messageId` (the first assistant step of the turn, as
// passed by the session.message.footer slot) in an ascending message list.
// Returns { ttftMs, tps, streaming, steps } or null.
function measure(messages, messageId, completed) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    const anchor = messages.findIndex((m) => m && m.id === messageId && m.type === "assistant");
    if (anchor === -1) return null;

    const legacy = !messages.some((m) => m && m.type === "idle");
    const start = inputIndex(messages, anchor + 1, legacy);

    let end = messages.length;
    for (let i = anchor + 1; i < messages.length; i++) {
        const type = messages[i] && messages[i].type;
        if (legacy ? type === "user" || type === "synthetic" : type === "idle") {
            end = i;
            break;
        }
    }

    const steps = [];
    for (let i = start + 1; i < end; i++) {
        const m = messages[i];
        if (m && m.type === "assistant") steps.push(m);
    }
    if (steps.length === 0) return null;

    // Time to first token of the turn: from the first step's request dispatch
    // (time.created) to the provider streaming its first output token.
    const first = steps[0];
    const created = timeOf(first, "created");
    const firstToken = timeOf(first, "firstToken");
    const ttftMs = created != null && firstToken != null ? Math.max(0, firstToken - created) : null;

    const partial = completed === false;
    const tps = tokensPerSecond(steps, partial);
    const etps = effectiveTokensPerSecond(steps, partial);
    const streaming = partial || steps.some((step) => timeOf(step, "streamed") == null);

    // Total Time: from the prompt that started the turn to the final step's
    // completion (after tool settlement) — OpenCode's own turn duration.
    // The last step can already be complete while the turn is between steps
    // (a tool is still running), so wait for the turn's completed flag.
    const last = steps[steps.length - 1];
    const ended = timeOf(last, "completed");
    const prompt = start >= 0 ? messages[start] : null;
    const began = (prompt && timeOf(prompt, "created")) ?? timeOf(steps[0], "created");
    const totalMs = completed !== false && ended != null && began != null ? Math.max(0, ended - began) : null;

    return { ttftMs, tps, etps, totalMs, startedMs: began, streaming, steps: steps.length };
}

// Compact duration matching the TUI / debug bar: `850ms`, `12.4s`, `3m 5s`, `2h 10m`, `1d 4h`.
function formatDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    if (ms < 3600000) return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
    if (ms < 86400000) return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`;
    return `${Math.floor(ms / 86400000)}d ${Math.floor((ms % 86400000) / 3600000)}h`;
}

// Compact TTFT: `850ms`, `1.24s`, `12.4s`.
function formatTtft(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 10000) return `${(ms / 1000).toFixed(2)}s`;
    return `${(ms / 1000).toFixed(1)}s`;
}

// `48.3`, `123` (caller appends " tok/s").
function formatRate(tps) {
    if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return null;
    if (tps >= 100) return `${Math.round(tps)}`;
    return tps.toFixed(1);
}

module.exports = {
    measure,
    formatTtft,
    formatRate,
    formatDuration,
    tokensPerSecond,
    effectiveTokensPerSecond,
    inputIndex,
    hiddenReasoning,
};
