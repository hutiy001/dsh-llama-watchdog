# dsh-llama-watchdog

Supervise the llama.cpp local-model watchdog from inside DeepSeek Harness. This plugin never owns a process: the long-lived `watchdog_service.py` keeps doing that. It exposes the watchdog's live state and intent protocol as DSH tools and one command, and adds a session-compaction tool.

## Tools

| Tool | What it does |
| --- | --- |
| `llama_watchdog_status` | Reads `runtime/heartbeat.json`, `runtime/request.json` and recent `logs/compaction.jsonl` into one compact JSON: watchdog liveness, whether `llama-server.exe` runs, actual vs intended model, idle-unload countdown, model catalogue, compaction policy and the last few compaction records. Read-only. |
| `llama_watchdog_control` | `start` / `stop` / `ping`. `start` writes `action=start` into `runtime/request.json` **and knocks on the proxy** with a one-token `/v1/chat/completions` request, because the llama watchdog loop only ever shuts things down — the proxy receiving a hotload path request is the only thing that presses launch. |
| `llama_watchdog_compaction` | `stats` reads `proxy.auto_compact`; `set` changes `enabled` / `trigger_ratio` (0.1–0.99) and the watchdog hot-reloads `config.json` within one service loop (≤3 s). |
| `llama_compact_session` | Folds this conversation's older history through the host compaction engine. Unrelated to the watchdog proxy — this shrinks the DSH session itself. |

Command `/llama` prints a one-line summary (watchdog, model, idle countdown, last compaction).

## Why `start` knocks

`watchdog_service.py`'s loop has exactly one branch for `request.json`: if `action != "start"` and a server is running, shut it down. There is no launch branch. A `start` intent on its own would wait forever, which is what happened until 2026-10-31. The proxy's hotload path (`/v1/chat/completions`, `/v1/completions`, `/chat/completions`, `/completion`) is the only trigger for `ensure_loaded`, so this plugin sends the smallest possible request instead of shelling out to a second copy of the lifecycle script.

## Why the compaction trigger ratio stays at 0.90

Lowering `trigger_ratio` looks like it should save prefill time. Measured on this machine it does the opposite: at 0.25 a 90 k-token request triggered compaction that took 540.5 s, two summarisation attempts timed out at 180 s each and degraded to hard truncation, and the main request then failed at 900 s. Prefill here runs 38–88 tok/s, so compaction that re-runs prefill is slower than not compacting. `set` allows the change; the default is defended by evidence, not taste.

## Install

From GitHub:

```
git clone https://github.com/hutiy001/dsh-llama-watchdog.git
```

Then `plugin_manager` → `install_bundle` with the absolute path of the cloned directory, or Plugins → Add plugin in the GUI. The patch inserts one row and touches nothing else. `skillDir` defaults to `C:/Users/Administrator/.workbuddy/skills/llama-local-autopilot` and can be overridden in the bundle config.

Verify offline before installing: `node selftest.mjs` (22 checks, no DSH needed).

## Requirements

The watchdog must already be installed and registered as the `llama-watchdog` scheduled task. Nothing here works against a bare `llama-server.exe`.
