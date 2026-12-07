# dsh-llama-watchdog — detail

## Boundary

The watchdog (`watchdog_service.py`) owns the `llama-server.exe` process, the proxy port (18080) and the idle-unload policy. This plugin owns nothing; it reads the watchdog's state files and writes its intent file. Killing, launching or reconfiguring the server is out of scope, which is why `stop` is a request rather than a taskkill.

## State files

- `runtime/heartbeat.json` — written by the watchdog loop each round. Keys used: `watchdog_pid`, `watchdog_alive`, `heartbeat_at` (unix seconds, float), `running`, `healthy`, `verdict`, `health_state`, `self_heal_restarts`, `server_pid`, `model_key`, `internal_port`, `proxy_port`, `base_url`, `uptime_sec`, `idle_sec`, `idle_remaining_sec`, `idle_timeout_sec`, `auto_unload_on_idle`, `log_path`.
- `runtime/request.json` — the intent channel. `action: "start"` plus `model_key` asks for that model; anything else asks for unload.
- `logs/compaction.jsonl` — one JSON object per compaction: `trigger_tokens`, `ctx`, `budget`, `reserve`, `model`, `trigger_ratio`, `approx_tokens`, `rounds`, `dropped`, `huge_chunks`, `method`, `after_tokens`, `n_blocks`, `folded_new`, `partial`, `stable_prefix_tokens`, `distilled`, `elapsed_sec`, `ts`.

Reads tolerate a UTF-8 BOM, matching `llama_lifecycle.py`'s `utf-8-sig` open. Writes go to a `.tmp` sibling and are renamed, matching `dump_json`'s atomic replace.

## Liveness

The watchdog counts as alive when `watchdog_alive` is true **and** the heartbeat is under 20 seconds old — the same `WATCHDOG_STALE_SEC` the lifecycle script uses. A stale heartbeat is reported as offline even if the flag still says true, because a crashed loop leaves the flag behind.

## Readiness

Two different questions get two different answers. `running`/`healthy` in the heartbeat describe what the watchdog last observed. The optional `probe_ready` argument additionally fetches `/v1/models`, which the proxy answers without waking the model (`wake_on_models_probe`), so the probe cannot accidentally load 7 GiB.

## Session compaction

`llama_compact_session` calls `ctx.compaction.compactNow(agent, signal)`. It injects `compaction` only — the abstract service, not a concrete engine — so it works whether the host runs `compaction-basic` or another engine. `ManualCompactionError` codes map to distinct messages: `busy` (another compaction or maintenance run holds the session), `cancelled`, `changed` (history moved mid-run, retry), `summary`, `commit`, `persistence`. A `null` result means there was no compactable range, which is reported as such rather than as success.

## Known limits

- No queue: two concurrent `start` calls both write intent and both knock.
- The 30-second `stop` window is generous for llama.cpp but a stacked restart can exceed it; the tool then reports `running: true` with a pointer to the heartbeat rather than claiming success.
- `set` accepts any ratio in 0.1–0.99 but does not validate it against measured throughput. The range exists to catch typos, not to endorse values below 0.9.
