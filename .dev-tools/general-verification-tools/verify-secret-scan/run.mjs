#!/usr/bin/env node
// verify-secret-scan：ai-studio 静态密钥扫描原子。
//
// 以仓库根 .gitleaks.toml（继承上游官方默认规则集）为唯一配置，按范围执行：
//   dir    —— 扫描当前工作树文件；
//   staged —— 扫描 git 暂存区变更；
//   git    —— 扫描全量历史提交；
//   all    —— 依次执行 dir → staged → git，任一步失败立即以非 0 退出。
//
// 全部命令强制携带 --config、--no-banner 与 --redact：命中内容在日志中脱敏，
// 绝不把真实凭据二次泄露到验证输出。gitleaks 可执行文件按
// --gitleaks-bin 参数 > GITLEAKS_BIN 环境变量 > PATH 查找的顺序定位，
// 源码不硬编码任何宿主机绝对路径。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-secret-scan/ 上溯 3 级即仓库根。
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')

const IS_WINDOWS = process.platform === 'win32'
export const SCAN_MODES = ['all', 'dir', 'staged', 'git']
const SCAN_STEP_MODES = ['dir', 'staged', 'git']
const CONFIG_FILE_NAME = '.gitleaks.toml'
const APP_MANIFEST_FILE_NAME = 'fw-app.json'

const STEP_LABELS = {
  dir: '工作树文件扫描（gitleaks dir）',
  staged: '暂存区变更扫描（gitleaks git --staged）',
  git: '全量历史扫描（gitleaks git --log-opts=--all）',
}

const SOURCE_LABELS = {
  cli: '--gitleaks-bin 参数',
  env: 'GITLEAKS_BIN 环境变量',
  path: 'PATH 查找',
}

const HELP_TEXT = `用法：node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs [选项]

以仓库根 .gitleaks.toml 为唯一配置执行静态密钥扫描。

选项：
  --root <dir>           目标仓库根（默认：脚本位置上溯 3 级；
                         必须同时存在 ${APP_MANIFEST_FILE_NAME} 与 ${CONFIG_FILE_NAME}）
  --gitleaks-bin <path>  gitleaks 可执行文件路径（缺省依次取
                         GITLEAKS_BIN 环境变量、PATH 中的 gitleaks）
  --mode <mode>          扫描范围：all | dir | staged | git（默认 all）
                         all 依次执行 dir → staged → git
  -h, --help             显示本帮助并以退出码 0 退出
`

class ToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolError'
  }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-secret-scan] ${message}\n`)
}

function section(index, total, title) {
  process.stdout.write(`\n===== [${index}/${total}] ${title} =====\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function pathApiFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function pathDelimiterFor(platform) {
  return platform === 'win32' ? ';' : ':'
}

function defaultFileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function gitleaksCandidateNames(platform) {
  return platform === 'win32'
    ? ['gitleaks.exe', 'gitleaks.cmd', 'gitleaks.bat', 'gitleaks']
    : ['gitleaks']
}

// ---------------------------------------------------------------------------
// 参数解析与定位
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const options = { help: false, root: '', gitleaksBin: '', mode: 'all' }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    if (arg === '--root' || arg === '--gitleaks-bin' || arg === '--mode') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new ToolError(`参数 ${arg} 缺少取值\n${HELP_TEXT}`)
      }
      index += 1
      if (arg === '--root') {
        options.root = value
      } else if (arg === '--gitleaks-bin') {
        options.gitleaksBin = value
      } else {
        if (!SCAN_MODES.includes(value)) {
          throw new ToolError(`未知扫描模式：${value}（可选：${SCAN_MODES.join('、')}）\n${HELP_TEXT}`)
        }
        options.mode = value
      }
      continue
    }
    throw new ToolError(`未知参数：${arg}\n${HELP_TEXT}`)
  }

  return options
}

export function resolveGitleaksBin(options = {}) {
  const {
    cliValue = '',
    env = process.env,
    platform = process.platform,
    fileExists = defaultFileExists,
  } = options

  const explicitValue = String(cliValue || '').trim()
  if (explicitValue) {
    return { bin: explicitValue, source: 'cli' }
  }

  const envValue = String(env.GITLEAKS_BIN || '').trim()
  if (envValue) {
    return { bin: envValue, source: 'env' }
  }

  const pathApi = pathApiFor(platform)
  const delimiter = pathDelimiterFor(platform)
  const pathValue = String(env.PATH || env.Path || env.path || '')
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue
    for (const name of gitleaksCandidateNames(platform)) {
      const candidate = pathApi.join(directory, name)
      if (fileExists(candidate)) {
        return { bin: candidate, source: 'path' }
      }
    }
  }

  throw new ToolError(
    '无法定位 gitleaks 可执行文件：请通过 --gitleaks-bin <path> 指定，' +
    '或设置 GITLEAKS_BIN 环境变量，或将 gitleaks 加入 PATH。'
  )
}

export function assertRepoRoot(root) {
  let stats = null
  try {
    stats = fs.statSync(root)
  } catch {
    stats = null
  }
  if (!stats || !stats.isDirectory()) {
    throw new ToolError(`仓库根不存在或不是目录：${root}`)
  }

  const missing = [APP_MANIFEST_FILE_NAME, CONFIG_FILE_NAME]
    .filter((name) => !fs.existsSync(path.join(root, name)))
  if (missing.length > 0) {
    throw new ToolError(`仓库根缺少必需文件（${missing.join('、')}）：${root}`)
  }
}

// ---------------------------------------------------------------------------
// 命令构建与执行
// ---------------------------------------------------------------------------

export function buildScanArgs(mode, { configPath, root }) {
  const commonArgs = ['--config', configPath, '--no-banner', '--redact']
  if (mode === 'dir') {
    return ['dir', ...commonArgs, root]
  }
  if (mode === 'staged') {
    return ['git', ...commonArgs, '--staged', root]
  }
  if (mode === 'git') {
    return ['git', ...commonArgs, '--log-opts=--all', root]
  }
  throw new ToolError(`未知扫描模式：${mode}（可选：${SCAN_MODES.join('、')}）`)
}

function runScanStep(mode, context) {
  const label = STEP_LABELS[mode]
  const args = buildScanArgs(mode, context)
  const startedAt = Date.now()
  log(`执行「${label}」：${context.bin} ${args.join(' ')}（cwd=${context.root}）`)

  const result = spawnSync(context.bin, args, {
    cwd: context.root,
    stdio: 'inherit',
    windowsHide: true,
    env: process.env,
  })

  const elapsedMs = Date.now() - startedAt
  if (result.error) {
    throw new ToolError(`「${label}」无法执行：${errorText(result.error)}`)
  }
  if (result.status !== 0) {
    throw new ToolError(`「${label}」失败（退出码 ${result.status ?? 'null'}，耗时 ${elapsedMs}ms）`)
  }
  log(`通过「${label}」（耗时 ${elapsedMs}ms）`)
  return elapsedMs
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function main(argv = process.argv.slice(2)) {
  const startedAt = Date.now()
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }

  const root = options.root ? path.resolve(options.root) : REPO_ROOT
  assertRepoRoot(root)
  const resolved = resolveGitleaksBin({ cliValue: options.gitleaksBin })
  const context = {
    bin: resolved.bin,
    configPath: path.join(root, CONFIG_FILE_NAME),
    root,
  }

  log(`仓库根：${root}`)
  log(`gitleaks：${resolved.bin}（来源：${SOURCE_LABELS[resolved.source]}）`)

  const steps = options.mode === 'all' ? SCAN_STEP_MODES : [options.mode]
  const results = []
  steps.forEach((step, index) => {
    section(index + 1, steps.length, STEP_LABELS[step])
    results.push({ step, elapsedMs: runScanStep(step, context) })
  })

  const stepSummary = results.map((result) => `${result.step}=${result.elapsedMs}ms`).join('，')
  log(`PASS：${steps.length}/${steps.length} 项密钥扫描全部通过（${stepSummary}；总耗时 ${Date.now() - startedAt}ms）`)
  return 0
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`[verify-secret-scan] 错误：${errorText(error)}\n`)
    process.exitCode = 1
  }
}
