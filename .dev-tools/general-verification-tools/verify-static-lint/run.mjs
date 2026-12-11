#!/usr/bin/env node
// verify-static-lint：ai-studio 三语言统一静态检查原子。
//
// 默认模式依次执行 4 项静态检查：TypeScript 类型检查、ESLint、
// Go 本地侧车 golangci-lint、Rust 桌面外壳 cargo clippy；--rust-test 模式
// 复用同一套零污染保护执行 Rust 单测。任一项失败立即以非 0 退出。
//
// 零工作区污染保护（仅 Rust 阶段需要）：
//   1. 只为缺失且被 .gitignore 忽略的构建产物创建本次运行的最小占位，
//      并在 finally 中删除自建占位；绝不触碰原本已存在的真实构建产物。
//   2. 运行前记录 src-tauri/gen/schemas/*.json 的原始字节，若 tauri-build
//      在编译期间重写，finally 中精确恢复，并删除本次新增的 schema 文件。
//   3. 工作树过深时把 CARGO_TARGET_DIR 指向系统临时目录，规避 Windows
//      260 字符 MAX_PATH 限制；外部已显式设置时一律尊重。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-static-lint/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')

const IS_WINDOWS = process.platform === 'win32'
const BACKEND_GO_DIR = path.join(REPO_ROOT, 'backend-go')
const SCHEMA_DIR = path.join(REPO_ROOT, 'src-tauri', 'gen', 'schemas')
const FRONTEND_DIST_INDEX = path.join(REPO_ROOT, 'dist', 'index.html')
const SIDECAR_STEM = 'ai-studio-backend'
const CARGO_TARGET_DIR_OVERRIDE = path.join(os.tmpdir(), 'ai-studio-cargo-target')
const MAX_INLINE_CARGO_TARGET_PATH = 100

const FRONTEND_INDEX_PLACEHOLDER = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '<head><meta charset="utf-8"><title>ai-studio static-lint placeholder</title></head>',
  '<body></body>',
  '</html>',
  '',
].join('\n')

const SIDECAR_PLACEHOLDER = 'verify-static-lint placeholder for cargo static checks\n'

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
  process.stdout.write(`[verify-static-lint] ${message}\n`)
}

function section(index, total, title) {
  process.stdout.write(`\n===== [${index}/${total}] ${title} =====\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function relativePath(filePath) {
  return path.relative(REPO_ROOT, filePath).split(path.sep).join('/')
}

function runCommand(label, command, args, options = {}) {
  const cwd = options.cwd || REPO_ROOT
  const startedAt = Date.now()
  log(`执行「${label}」：${command} ${args.join(' ')}（cwd=${relativePath(cwd) || '.'}）`)

  // Windows 上 pnpm 等命令是 .cmd shim，统一经 cmd.exe /d /c 解析；
  // 显式传 cmd.exe 而不开 shell 选项，避免 Node 拼接参数的安全告警。
  const result = IS_WINDOWS
    ? spawnSync('cmd.exe', ['/d', '/c', [command, ...args].join(' ')], {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
      env: options.env || process.env,
    })
    : spawnSync(command, args, {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
      env: options.env || process.env,
    })

  const elapsedMs = Date.now() - startedAt
  if (result.error) {
    throw new ToolError(`「${label}」无法执行：${errorText(result.error)}`)
  }
  if (result.status !== 0) {
    throw new ToolError(`「${label}」失败（退出码 ${result.status ?? 'null'}，耗时 ${elapsedMs}ms）`)
  }
  log(`通过「${label}」（耗时 ${elapsedMs}ms）`)
}

// ---------------------------------------------------------------------------
// Rust 阶段：MAX_PATH 规避
// ---------------------------------------------------------------------------

function createCargoEnv() {
  const env = { ...process.env }
  const defaultTargetDir = path.join(REPO_ROOT, 'src-tauri', 'target')
  if (!env.CARGO_TARGET_DIR && defaultTargetDir.length > MAX_INLINE_CARGO_TARGET_PATH) {
    env.CARGO_TARGET_DIR = CARGO_TARGET_DIR_OVERRIDE
    log(
      `工作树过深（${defaultTargetDir.length} > ${MAX_INLINE_CARGO_TARGET_PATH} 字符），` +
      `本次运行 CARGO_TARGET_DIR 改用 ${CARGO_TARGET_DIR_OVERRIDE}`
    )
  }
  return env
}

function resolveHostTargetTriple() {
  const result = spawnSync('rustc', ['-vV'], { encoding: 'utf8', windowsHide: true })
  if (result.error) {
    throw new ToolError(`无法执行 rustc -vV 解析宿主目标三元组：${errorText(result.error)}`)
  }
  if (result.status !== 0) {
    throw new ToolError(`rustc -vV 失败（退出码 ${result.status ?? 'null'}）：${String(result.stderr || '').trim()}`)
  }
  const match = String(result.stdout || '').match(/^host:\s*(\S+)$/m)
  if (!match) {
    throw new ToolError(`rustc -vV 输出缺少 host 行：${String(result.stdout || '').trim()}`)
  }
  return match[1]
}

// ---------------------------------------------------------------------------
// Rust 阶段：受控 schema 快照与恢复
// ---------------------------------------------------------------------------

function snapshotSchemaFiles() {
  const snapshot = new Map()
  if (!fs.existsSync(SCHEMA_DIR)) return snapshot
  for (const name of fs.readdirSync(SCHEMA_DIR)) {
    if (!name.toLowerCase().endsWith('.json')) continue
    snapshot.set(name, fs.readFileSync(path.join(SCHEMA_DIR, name)))
  }
  return snapshot
}

function restoreSchemaFiles(snapshot) {
  if (!fs.existsSync(SCHEMA_DIR)) {
    if (snapshot.size === 0) return []
    return [`受控 schema 目录在运行后被删除：${SCHEMA_DIR}`]
  }

  const failures = []
  for (const [name, originalBytes] of snapshot) {
    const filePath = path.join(SCHEMA_DIR, name)
    let currentBytes = null
    try {
      currentBytes = fs.readFileSync(filePath)
    } catch {
      currentBytes = null
    }
    if (currentBytes && currentBytes.equals(originalBytes)) continue
    try {
      fs.writeFileSync(filePath, originalBytes)
      log(`已恢复受控 schema 原始内容：${relativePath(filePath)}`)
    } catch (error) {
      failures.push(`恢复 ${name} 失败：${errorText(error)}`)
    }
  }

  for (const name of fs.readdirSync(SCHEMA_DIR)) {
    if (!name.toLowerCase().endsWith('.json') || snapshot.has(name)) continue
    const filePath = path.join(SCHEMA_DIR, name)
    try {
      fs.rmSync(filePath, { force: true })
      log(`已删除本次运行新增的受控 schema：${relativePath(filePath)}`)
    } catch (error) {
      failures.push(`删除本次新增的 ${name} 失败：${errorText(error)}`)
    }
  }
  return failures
}

// ---------------------------------------------------------------------------
// Rust 阶段：缺失构建产物的临时占位
// ---------------------------------------------------------------------------

function sidecarPlaceholderPath(hostTriple) {
  const extension = hostTriple.includes('windows') ? '.exe' : ''
  return path.join(REPO_ROOT, 'src-tauri', 'binaries', `${SIDECAR_STEM}-${hostTriple}${extension}`)
}

function createPlaceholderIfMissing(filePath, content, created) {
  if (fs.existsSync(filePath)) return
  const parentDir = path.dirname(filePath)
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true })
    created.directories.push(parentDir)
  }
  fs.writeFileSync(filePath, content)
  created.files.push(filePath)
  log(`已创建本次运行的临时占位：${relativePath(filePath)}`)
}

function cleanupPlaceholders(created) {
  const failures = []
  for (const filePath of created.files) {
    try {
      fs.rmSync(filePath, { force: true })
      log(`已删除本次运行的临时占位：${relativePath(filePath)}`)
    } catch (error) {
      failures.push(`删除临时占位 ${relativePath(filePath)} 失败：${errorText(error)}`)
    }
  }
  for (const dirPath of created.directories) {
    try {
      if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
        fs.rmdirSync(dirPath)
        log(`已删除本次运行创建的临时目录：${relativePath(dirPath)}`)
      }
    } catch (error) {
      failures.push(`删除临时目录 ${relativePath(dirPath)} 失败：${errorText(error)}`)
    }
  }
  return failures
}

function restoreRustWorkspace(snapshot, created) {
  const failures = [...restoreSchemaFiles(snapshot), ...cleanupPlaceholders(created)]
  return failures.length > 0 ? new ToolError(`Rust 零污染保护恢复失败：\n${failures.join('\n')}`) : null
}

function createRustWorkspaceGuard() {
  const snapshot = snapshotSchemaFiles()
  const created = { files: [], directories: [] }
  try {
    createPlaceholderIfMissing(FRONTEND_DIST_INDEX, FRONTEND_INDEX_PLACEHOLDER, created)
    createPlaceholderIfMissing(sidecarPlaceholderPath(resolveHostTargetTriple()), SIDECAR_PLACEHOLDER, created)
  } catch (error) {
    const restoreError = restoreRustWorkspace(snapshot, created)
    if (restoreError) {
      throw new ToolError(`${errorText(error)}\n${errorText(restoreError)}`)
    }
    throw error
  }
  log(`受控 schema 快照已就绪：${snapshot.size} 个文件；结束时会精确恢复`)
  return {
    cargoEnv: createCargoEnv(),
    restore() {
      return restoreRustWorkspace(snapshot, created)
    },
  }
}

// ---------------------------------------------------------------------------
// Rust 阶段：执行 cargo 检查
// ---------------------------------------------------------------------------

function runRustCheck(mode) {
  const label = mode === 'test' ? 'cargo test（Rust 单测）' : 'cargo clippy（--all-targets -- -D warnings）'
  const args = mode === 'test'
    ? ['test', '--manifest-path', 'src-tauri/Cargo.toml']
    : ['clippy', '--manifest-path', 'src-tauri/Cargo.toml', '--all-targets', '--', '-D', 'warnings']

  const guard = createRustWorkspaceGuard()
  let runError = null
  try {
    runCommand(label, 'cargo', args, { env: guard.cargoEnv })
  } catch (error) {
    runError = error
  }

  // try / finally 语义：无论检查成功与否，先恢复工作区，再抛出原始错误。
  const restoreError = guard.restore()
  if (restoreError) {
    if (runError) {
      throw new ToolError(`${errorText(runError)}\n${errorText(restoreError)}`)
    }
    throw restoreError
  }
  if (runError) throw runError
}

// ---------------------------------------------------------------------------
// 静态检查 4 项
// ---------------------------------------------------------------------------

function runStaticChecks() {
  section(1, 4, 'TypeScript 类型检查（tsc --noEmit）')
  runCommand('pnpm run typecheck', 'pnpm', ['run', 'typecheck'])

  section(2, 4, 'TypeScript / React 广义 Lint（ESLint v9：eslint .）')
  runCommand('pnpm run lint', 'pnpm', ['run', 'lint'])

  section(3, 4, 'Go 本地侧车广义 Lint（backend-go：golangci-lint）')
  runCommand(
    'golangci-lint config verify',
    'golangci-lint',
    ['config', 'verify', '--config', '.golangci.yml'],
    { cwd: BACKEND_GO_DIR }
  )
  runCommand(
    'golangci-lint run',
    'golangci-lint',
    ['run', '--config', '.golangci.yml', '--max-issues-per-linter=0', '--max-same-issues=0', './...'],
    { cwd: BACKEND_GO_DIR }
  )

  section(4, 4, 'Rust 桌面外壳广义 Lint（src-tauri：cargo clippy）')
  runRustCheck('clippy')

  log('PASS：4/4 项静态检查全部通过')
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  let mode = 'clippy'
  for (const arg of argv) {
    if (arg === '--rust-test') {
      mode = 'test'
      continue
    }
    throw new ToolError(
      `未知参数：${arg}\n用法：node .dev-tools/general-verification-tools/verify-static-lint/run.mjs [--rust-test]`
    )
  }
  return { mode }
}

function main() {
  const startedAt = Date.now()
  const { mode } = parseArgs(process.argv.slice(2))
  log(`仓库根：${REPO_ROOT}`)

  if (mode === 'test') {
    log('模式：Rust 单测（复用同一 MAX_PATH 与 schema 零污染保护）')
    runRustCheck('test')
    log(`PASS：Rust 单测通过（总耗时 ${Date.now() - startedAt}ms）`)
    return
  }

  runStaticChecks()
  log(`总耗时 ${Date.now() - startedAt}ms`)
}

try {
  main()
} catch (error) {
  process.stderr.write(`[verify-static-lint] 错误：${errorText(error)}\n`)
  process.exitCode = 1
}
