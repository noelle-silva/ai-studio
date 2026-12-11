#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import './topics/base.mjs'
import './topics/bulk-conversations.mjs'
import './topics/corrupt-and-legacy.mjs'
import './topics/custom-inject.mjs'
import './topics/workspace-showcase.mjs'
import './presets.mjs'
import { clean } from './engine/lifecycle.mjs'
import { defaultRegistry } from './engine/registry.mjs'
import { DEFAULT_SCALE, DEFAULT_SEED, generate } from './engine/runner.mjs'

const USAGE = `eucli-testdata：ai-studio 测试数据生成器

用法：
  node .dev-tools/eucli-testdata/cli.mjs <子命令> [参数]

子命令：
  generate   生成测试数据
  list       列出已注册的预设与主题
  clean      清理由本工具生成的输出目录
  help       显示本帮助

generate 参数：
  --out <dir>           输出目录（必填）
  --root <dir>          仓库根（默认自动向上定位）
  --preset <name>       预设名称
  --topics <a,b>        主题名称列表（逗号分隔）
  --seed <int>          随机种子（默认 ${DEFAULT_SEED}）
  --scale <int>         生成规模（默认 ${DEFAULT_SCALE}，必须 >= 1）
  --reset               清空并重建本工具生成目录
  --append              在已有生成目录追加批次
  --custom-file <path>  读取自定义规格原文
  --custom-json <json>  直接提供自定义规格原文
  --json                以 JSON 输出结果

list 参数：
  --json                以 JSON 输出结果

clean 参数：
  --out <dir>           输出目录（必填）
  --root <dir>          仓库根（默认自动向上定位）
  --json                以 JSON 输出结果

退出码：0 成功；1 运行失败；2 参数错误。
`

class CliUsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CliUsageError'
  }
}

function requireValue(argv, index, flag) {
  const value = argv[index + 1]
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new CliUsageError(`${flag} 需要一个值`)
  }
  return value
}

function parseInteger(value, flag) {
  if (!/^-?\d+$/u.test(value)) {
    throw new CliUsageError(`${flag} 需要整数，实际为：${value}`)
  }
  const parsed = Number.parseInt(value, 10)
  if (!Number.isSafeInteger(parsed)) {
    throw new CliUsageError(`${flag} 超出安全整数范围：${value}`)
  }
  return parsed
}

function parseTopicList(value) {
  const topics = value.split(',').map((item) => item.trim())
  if (topics.some((item) => item === '')) {
    throw new CliUsageError('--topics 列表不能包含空项')
  }
  return topics
}

function parseGenerateArgs(argv) {
  const options = {
    out: undefined,
    root: undefined,
    preset: undefined,
    topics: undefined,
    seed: DEFAULT_SEED,
    scale: DEFAULT_SCALE,
    reset: false,
    append: false,
    customFile: undefined,
    customJson: undefined,
    json: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') {
      options.out = requireValue(argv, index, arg)
      index += 1
    } else if (arg === '--root') {
      options.root = requireValue(argv, index, arg)
      index += 1
    } else if (arg === '--preset') {
      options.preset = requireValue(argv, index, arg)
      index += 1
    } else if (arg === '--topics') {
      options.topics = parseTopicList(requireValue(argv, index, arg))
      index += 1
    } else if (arg === '--seed') {
      options.seed = parseInteger(requireValue(argv, index, arg), arg)
      index += 1
    } else if (arg === '--scale') {
      options.scale = parseInteger(requireValue(argv, index, arg), arg)
      index += 1
    } else if (arg === '--custom-file') {
      options.customFile = requireValue(argv, index, arg)
      index += 1
    } else if (arg === '--custom-json') {
      options.customJson = requireValue(argv, index, arg)
      index += 1
    } else if (arg === '--reset') {
      options.reset = true
    } else if (arg === '--append') {
      options.append = true
    } else if (arg === '--json') {
      options.json = true
    } else {
      throw new CliUsageError(`未知参数：${arg}`)
    }
  }

  if (options.out === undefined) {
    throw new CliUsageError('generate 需要 --out <dir>')
  }
  if (options.reset && options.append) {
    throw new CliUsageError('--reset 与 --append 不能同时使用')
  }
  if (options.customFile !== undefined && options.customJson !== undefined) {
    throw new CliUsageError('--custom-file 与 --custom-json 不能同时使用')
  }
  if (options.scale < 1) {
    throw new CliUsageError('--scale 必须是大于等于 1 的整数')
  }

  let customSpecRaw = null
  if (options.customFile !== undefined) {
    const filePath = path.resolve(options.customFile)
    if (!fs.existsSync(filePath)) {
      throw new Error(`自定义规格文件不存在：${filePath}`)
    }
    customSpecRaw = fs.readFileSync(filePath, 'utf8')
  } else if (options.customJson !== undefined) {
    customSpecRaw = options.customJson
  }

  return {
    out: options.out,
    root: options.root,
    preset: options.preset,
    topics: options.topics,
    seed: options.seed,
    scale: options.scale,
    mode: options.reset ? 'reset' : options.append ? 'append' : 'fresh',
    customSpecRaw,
    json: options.json,
  }
}

function formatCounts(counts) {
  const entries = Object.entries(counts)
  if (entries.length === 0) return '无'
  return entries
    .map(([topicName, metrics]) => {
      const detail = Object.entries(metrics)
        .map(([metricName, value]) => `${metricName}=${value}`)
        .join(', ')
      return `${topicName}（${detail || '无计数'}）`
    })
    .join('；')
}

function printGenerateResult(result) {
  process.stdout.write(`[eucli-testdata] 生成完成：${result.mode}\n`)
  process.stdout.write(`输出目录：${result.outDir}\n`)
  process.stdout.write(`批次：${result.batchPrefix}（batchIndex=${result.batchIndex}）\n`)
  process.stdout.write(`种子：${result.seed}；规模：${result.scale}\n`)
  process.stdout.write(`预设：${result.preset ?? '无'}\n`)
  process.stdout.write(`主题：${result.topics.join('、')}\n`)
  process.stdout.write(`计数：${formatCounts(result.counts)}\n`)
  for (const note of result.notes) {
    process.stdout.write(`说明：${note}\n`)
  }
  process.stdout.write(`清单：${result.manifestPath}\n`)
}

function runGenerate(argv) {
  const options = parseGenerateArgs(argv)
  const result = generate({
    outDir: options.out,
    root: options.root,
    preset: options.preset,
    topics: options.topics,
    seed: options.seed,
    scale: options.scale,
    mode: options.mode,
    customSpecRaw: options.customSpecRaw,
  })

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    printGenerateResult(result)
  }
  return 0
}

function runList(argv) {
  let json = false
  for (const arg of argv) {
    if (arg === '--json') {
      json = true
    } else {
      throw new CliUsageError(`list 不支持参数：${arg}`)
    }
  }

  const result = {
    ok: true,
    presets: defaultRegistry.listPresets(),
    topics: defaultRegistry.listTopics(),
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }

  process.stdout.write('预设：\n')
  for (const preset of result.presets) {
    process.stdout.write(`  ${preset.name}：${preset.description}\n`)
  }
  process.stdout.write('主题：\n')
  for (const topic of result.topics) {
    process.stdout.write(`  ${topic.name} [${topic.category}]：${topic.description}\n`)
  }
  return 0
}

function runClean(argv) {
  const options = { out: undefined, root: undefined, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') {
      options.out = requireValue(argv, index, arg)
      index += 1
    } else if (arg === '--root') {
      options.root = requireValue(argv, index, arg)
      index += 1
    } else if (arg === '--json') {
      options.json = true
    } else {
      throw new CliUsageError(`clean 不支持参数：${arg}`)
    }
  }
  if (options.out === undefined) {
    throw new CliUsageError('clean 需要 --out <dir>')
  }

  const cleaned = clean({ outDir: options.out, root: options.root })
  // removed 是清理后的可核验事实：目录是否真的从文件系统中消失。
  const result = { ...cleaned, removed: !fs.existsSync(cleaned.outDir) }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(`[eucli-testdata] 已清理：${result.outDir}\n`)
  }
  return 0
}

function main(argv) {
  if (argv.length === 0) {
    process.stderr.write(USAGE)
    return 2
  }

  const [command, ...rest] = argv
  try {
    if (command === 'help' || command === '-h' || command === '--help') {
      process.stdout.write(USAGE)
      return 0
    }
    if (command === 'generate') return runGenerate(rest)
    if (command === 'list') return runList(rest)
    if (command === 'clean') return runClean(rest)
    throw new CliUsageError(`未知子命令：${command}`)
  } catch (error) {
    if (error instanceof CliUsageError) {
      process.stderr.write(`[eucli-testdata] 参数错误：${error.message}\n\n`)
      process.stderr.write(USAGE)
      return 2
    }
    const message = error instanceof Error ? error.message : String(error)
    if (argv.includes('--json')) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`)
    } else {
      process.stderr.write(`[eucli-testdata] 运行失败：${message}\n`)
    }
    return 1
  }
}

process.exitCode = main(process.argv.slice(2))
