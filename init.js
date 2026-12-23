// OpenCode Desktop (Rune) GUI plugin: TTFT & tokens per second.
//
// Adds a small line under each assistant turn in the session timeline:
//   TTFT 1.24s · TPS 48.3 tok/s · ETPS 31.2 tok/s · TOTAL 8.7s · START 3:45 PM
//
// The slot gives the turn's first assistant message id (stable across steps) and
// its aggregated tokens/completed flag, but not step timings. Those live on each
// assistant message in GET /api/session/:sessionID/message (time.created,
// time.firstToken, time.streamed, tokens), read here through Server.Resource so
// the host caches pages and redraws when the answer lands.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const stats = require("./stats");

const PAGE_LIMIT = 200; // server maximum
const MAX_PAGES = 30; // up to 6000 newest messages; a turn older than that shows nothing

// Frozen shared styles: the host decodes a frozen props object once.
const ROW = Object.freeze({ gap: 6, align: "center", w: "full", pt: 1 });
const LABEL = Object.freeze({ size: 11, lineHeight: 14, color: "text-weaker", weight: "medium", tracking: 0.02 });
const VALUE = Object.freeze({ size: 11, lineHeight: 14, color: "text-weak", weight: "medium", tabular: true });
const DOT = Object.freeze({ size: 11, lineHeight: 14, color: "text-faint" });

const HELP =
    "TTFT: time from request dispatch to the first streamed token — the time-to-first-byte point the server exposes.\n" +
    "TPS: output + reasoning tokens per second while streaming (excludes the wait for the first token).\n" +
    "ETPS: effective TPS — output + reasoning tokens divided by the full request duration " +
    "(dispatch to end of stream, including the wait to the first byte/token).\n" +
    "TOTAL: total time for the turn — from your prompt to the final step's completion, including tool time.\n" +
    "START: the local time the turn started (your prompt).";

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const I18n = ctx.GetService("I18n");
    const changed = ctx.CreateSignal();

    // Step timing on the assistant message is written by these durable events.
    // Refreshing on them updates the footer while the turn is still running.
    for (const prefix of ["session.step.", "session.execution."]) {
        Server.OnEvent(prefix).Connect(() => changed.Fire());
    }

    // Reads newest-first pages until the target message and its turn boundary
    // are both found. `version` drives page one (newest messages); older cursor
    // pages are passed a constant version so the host keeps them cached.
    function loadMessages(sessionId, messageId, version) {
        const sid = Server.EncodeUri(sessionId);
        let path = `/api/session/${sid}/message?limit=${PAGE_LIMIT}&order=desc`;
        let pageVersion = version;
        const newest = [];
        let found = false;
        let boundary = false;
        let modern = false;

        for (let page = 0; page < MAX_PAGES; page++) {
            const res = Server.Resource(path, pageVersion);
            const json = res.json;
            if (!json || typeof json !== "object" || !Array.isArray(json.data)) break;

            for (const m of json.data) {
                newest.push(m);
                if (!m || typeof m !== "object") continue;
                if (m.type === "idle") modern = true;

                if (!found) {
                    if (m.type === "assistant" && m.id === messageId) found = true;
                    continue;
                }

                // Older than the target: keep enough history for the turn's prompt.
                if (m.type === "idle") {
                    // Modern sessions end a turn with an idle marker.
                    boundary = true;
                    break;
                }
                if (!modern && (m.type === "user" || m.type === "synthetic")) {
                    // Legacy sessions (no idle markers) end a turn at the next prompt.
                    boundary = true;
                    break;
                }
            }

            if (found && boundary) break;
            const cursor = json.cursor;
            const next = cursor && typeof cursor === "object" ? cursor.next : null;
            if (typeof next !== "string" || next === "") break;
            path = `/api/session/${sid}/message?limit=${PAGE_LIMIT}&cursor=${Server.EncodeUri(next)}`;
            pageVersion = 0;
        }

        if (!found) return null;
        newest.reverse();
        return newest;
    }

    ctx.AddSlot({
        id: "ttft",
        at: "session.message.footer",
        render: (view, props) => {
            const sessionId = props.sessionId;
            const messageId = props.messageId;
            if (!sessionId || !messageId) return null;

            const session = Sessions.Get(sessionId);
            const version = `${session ? session.version : "0"}:${changed.Version()}`;
            const messages = loadMessages(sessionId, messageId, version);
            const measured = messages ? stats.measure(messages, messageId, props.completed) : null;

            const ttft = measured && measured.ttftMs != null ? stats.formatTtft(measured.ttftMs) : null;
            const tps = measured && measured.tps != null ? stats.formatRate(measured.tps) : null;
            const etps = measured && measured.etps != null ? stats.formatRate(measured.etps) : null;
            const total = measured && measured.totalMs != null ? stats.formatDuration(measured.totalMs) : null;
            const anyMetric = ttft != null || tps != null || etps != null || total != null;
            // START rides along with the metrics: a turn with no output yet shows nothing.
            const started = anyMetric && measured.startedMs != null ? I18n.Date(measured.startedMs, "time") : null;
            if (!anyMetric) return null;

            const memoVersion =
                `${ttft ?? ""}|${tps ?? ""}|${etps ?? ""}|${total ?? ""}|${started ?? ""}|` +
                `${measured.streaming ? "running" : "done"}`;
            return view.Memo(`opencode-ttft:${messageId}`, memoVersion, () => {
                const children = [];
                function separator(key) {
                    if (children.length > 0) children.push(ui.text("·", DOT, { key }));
                }
                if (ttft != null) {
                    children.push(ui.text("TTFT", LABEL, { key: "ttft-label" }));
                    children.push(ui.text(ttft, VALUE, { key: "ttft" }));
                }
                if (tps != null) {
                    separator("dot-tps");
                    children.push(ui.text("TPS", LABEL, { key: "tps-label" }));
                    children.push(ui.text(`${tps} tok/s`, VALUE, { key: "tps" }));
                }
                if (etps != null) {
                    separator("dot-etps");
                    children.push(ui.text("ETPS", LABEL, { key: "etps-label" }));
                    children.push(ui.text(`${etps} tok/s`, VALUE, { key: "etps" }));
                }
                if (total != null) {
                    separator("dot-total");
                    children.push(ui.text("TOTAL", LABEL, { key: "total-label" }));
                    children.push(ui.text(total, VALUE, { key: "total" }));
                }
                if (started != null) {
                    separator("dot-started");
                    children.push(ui.text("START", LABEL, { key: "started-label" }));
                    children.push(ui.text(started, VALUE, { key: "started" }));
                }
                return ui.row(ROW, { help: HELP }, children);
            });
        },
    });
});
