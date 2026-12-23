# opencode-ttft

An [OpenCode Desktop](https://opencode.ai) GUI plugin that shows latency and throughput under every assistant turn:

```text
TTFT 1.24s · TPS 48.3 tok/s · ETPS 31.2 tok/s · TOTAL 8.7s · START 3:45 PM
```

It lives in the footer slot of each assistant turn (`session.message.footer`) and updates while the turn is still running.

## Metrics

| Label | What it measures | Clock |
| --- | --- | --- |
| **TTFT** | Time to first token — how long the request waited before the first streamed output token. | `time.created` → `time.firstToken` |
| **TPS** | Generation speed: output + reasoning tokens per second while the model is streaming. | `time.firstToken` → `time.streamed` |
| **ETPS** | Effective TPS: output + reasoning tokens divided by the full request duration, including the wait for the first token. | `time.created` → `time.streamed` |
| **TOTAL** | Total Time: wall-clock time for the whole turn, including the first-token wait, streaming, and tool time. | prompt `time.created` → final step `time.completed` |
| **START** | The local time the turn started — your prompt's timestamp, in your locale's clock format (`15:45` or `3:45 PM`). | prompt `time.created` |

Details:

- **TPS** uses the same formula as OpenCode's own `SessionTurn.tokensPerSecond` (the TUI `tok/s` readout and Desktop's debug bar), including its fallbacks for buffered bursts above 3000 tok/s and for hidden/summarized reasoning.
- **ETPS** uses the same token count as TPS over the full request time, so `ETPS <= TPS`. Tool execution between steps is not included.
- **TOTAL** uses OpenCode's own turn duration: the prompt that started the turn to the final assistant step's completion. Because it includes tool time, `TOTAL` can be longer than the duration used for ETPS on multi-step turns.
- The server does not expose a raw provider "first byte" timestamp, so **TTFT** is the time-to-first-byte point it does expose: request dispatch to the first streamed token.
- Multi-step turns aggregate tokens and durations per step before dividing, weighting each step by its own duration.
- While a turn is running, TTFT appears as soon as the first token is streamed; TPS and ETPS fill in as steps finish streaming; TOTAL appears once the final step completes. START shows with the first metric.
- Hover the line to see these definitions as a tooltip.

## Install

Requires OpenCode Desktop with a GUI plugin host of contract **1.14** or newer. Tested on OpenCode Desktop 2.6.4 (contract 1.22) on macOS.

The plugin is plain CommonJS JavaScript with no build step and no privileged capabilities — only UI and read-only access.

### Clone into the plugins folder

```sh
git clone https://github.com/smurfiez/opencode-ttft.git
cd opencode-ttft

# macOS (shared user folder; scanned by both dev and stable builds)
mkdir -p "$HOME/Library/Application Support/rune-opencode/plugins/opencode-ttft"
cp plugin.toml init.js stats.js "$HOME/Library/Application Support/rune-opencode/plugins/opencode-ttft/"
```

Platform plugin folders:

| Platform | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/rune-opencode/plugins/opencode-ttft/` — stable builds also scan `~/Library/Application Support/rune-opencode.stable/plugins/` |
| Windows | `%APPDATA%\rune-opencode\plugins\opencode-ttft\` |
| Linux | `$XDG_DATA_HOME/rune-opencode/plugins/opencode-ttft/` (default `~/.local/share/rune-opencode/plugins/`) |

OpenCode Desktop also scans `~/.config/opencode/plugins/` (or `$OPENCODE_CONFIG_DIR/plugins/`) on every platform.

Then:

1. **Fully quit** OpenCode Desktop and reopen it. On macOS press ⌘Q — closing the window does not quit the process. Release builds scan plugin folders at startup and do not hot-add new folders.
2. Approve **“Enable plugin ‘TTFT & tok/s’?”** on first run. If no prompt appears, open **Settings → Extensions → Plugins**.
3. Open a session with an assistant reply.

### Package install

The repository is also laid out as an npm-compatible plugin package (`package.json` exports `./gui-experimental` → `plugin.toml`), so it can be installed as a package plugin:

```sh
opencode plugin add github:smurfiez/opencode-ttft
```

Or point a local checkout at it in `~/.config/opencode/opencode.json(c)`:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-ttft"]
}
```

Restart OpenCode Desktop and approve the plugin when asked.

## Develop

No dependencies; Node 18+ is enough for the tests.

```sh
npm run check   # syntax-check init.js and stats.js
npm test        # timing math + mock-host slot tests
```

Files:

| File | Purpose |
| --- | --- |
| `plugin.toml` | Desktop plugin manifest (`id = "opencode-ttft"`, contract 1.14) |
| `init.js` | Registers the `session.message.footer` slot, refreshes on `session.step.*` / `session.execution.*` events, renders the row |
| `stats.js` | Turn boundaries, TTFT, TPS and ETPS calculation plus formatting |
| `test/` | Unit tests for the metrics and a mocked Desktop host harness for `init.js` |

On a development build, or any launch with `--plugin-hot`, saving a file reloads the plugin in place. **Settings → Extensions → Plugins** also has **Reload** and a **Plugin Inspector** with logs and errors.

To run a plugin folder without installing it:

```sh
opencode-desktop --plugin-dir /path/to/opencode-ttft
```

## How it works

- `session.message.footer` passes the turn's first assistant message id plus aggregated tokens and a `completed` flag, but not step timings.
- `init.js` reads the session's messages (`GET /api/session/:sessionID/message`, newest-first pages of 200) through `Server.Resource`, which caches them in the host and redraws when answers arrive.
- Each assistant message carries `time.created`, `time.firstToken`, `time.streamed`, `time.completed` and its token usage, which is everything the metrics need.
- Message writes for step timing are durable events (`session.step.started`, `session.step.first-token`, `session.step.streamed`, `session.step.ended`, …); the plugin listens for `session.step.*` and `session.execution.*` to refresh live.

## Limitations

- Raw provider first-byte timing is not exposed by the server; TTFT/TTFB uses the first streamed token.
- ETPS excludes tool execution and other time between steps. It measures model output over the provider-active request windows. TOTAL includes that time.
- Turns older than the newest 6,000 messages are not measured (the footer stays empty for them).
- Desktop only. There is no TUI part in this package.

## License

[MIT](LICENSE)
