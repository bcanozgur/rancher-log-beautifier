# Rancher Log Beautifier

<p align="center"><img src="icons/icon128.png" width="96" alt="Rancher Log Beautifier icon"></p>

A lightweight Chrome extension that makes the **Rancher "View Logs" pane** readable. It turns walls of raw JSON
into structured log lines you can scan: level badges, logger names, highlighted messages, key/value fields,
collapsible stack traces and a pretty-printed JSON inspector.

It works **inside Rancher's own log pane**, so Follow, Clear, Download, Filter and the container picker keep
working as before.

![Error log with stack trace in the beautified log pane](docs/screenshot-error.png)

---

## Features

- **Structured JSON logs.** Spring Boot / Logstash encoder, pino, zap, serilog, ECS and Python JSON loggers are detected automatically.
  - Each line renders as `time (ms) │ LEVEL │ Logger │ message`, with all other fields shown as compact `key=value` pairs below it.
  - Lines are color-coded by level. ERROR and WARN rows get an accent border and a tinted background.
  - Noise fields (`@version`, `level_value`) are hidden, and `thread_name` is moved to the end.
  - 64-bit integer IDs are shown exactly as they appear in the log. No floating-point rounding.
- **Stack traces.** `stack_trace` fields are shown in their own block. Frames from your own code stand out, framework frames (Spring, JDK, Kafka, Netty…) are dimmed, and long traces collapse to the first 8 lines.
- **JSON inspector.** Click **▸** on any line to open the full, syntax-highlighted JSON, with a **Copy** button.

  ![Expanded JSON inspector](docs/screenshot-json.png)
- **logfmt support.** Lines like `level=info msg="..." key=value` get the same structured treatment.
- **Plain-text logs.** Level keywords are colored, `at …` frames are dimmed, and `Caused by:` / exception lines are highlighted. ANSI colors are preserved.
- **Search highlighting.** Terms typed into Rancher's Filter box are highlighted in the beautified view too.
- **Follow-friendly.** The pane stays pinned to the bottom while Follow is on.
- **Light and dark themes.** The extension picks up Rancher's theme automatically.

## Toolbar

The extension adds a few controls next to Rancher's Filter box:

| Control | Description |
|---|---|
| **✨ Pretty** | Turn the beautified view on or off (off shows Rancher's original view) |
| **Fields** | Show or hide the key/value field row (compact mode) |
| **Level** | Focus on a minimum level, e.g. **WARN+**. Lower-level lines are dimmed and folded to a single line |
| **Hidden: N ✕** | Bring back fields you have hidden |

**Shortcuts** (on a field):

- **Alt + Click**: hide that field on every line, e.g. a `kafkaTopic` that repeats everywhere. Persisted across sessions.
- **⌘ / Ctrl + Click**: put that field's value into Rancher's Filter box, e.g. to filter all lines for one `event_id`.

> **Tip:** When Rancher's *Show Timestamps* option is on, JSON lines use the log's own millisecond-precision
> timestamp instead of Rancher's long date string.

## Installation

1. Clone or download this repository.
2. Open `chrome://extensions` in Chrome (or any Chromium-based browser: Edge, Brave, Arc).
3. Turn on **Developer mode** (top-right).
4. Click **Load unpacked** and select the repository folder (the one that contains `manifest.json`).
5. Reload your Rancher tab and open **View Logs** on any pod or deployment.

### Restricting it to your Rancher host

By default the content script runs on URLs that contain `/dashboard/` (the Rancher v2.6+ UI) on any host.
To limit it to your own Rancher instance, edit `matches` in `manifest.json`:

```json
"matches": ["https://rancher.example.com/*"]
```

Then click **Reload** on the extension card in `chrome://extensions`.

## Compatibility

- Rancher Dashboard **v2.6 and later**, including the Vue 3 based v2.10+ UI
- Chrome / Chromium **114+**
- Works with Rancher's virtual-scrolling log list under heavy log volume: no flicker or blank pane while following or scrolling fast

## How it works

Rancher renders each log line as `.logs-container .line > span.time + span.msg` inside a virtual list
(`vue3-virtual-scroll-list`). That list rebuilds row elements whenever the visible range shifts and measures
each row's height **synchronously** at that moment. Formatting rows afterwards (for example from a
`MutationObserver`) would leave the list with stale heights, which causes flicker and blank areas.

To avoid that:

- `content.js` runs in the page's main world at `document_start` and wraps the `innerHTML` setter. When Rancher
  writes a log line into a `.msg` element, the line is formatted **in the same synchronous step**, so the virtual
  list always measures the final height. A `MutationObserver` is kept as a fallback.
- The formatted view is a **sibling** of `.msg`. The original element is hidden with CSS but never modified, so
  when Vue rewrites it the row height doesn't change.
- All formatted output is built with `textContent` and never from untrusted HTML. Parse results and rendered rows are
  cached, so recreating rows while streaming is cheap.
- `bridge.js` runs in the isolated extension world and stores the toolbar settings in `chrome.storage`.

The only permission the extension requests is `storage`. It makes no network requests, and no log data leaves the
page.

## Project structure

```
├── manifest.json            # Manifest V3
├── content.js               # Line detection, parsing and rendering (page world)
├── bridge.js                # Settings bridge to chrome.storage (isolated world)
├── content.css              # Styles (dark and light themes)
├── icons/                   # Extension icons
├── docs/                    # Screenshots
└── test/dashboard/index.html  # Mock of Rancher's log pane for local testing
```

## Local testing

`test/dashboard/index.html` mimics the DOM of Rancher's log pane and streams sample log lines:

```bash
cd test
python3 -m http.server 8765
# with the extension loaded, open http://localhost:8765/dashboard/
```

Add `?static` to the URL to turn off streaming.

## License

MIT
