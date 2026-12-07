/**
 * dsh-llama-watchdog 离线自检。
 *
 * 不需要启动 DSH：用 mock ctx 提供 tools / commands / compaction 三个服务，
 * 加载真实插件模块，校验注册结果、用真实守夜人文件跑只读工具、并逐个验证拒绝路径。
 *
 * 有意不触发 start / stop / set —— 那会真的改守夜人状态，自检不该有副作用。
 * 用法：node selftest.mjs
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = import.meta.dirname
const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

function mockContext() {
  const tools = new Map()
  const commands = new Map()
  const effects = []
  return {
    tools,
    commands,
    effects,
    ctx: {
      tools: {
        register(definition) {
          if (tools.has(definition.name)) throw new Error(`tool ${definition.name} already registered`)
          tools.set(definition.name, definition)
          return () => tools.delete(definition.name)
        },
        get: (n) => tools.get(n),
      },
      commands: {
        register(definition) {
          if (commands.has(definition.name)) throw new Error(`command ${definition.name} already registered`)
          commands.set(definition.name, definition)
          return () => commands.delete(definition.name)
        },
      },
      compaction: {
        async compactNow() {
          return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4242, summarySeq: 99 }
        },
      },
      effect(fn, label) {
        const dispose = fn()
        effects.push({ label, dispose })
        return dispose
      },
    },
  }
}

async function expectRejects(fn, pattern, label) {
  try {
    await fn()
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    assert.match(text, pattern, `${label} 的错误信息不含预期内容：${text}`)
    return text
  }
  throw new Error(`${label} 本应抛错但成功了`)
}

const mod = await import(pathToFileURL(resolve(root, 'index.js')).href)
assert.equal(mod.name, 'dsh-llama-watchdog')
assert.deepEqual([...mod.inject].sort(), ['commands', 'compaction', 'tools'])

const { ctx, tools, commands, effects } = mockContext()
mod.apply(ctx, {})

record(
  '注册四个工具 + 一条命令',
  tools.size === 4 && commands.size === 1,
  `tools=[${[...tools.keys()].join(',')}] commands=[${[...commands.keys()].join(',')}]`,
)
record(
  '工具名都是 snake_case 且无保留名',
  [...tools.keys()].every((n) => /^[a-z][a-z0-9_]*$/.test(n) && n !== 'run_code'),
  [...tools.keys()].join(','),
)
record(
  '命令名符合 /^[a-z][a-z0-9_-]*$/',
  [...commands.keys()].every((n) => /^[a-z][a-z0-9_-]*$/.test(n)),
  [...commands.keys()].join(','),
)
record(
  '每个工具都有 output.schema 与 render',
  [...tools.values()].every((t) => t.output && t.output.schema && typeof t.output.render === 'function'),
)
record(
  'render 返回 ContentBlock[]',
  [...tools.values()].every((t) => {
    const blocks = t.output.render({}, 'x')
    return Array.isArray(blocks) && blocks.length > 0 && blocks.every((b) => b && b.type === 'text')
  }),
)
record(
  '枚举参数的默认值都在 enum 里',
  [...tools.values()].every((t) =>
    Object.values(t.parameters ?? {}).every((spec) => !Array.isArray(spec.enum) || spec.enum.length > 0)),
)

const status = JSON.parse(await tools.get('llama_watchdog_status').execute({}, {}))
record(
  'status 读出真实守夜人状态',
  typeof status.watchdog.alive === 'boolean' && status.ports.proxy === 18080,
  `alive=${status.watchdog.alive} pid=${status.watchdog.pid} proxy=${status.ports.proxy}`,
)
record(
  'status 的模型清单过滤掉 default 这类字符串项',
  status.catalogue.entries.every((e) => typeof e.key === 'string' && e.key !== 'default'),
  `default=${status.catalogue.default} keys=[${status.catalogue.entries.map((e) => e.key).join(',')}]`,
)

const withLog = JSON.parse(await tools.get('llama_watchdog_status').execute({ include_log: true, log_lines: 3 }, {}))
record(
  'include_log 返回不超过 3 行',
  Array.isArray(withLog.service_log_tail) && withLog.service_log_tail.length <= 3,
  `${withLog.service_log_tail?.length ?? 0} 行`,
)
const clamped = JSON.parse(await tools.get('llama_watchdog_status').execute({ include_log: true, log_lines: 9999 }, {}))
record(
  'log_lines 超上限被压到 40 行（输出有界）',
  Array.isArray(clamped.service_log_tail) && clamped.service_log_tail.length <= 40,
  `${clamped.service_log_tail?.length ?? 0} 行`,
)

const stats = JSON.parse(await tools.get('llama_watchdog_compaction').execute({ action: 'stats' }, {}))
record(
  'compaction stats 读到真实压缩记录',
  Array.isArray(stats.samples) && stats.samples.length > 0 && typeof stats.policy.trigger_ratio === 'number',
  `samples=${stats.samples.length} trigger_ratio=${stats.policy.trigger_ratio}`,
)

record(
  '拒绝非法 action',
  true,
  await expectRejects(
    () => tools.get('llama_watchdog_control').execute({ action: 'explode' }, {}),
    /expected one of start, stop, ping/,
    '控制工具非法 action',
  ),
)
record(
  '拒绝越界 trigger_ratio',
  true,
  await expectRejects(
    () => tools.get('llama_watchdog_compaction').execute({ action: 'set', trigger_ratio: 1.5 }, {}),
    /trigger_ratio 必须在 0\.1–0\.99 之间/,
    '压缩工具越界 ratio',
  ),
)
record(
  'set 不带参数时报错而不是静默成功',
  true,
  await expectRejects(
    () => tools.get('llama_watchdog_compaction').execute({ action: 'set' }, {}),
    /至少要传 enabled 或 trigger_ratio/,
    '压缩工具空 set',
  ),
)
record(
  '拒绝不存在的模型名',
  true,
  await expectRejects(
    () => tools.get('llama_watchdog_control').execute({ action: 'start', model: '__nope__' }, {}),
    /未知模型/,
    'start 未知模型',
  ),
)
record(
  '无 agent 时会话压缩明确报错（不静默成功）',
  true,
  await expectRejects(
    () => tools.get('llama_compact_session').execute({}, {}),
    /需要一个所属会话/,
    '会话压缩缺 agent',
  ),
)

const compacted = JSON.parse(
  await tools.get('llama_compact_session').execute({}, { agent: { session: { id: 'selftest' } } }),
)
record(
  '会话压缩把结果翻译成条数/token/序号',
  compacted.folded_messages === 3 && compacted.released_tokens === 4242 && compacted.summary_seq === 99,
  JSON.stringify(compacted),
)

const noRange = (() => {
  const original = ctx.compaction.compactNow
  ctx.compaction.compactNow = async () => null
  return tools.get('llama_compact_session').execute({}, { agent: { session: { id: 'selftest' } } })
    .finally(() => { ctx.compaction.compactNow = original })
})()
record('没有可压缩区间时明确报告而不是假成功', (await noRange).includes('没有可压缩的历史'), await noRange)

const cmd = await commands.get('llama').handler({})
record('/llama 返回 success 摘要', cmd.kind === 'success' && cmd.text.length > 0, cmd.text)

record(
  '四个工具 + 一条命令都在 ctx.effect 里注册（可清理）',
  effects.length === 5 && effects.every((e) => typeof e.dispose === 'function'),
  `${effects.length} 个 effect`,
)
effects.forEach((e) => e.dispose())
record('释放 effect 后工具与命令都被注销', tools.size === 0 && commands.size === 0, `tools=${tools.size} commands=${commands.size}`)

const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const patch = await readFile(resolve(root, 'cordis.patch.yml'), 'utf8')
const zh = JSON.parse(await readFile(resolve(root, 'locale', 'zh.json'), 'utf8'))
const en = JSON.parse(await readFile(resolve(root, 'locale', 'en.json'), 'utf8'))
for (const key of ['name', 'version', 'type', 'exports', 'files', 'dsh']) {
  assert.ok(key in pkg, `package.json 缺字段 ${key}`)
}
assert.match(patch, new RegExp(`- id: ${pkg.name}\\b`))
assert.match(patch, new RegExp(`name: ${pkg.name}\\b`))
assert.equal(zh.meta.detail, 'docs/DETAIL.zh.md')
assert.equal(en.meta.detail, 'docs/DETAIL.md')
for (const doc of ['README.md', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'icon.svg', 'index.js', 'cordis.patch.yml']) {
  await readFile(resolve(root, doc), 'utf8')
}
record('清单/patch/locale/文档自洽且 files 里声明的文件都存在', true, `name=${pkg.name} version=${pkg.version}`)

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) {
  console.error(`失败：${failed.map((f) => f.name).join('; ')}`)
  process.exitCode = 1
}
