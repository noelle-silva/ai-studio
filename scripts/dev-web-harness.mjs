// 轻量快检档的托管入口：拉起已编译的 Go 侧车与 Vite 开发服务器。
//
// 端口、隔离目录与侧车路径全部由 eucli-inst 通过环境变量注入。
// 侧车就绪帧的真实字段名以 backend-go/main.go 与
// src-tauri/src/backend_sidecar.rs 为准：`type: "ready"`，`ipc.url` 是
// WebSocket 地址；侧车不回报令牌，鉴权令牌就是启动时注入的会话令牌。
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const READY_TIMEOUT_MS = 20000

let backendChild = null
let viteChild = null
let shuttingDown = false

function fail(message) {
  process.stderr.write(`[dev-web-harness] ${message}\n`)
  process.exit(1)
}

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) fail(`缺少环境变量 ${name}`)
  return value
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    // 进程已经退出时 taskkill 会报错，这里无需处理。
  }
}

function shutdown(exitCode, reason = '') {
  if (shuttingDown) return
  shuttingDown = true
  if (reason) process.stderr.write(`[dev-web-harness] ${reason}\n`)
  killTree(viteChild)
  killTree(backendChild)
  process.exit(exitCode)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

function waitForSidecarReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => settle(new Error(`等待侧车 ready 帧超时（${timeoutMs}ms）`)), timeoutMs)

    function settle(error, ready) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      if (error) reject(error)
      else resolve(ready)
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (!line) continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          process.stdout.write(`[sidecar] ${line}\n`)
          continue
        }
        if (frame?.type !== 'ready') {
          process.stdout.write(`[sidecar] ${line}\n`)
          continue
        }
        const url = String(frame?.ipc?.url || '').trim()
        if (!url.startsWith('ws://127.0.0.1:')) {
          settle(new Error(`侧车 ready 帧的 ipc.url 不合法：${url || '(空)'}`))
          return
        }
        settle(null, { url })
      }
    }

    function onExit(code, signal) {
      settle(new Error(`侧车在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`))
    }

    child.stdout.on('data', onData)
    child.once('exit', onExit)
  })
}

function startBackend({ backendExe, dataDir, sessionToken }) {
  const child = spawn(backendExe, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      FW_APP_SESSION_TOKEN: sessionToken,
      FW_APP_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.on('error', error => shutdown(1, `侧车启动失败：${error.message}`))
  child.on('exit', (code, signal) => {
    if (!shuttingDown) shutdown(1, `侧车意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
  })
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  return child
}

function startVite({ sessionToken, backendUrl, dataDir, webPort }) {
  const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!fs.existsSync(viteBin)) fail(`缺少 Vite：${viteBin}（请先安装依赖）`)

  const child = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AI_STUDIO_DEV_BACKEND_URL: backendUrl,
      AI_STUDIO_DEV_BACKEND_TOKEN: sessionToken,
      AI_STUDIO_DEV_DATA_DIR: dataDir,
    },
    stdio: 'inherit',
    windowsHide: true,
  })
  child.on('error', error => shutdown(1, `Vite 启动失败：${error.message}`))
  child.on('exit', (code, signal) => {
    if (!shuttingDown) shutdown(code && code > 0 ? code : 1, `Vite 意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
  })
  return child
}

async function main() {
  const webPort = Number(requiredEnv('AI_STUDIO_HARNESS_WEB_PORT'))
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
    fail(`AI_STUDIO_HARNESS_WEB_PORT 不合法：${process.env.AI_STUDIO_HARNESS_WEB_PORT}`)
  }
  const dataDir = path.resolve(requiredEnv('AI_STUDIO_HARNESS_DATA_DIR'))
  const tempDir = path.resolve(requiredEnv('AI_STUDIO_HARNESS_TEMP_DIR'))
  const backendExeRaw = requiredEnv('AI_STUDIO_HARNESS_BACKEND_EXE')
  const backendExe = path.isAbsolute(backendExeRaw) ? backendExeRaw : path.resolve(repoRoot, backendExeRaw)
  if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
    fail(`侧车二进制不存在：${backendExe}`)
  }

  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const sessionToken = randomBytes(32).toString('hex')

  backendChild = startBackend({ backendExe, dataDir, sessionToken })
  const { url: backendUrl } = await waitForSidecarReady(backendChild, READY_TIMEOUT_MS)
  backendChild.stdout.on('data', chunk => process.stdout.write(chunk))

  viteChild = startVite({ sessionToken, backendUrl, dataDir, webPort })
  process.stdout.write(`[dev-web-harness] ready: web=${webPort} temp=${tempDir} sidecar=${backendUrl}\n`)
}

main().catch(error => shutdown(1, String(error?.message || error || '开发服务器托管失败')))
