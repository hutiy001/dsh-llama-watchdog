/**
 * dsh-llama-watchdog — llama.cpp 本地模型守夜人监管插件（宿主侧）。
 *
 * 它自己不托管任何进程：真正的进程由常驻守夜人 watchdog_service.py 负责
 * （AI 会话回合结束时子进程会被回收，长生命周期的事必须交给会话外的进程）。
 * 本插件只做两件事：把守夜人的状态读出来、把意图写进去。
 *
 * 唯一的状态出口是 runtime/heartbeat.json，唯一的控制入口是 runtime/request.json，
 * 唯一可调的压缩参数是 config.json 的 proxy.auto_compact（守夜人每轮热重载 config）。
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'

export const name = 'dsh-llama-watchdog'
export const inject = ['tools', 'commands', 'compaction']

const DEFAULT_SKILL_DIR = 'C:/Users/Administrator/.workbuddy/skills/llama-local-autopilot'
const LOG_TAIL_MAX = 40
const COMPACTION_SAMPLE_MAX = 10
const STOP_WAIT_SEC = 30

function resolvePaths(skillDir) {
  return {
    skillDir,
    config: join(skillDir, 'config.json'),
    request: join(skillDir, 'runtime', 'request.json'),
    heartbeat: join(skillDir, 'runtime', 'heartbeat.json'),
    serviceLog: join(skillDir, 'logs', 'service.log'),
    compactionLog: join(skillDir, 'logs', 'compaction.jsonl'),
  }
}

/** 守夜人自己用 utf-8-sig 读配置，这里保持同一口径，否则 PowerShell 写的 BOM 会让解析失败。 */
async function readJson(path, fallback = null) {
  try {
    const raw = await readFile(path, 'utf8')
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : fallback
  } catch {
    return fallback
  }
}

/** 原子写：先写 .tmp 再 rename，避免守夜人读到半截 JSON。 */
async function writeJsonAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
  await rename(tmp, path)
}

async function tailLines(path, count) {
  try {
    const raw = await readFile(path, 'utf8')
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0)
    return lines.slice(-count)
  } catch {
    return []
  }
}

/** compaction.jsonl 是逐行 JSON；坏行跳过而不是整体失败。 */
async function compactionRecords(path, limit) {
  try {
    const raw = await readFile(path, 'utf8')
    const out = []
    for (const line of raw.split(/\r?\n/)) {
      const text = line.trim()
      if (text.length === 0) continue
      try {
        out.push(JSON.parse(text))
      } catch {
        /* 单行损坏不影响其余记录 */
      }
    }
    return out.slice(-limit)
  } catch {
    return []
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function heartbeatAge(hb) {
  if (!hb || typeof hb.heartbeat_at !== 'number') return null
  return Math.round((Date.now() / 1000 - hb.heartbeat_at) * 10) / 10
}

/** config.json 的 models 段混着 default / *_note 字符串，取值前必须过滤。 */
function modelCatalogue(cfg) {
  const models = (cfg && cfg.models) || {}
  const entries = []
  for (const [key, value] of Object.entries(models)) {
    if (!value || typeof value !== 'object') continue
    entries.push({
      key,
      alias: typeof value.alias === 'string' ? value.alias : null,
      ctx: typeof value.ctx === 'number' ? value.ctx : null,
      vision: Boolean(value.mmproj),
    })
  }
  return { default: models.default ?? null, entries: entries.slice(0, 12) }
}

function compactPolicy(cfg) {
  const ac = (cfg && cfg.proxy && cfg.proxy.auto_compact) || {}
  return {
    enabled: ac.enabled ?? null,
    trigger_ratio: ac.trigger_ratio ?? null,
    reserve_for_reply: ac.reserve_for_reply ?? null,
    keep_recent_messages: ac.keep_recent_messages ?? null,
    block_min_tokens: ac.block_min_tokens ?? null,
    summary_max_tokens: ac.summary_max_tokens ?? null,
    summary_timeout_sec: ac.summary_timeout_sec ?? null,
    max_rounds: ac.max_rounds ?? null,
  }
}

function summarizeCompaction(record) {
  if (!record || typeof record !== 'object') return null
  return {
    ts: record.ts ?? null,
    model: record.model ?? null,
    approx_tokens: record.approx_tokens ?? null,
    trigger_tokens: record.trigger_tokens ?? null,
    after_tokens: record.after_tokens ?? null,
    dropped: record.dropped ?? null,
    rounds: record.rounds ?? null,
    method: record.method ?? null,
    elapsed_sec: record.elapsed_sec ?? null,
    stable_prefix_tokens: record.stable_prefix_tokens ?? null,
  }
}

async function collectStatus(paths) {
  const [cfg, hb, req, compactions] = await Promise.all([
    readJson(paths.config),
    readJson(paths.heartbeat, {}),
    readJson(paths.request, {}),
    compactionRecords(paths.compactionLog, COMPACTION_SAMPLE_MAX),
  ])

  const age = heartbeatAge(hb)
  const alive = Boolean(hb.watchdog_alive) && age !== null && age < 20
  const desired = req.action === 'start' ? req.model_key ?? null : null
  const running = Boolean(hb.running)

  return {
    skill_dir: paths.skillDir,
    watchdog: {
      alive,
      pid: hb.watchdog_pid ?? null,
      heartbeat_age_sec: age,
      idle_timeout_sec: hb.idle_timeout_sec ?? null,
      auto_unload_on_idle: hb.auto_unload_on_idle ?? null,
    },
    server: {
      running,
      healthy: Boolean(hb.healthy),
      verdict: hb.verdict ?? null,
      health_state: hb.health_state ?? null,
      server_pid: hb.server_pid ?? null,
      model_key: hb.model_key ?? null,
      uptime_sec: hb.uptime_sec ?? null,
      idle_remaining_sec: hb.idle_remaining_sec ?? null,
      log_path: hb.log_path ?? null,
    },
    intent: {
      action: req.action ?? null,
      model_key: req.model_key ?? null,
      desired_model: desired,
      model_mismatch: Boolean(running && desired && hb.model_key !== desired),
    },
    ports: {
      proxy: hb.proxy_port ?? null,
      internal: hb.internal_port ?? null,
      base_url: hb.base_url ?? null,
    },
    catalogue: modelCatalogue(cfg),
    compaction: {
      policy: compactPolicy(cfg),
      recent: compactions.map(summarizeCompaction).filter(Boolean).reverse(),
    },
    message: !alive
      ? '守夜人未运行 —— 运行一次 install-watchdog.bat 把它常驻起来'
      : running
        ? desired && hb.model_key !== desired
          ? `意图是 ${desired}，实际跑的是 ${hb.model_key} —— 切换没生效`
          : `模型 ${hb.model_key} 在线`
        : '守夜人在线，本地模型当前未加载（收到推理请求会自动热加载）',
  }
}

/**
 * llama 的守夜循环只负责「该停就停」，唯一会按下启动键的是代理收到推理请求。
 * 所以 start 必须敲一次门，否则 request.json 写满也没人理（2026-10-31 实测）。
 */
async function wakeProxy(baseUrl, modelKey, timeoutMs = 6000) {
  const url = `${String(baseUrl || 'http://127.0.0.1:18080/v1').replace(/\/+$/, '')}/chat/completions`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelKey ?? 'default',
        messages: [{ role: 'user', content: '.' }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return response.ok
  } catch {
    // 客户端超时不算失败：代理在转发之前就已经按下启动键了。
    return false
  }
}

async function waitFor(paths, predicate, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    await sleep(1000)
    const hb = (await readJson(paths.heartbeat, {})) || {}
    if (predicate(hb)) return hb
  }
  return (await readJson(paths.heartbeat, {})) || {}
}

function parseLines(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(LOG_TAIL_MAX, Math.max(1, Math.trunc(n)))
}

export function apply(ctx, config = {}) {
  const skillDir = typeof config.skillDir === 'string' && config.skillDir.length > 0
    ? config.skillDir
    : DEFAULT_SKILL_DIR
  const paths = resolvePaths(skillDir)

  const statusTool = {
    name: 'llama_watchdog_status',
    description:
      '读取 llama.cpp 本地模型守夜人的实时状态：守夜进程是否在心跳、llama-server 是否在跑、'
      + '实际加载的模型与意图是否一致、空闲卸载倒计时、可用模型清单、上下文压缩策略与最近几次压缩记录。'
      + '只读，不改变任何进程。返回一段紧凑 JSON；压缩记录最多 10 条、模型清单最多 12 条。',
    parameters: {
      include_log: {
        type: 'boolean',
        description: '为 true 时附带 logs/service.log 的最后若干行，用于排查最近一次失败原因。',
      },
      log_lines: {
        type: 'integer',
        description: 'include_log 为 true 时返回的日志行数，1–40，默认 15。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
    },
    async execute(args = {}) {
      const status = await collectStatus(paths)
      if (args.include_log === true) {
        status.service_log_tail = await tailLines(paths.serviceLog, parseLines(args.log_lines, 15))
      }
      return JSON.stringify(status, null, 2)
    },
  }

  const controlTool = {
    name: 'llama_watchdog_control',
    description:
      '控制 llama.cpp 本地模型守夜人。action 取值：\n'
      + '- start：请求加载模型（缺省用 config.models.default）。llama 的守卫循环不会主动拉起服务，'
      + '所以本动作在写意图之外还会向代理敲一次最小推理请求去触发热加载；返回时可能仍在加载中。\n'
      + '- stop：请求卸载模型并归还显存，最多等 30 秒确认。\n'
      + '- ping：把空闲卸载倒计时归零，模型不会被卸载。\n'
      + '所有动作都只写 runtime/request.json 或敲一次推理请求，不杀进程、不改配置。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['start', 'stop', 'ping'],
        description: '要执行的动作。',
      },
      model: {
        type: 'string',
        description: 'start 时指定 config.json 里 models 的 key 或该模型的 alias；省略则用 models.default。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
    },
    async execute(args = {}) {
      const action = args.action
      if (action !== 'start' && action !== 'stop' && action !== 'ping') {
        throw new Error(`unknown action ${JSON.stringify(action)}; expected one of start, stop, ping`)
      }
      const cfg = (await readJson(paths.config)) || {}
      const req = (await readJson(paths.request, {})) || {}
      const hb = (await readJson(paths.heartbeat, {})) || {}

      if (action === 'start') {
        const wanted = typeof args.model === 'string' && args.model.trim().length > 0
          ? args.model.trim()
          : cfg.models?.default
        if (!wanted) throw new Error('config.json 未设置 models.default，也没有传 model')
        const catalogue = modelCatalogue(cfg)
        if (!catalogue.entries.some((entry) => entry.key === wanted || entry.alias === wanted)) {
          throw new Error(
            `未知模型 ${JSON.stringify(wanted)}；可选 key：${catalogue.entries.map((e) => e.key).join(', ') || '(无)'}`,
          )
        }
        await writeJsonAtomic(paths.request, {
          ...req,
          action: 'start',
          model_key: wanted,
          last_use: Date.now() / 1000,
        })
        const woke = await wakeProxy(hb.base_url, wanted)
        const after = await waitFor(
          paths,
          (beat) => Boolean(beat.running) && beat.model_key === wanted,
          Math.min(60, Number(cfg.lifecycle?.startup_timeout_sec ?? 300)),
        )
        return JSON.stringify({
          action,
          requested_model: wanted,
          wake_sent: true,
          wake_acknowledged: woke,
          running: Boolean(after.running),
          model_key: after.model_key ?? null,
          note: after.running && after.model_key === wanted
            ? '模型已就绪'
            : '加载仍在进行或未生效；状态里 intent 与 server 不一致时要先 stop 再 start',
        }, null, 2)
      }

      if (action === 'stop') {
        await writeJsonAtomic(paths.request, { ...req, action: 'stopped', last_use: 0, model_key: null })
        if (!hb.running) {
          return JSON.stringify({ action, already_unloaded: true, running: false }, null, 2)
        }
        const after = await waitFor(paths, (beat) => !beat.running, STOP_WAIT_SEC)
        return JSON.stringify({
          action,
          running: Boolean(after.running),
          unloaded: !after.running,
          note: after.running ? `等了 ${STOP_WAIT_SEC}s 仍在卸载，检查 runtime/heartbeat.json` : '模型已卸载，显存已归还',
        }, null, 2)
      }

      if (!hb.running) {
        throw new Error('本地模型当前未加载，先执行 start 再 ping')
      }
      await writeJsonAtomic(paths.request, { ...req, last_use: Date.now() / 1000 })
      return JSON.stringify({
        action,
        running: true,
        idle_timeout_sec: hb.idle_timeout_sec ?? null,
        note: '空闲倒计时已归零',
      }, null, 2)
    },
  }

  const compactTool = {
    name: 'llama_watchdog_compaction',
    description:
      '查看与调整 llama.cpp 守夜人的上下文压缩（proxy.auto_compact）。\n'
      + '- stats：返回压缩策略与最近压缩记录（触发量、压缩后 token、耗时、方法）。\n'
      + '- set：修改 enabled 与/或 trigger_ratio；写入后守夜人下一轮（≤3s）热重载生效，无需重启进程。\n'
      + '注意：真实瓶颈是本地 prefill 只有几十 tok/s，调低触发线并不能减少总耗时，'
      + '盲目下调会让摘要调用再叠一次慢 prefill。stats 会给出实测参考。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['stats', 'set'],
        description: 'stats 只读；set 会改写 config.json 的 proxy.auto_compact。',
      },
      enabled: {
        type: 'boolean',
        description: 'set 时是否启用自动压缩。',
      },
      trigger_ratio: {
        type: 'number',
        description: 'set 时设置触发比例，允许 0.1–0.99；实际生效值通常是 0.9。',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
    },
    async execute(args = {}) {
      const action = args.action
      if (action !== 'stats' && action !== 'set') {
        throw new Error(`unknown action ${JSON.stringify(action)}; expected stats or set`)
      }
      const cfg = (await readJson(paths.config)) || {}
      if (action === 'set') {
        if (args.enabled === undefined && args.trigger_ratio === undefined) {
          throw new Error('set 至少要传 enabled 或 trigger_ratio 之一')
        }
        if (args.trigger_ratio !== undefined) {
          const ratio = Number(args.trigger_ratio)
          if (!Number.isFinite(ratio) || ratio < 0.1 || ratio > 0.99) {
            throw new Error(`trigger_ratio 必须在 0.1–0.99 之间，收到 ${JSON.stringify(args.trigger_ratio)}`)
          }
        }
        const before = compactPolicy(cfg)
        const proxy = cfg.proxy ?? {}
        const autoCompact = proxy.auto_compact ?? {}
        if (args.enabled !== undefined) autoCompact.enabled = Boolean(args.enabled)
        if (args.trigger_ratio !== undefined) autoCompact.trigger_ratio = Number(args.trigger_ratio)
        cfg.proxy = { ...proxy, auto_compact: autoCompact }
        await writeJsonAtomic(paths.config, cfg)
        return JSON.stringify({
          action,
          before,
          after: compactPolicy(cfg),
          note: '已写入 config.json，守夜人下一轮（≤ service_loop_sec）热重载生效',
        }, null, 2)
      }

      const records = await compactionRecords(paths.compactionLog, COMPACTION_SAMPLE_MAX)
      return JSON.stringify({
        action,
        policy: compactPolicy(cfg),
        samples: records.map(summarizeCompaction).filter(Boolean).reverse(),
        note: records.length === 0
          ? '还没有压缩记录：要么上下文没到触发线，要么该模型从未跑到那么长'
          : 'trigger_tokens 是模型实际 ctx 的触发线，approx_tokens 是代理自己的估算',
      }, null, 2)
    },
  }

  /**
   * 会话级压缩：走 DSH 官方压缩引擎（ctx.compaction），不是叫本地模型再写一遍摘要。
   * 守夜人实测：本地生成式摘要在 180s 超时后退化成硬截断，压缩本身耗 540s，
   * 主请求最终 900s 失败 —— 所以会话压缩必须交给宿主引擎。
   */
  const sessionCompactTool = {
    name: 'llama_compact_session',
    description:
      '立即压缩当前会话的早期历史（调用宿主压缩引擎，把旧消息折叠成摘要以腾出上下文窗口）。'
      + '与 llama_watchdog_compaction 不同：后者管的是守夜人代理层对单次请求的压缩策略，'
      + '本工具管的是这个 DSH 会话本身。压缩不可逆，会丢掉被折叠消息的原文。'
      + '返回被折叠的消息条数、释放的 token 数与摘要事件序号；没有可压缩历史时明确报告而不是静默成功。',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
    },
    async execute(_args, exec) {
      const agent = exec?.agent
      if (!agent) throw new Error('llama_compact_session 需要一个所属会话，当前调用没有 agent')
      if (!ctx.compaction) throw new Error('宿主未提供 compaction 服务，无法压缩会话')
      let result
      try {
        result = await ctx.compaction.compactNow(agent, exec.signal)
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : undefined
        if (code === 'busy') throw new Error('压缩未能开始：会话正忙（另一个压缩或维护任务在跑），稍后重试')
        if (code === 'cancelled') throw new Error('压缩已取消')
        if (code === 'changed') throw new Error('压缩中止：期间会话历史发生了变化，重试一次')
        if (code === 'summary') throw new Error(`摘要阶段失败：${error instanceof Error ? error.message : String(error)}`)
        if (code === 'commit') throw new Error(`写入摘要失败：${error instanceof Error ? error.message : String(error)}`)
        if (code === 'persistence') throw new Error(`持久化失败：${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
      if (result === null || result === undefined) {
        return '没有可压缩的历史（会话还太短，或已无可折叠区间）'
      }
      const folded = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0
      const released = typeof result.shadowedTokenCount === 'number' ? result.shadowedTokenCount : null
      return JSON.stringify({
        folded_messages: folded,
        released_tokens: released,
        summary_seq: result.summarySeq ?? null,
        note: folded === 0 ? '本次没有折叠任何消息' : `已把 ${folded} 条历史折叠成一条摘要`,
      }, null, 2)
    },
  }

  ctx.effect(() => ctx.tools.register(statusTool), 'llama-watchdog: status tool')
  ctx.effect(() => ctx.tools.register(controlTool), 'llama-watchdog: control tool')
  ctx.effect(() => ctx.tools.register(compactTool), 'llama-watchdog: compaction policy tool')
  ctx.effect(() => ctx.tools.register(sessionCompactTool), 'llama-watchdog: session compaction tool')

  ctx.effect(
    () => ctx.commands.register({
      name: 'llama',
      description: '查看 llama.cpp 守夜人与本地模型状态（一行摘要）',
      handler: async () => {
        try {
          const status = await collectStatus(paths)
          const parts = [
            status.watchdog.alive ? `守夜人在线(pid ${status.watchdog.pid})` : '守夜人离线',
            status.server.running
              ? `模型 ${status.server.model_key} 在线${status.server.healthy ? '' : '（未就绪）'}`
              : '模型未加载',
          ]
          if (status.server.running && typeof status.server.idle_remaining_sec === 'number') {
            parts.push(`空闲还剩 ${Math.round(status.server.idle_remaining_sec)}s`)
          }
          if (status.intent.model_mismatch) {
            parts.push(`意图 ${status.intent.desired_model} 未生效`)
          }
          const recent = status.compaction.recent[0]
          if (recent && typeof recent.approx_tokens === 'number' && typeof recent.after_tokens === 'number') {
            parts.push(`最近压缩 ${recent.approx_tokens}→${recent.after_tokens} tokens`)
          }
          return { kind: 'success', text: parts.join(' · ') }
        } catch (error) {
          return { kind: 'error', text: `读取 llama 守夜人状态失败：${error instanceof Error ? error.message : String(error)}` }
        }
      },
    }),
    'llama-watchdog: /llama command',
  )
}
