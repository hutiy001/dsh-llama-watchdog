# Llama 守夜人（dsh-llama-watchdog）

在 DeepSeek Harness 里监管 llama.cpp 本地模型守夜人。本插件不托管任何进程——常驻的 `watchdog_service.py` 继续负责那件事。插件把守夜人的实时状态和意图协议暴露成 DSH 工具与一条命令，并额外提供一个会话压缩工具。

## 工具

| 工具 | 作用 |
| --- | --- |
| `llama_watchdog_status` | 读 `runtime/heartbeat.json`、`runtime/request.json` 与最近的 `logs/compaction.jsonl`，合成一份紧凑 JSON：守夜人是否存活、`llama-server.exe` 是否在跑、实际模型与意图是否一致、空闲卸载倒计时、可用模型清单、压缩策略与最近几条压缩记录。只读。 |
| `llama_watchdog_control` | `start` / `stop` / `ping`。`start` 会往 `runtime/request.json` 写 `action=start`，**同时向代理敲一次门**（一条一 token 的 `/v1/chat/completions` 请求）——因为 llama 守夜循环只负责「该停就停」，唯一会按下启动键的是代理收到热加载路径上的推理请求。 |
| `llama_watchdog_compaction` | `stats` 读 `proxy.auto_compact`；`set` 改 `enabled` / `trigger_ratio`（0.1–0.99），写入后守夜人下一轮服务循环（≤3 秒）热重载生效。 |
| `llama_compact_session` | 用宿主压缩引擎把本对话较早的历史折叠成摘要。这一项与守夜人代理层无关，压缩的是 DSH 会话自身。 |

命令 `/llama` 打印一行摘要（守夜人、模型、空闲倒计时、最近一次压缩）。

## 为什么 `start` 要敲门

`watchdog_service.py` 的守夜循环对 `request.json` 只有一个分支：`action != "start"` 且模型在跑，就卸载。**没有启动分支**。只写 start 意图会一直干等——2026-10-31 之前就是这么反复失败的。代理的热加载路径（`/v1/chat/completions`、`/v1/completions`、`/chat/completions`、`/completion`）才是 `ensure_loaded` 的唯一触发器，所以本插件发一条尽可能小的请求，而不是再去执行一份生命周期脚本。

## 为什么压缩触发线留在 0.90

把 `trigger_ratio` 调低看起来能省 prefill 时间，本机实测正相反：调到 0.25 时，一笔 90380 token 的请求触发了压缩，压缩本身耗 540.5 秒，两次摘要各 180 秒超时退化成硬截断，主请求最终 900 秒失败。本机 prefill 只有 38–88 tok/s，等于压缩自调摘要又叠了一次慢 prefill，比不压缩更慢。`set` 允许改；默认值是有实测依据的选择，不是随手填的。

## 安装

`plugin_manager` → `install_bundle` 传本目录绝对路径，或在图形界面里 Plugins → Add plugin。patch 只插入一行，不动其它任何行。`skillDir` 默认 `C:/Users/Administrator/.workbuddy/skills/llama-local-autopilot`，可在 bundle 配置里覆盖。

## 前置条件

守夜人必须已经装好并注册为计划任务 `llama-watchdog`。对着一个裸 `llama-server.exe` 用本插件没有意义。
