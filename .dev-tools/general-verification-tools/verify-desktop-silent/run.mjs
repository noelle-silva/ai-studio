#!/usr/bin/env node
// 完整静默实机档桌面验收原子（verify-desktop-silent）。
//
// 外层：定位桌面应用包，经 eucli-inst 托管静默拉起真实 Tauri 客户端，
//       结束后核验本次租约的进程树彻底回收与 CDP 端口关闭。
// 内层：在租约上下文中通过真机 WebView2 CDP 完成 CDP 就绪、静默窗口、
//       驱动工具接入、Tauri 运行时与真实本地侧车联调、控制台与证据留存。
//
// 只在仓库根运行外层；内层由 eucli-inst 负责以租约环境变量拉起。

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = 'launch/eucli-inst-desktop.toml'
const APP_EXE_NAME = 'ai-studio-app.exe'
const BACKEND_EXE_NAME = 'ai-studio-backend.exe'
const REPORT_MARKER = '__AI_STUDIO_VERIFY_DESKTOP_SILENT_REPORT__ '
const REPORT_FILE = 'verify-desktop-silent.report.json'
const SCREENSHOT_FILE = 'desktop-silent.png'
const TAURI_WINDOW_CLASS = 'Tauri Window'

const CDP_LIST_TIMEOUT_MS = 20000
const SILENT_WINDOW_TIMEOUT_MS = 3000
const RUNTIME_TIMEOUT_MS = 30000
const POLL_INTERVAL_MS = 500
const CLEANUP_GRACE_MS = 5000

// Tao 在 Windows 上会创建不属于用户界面的基础设施窗口，不能算作应用窗口。
const INFRASTRUCTURE_WINDOW_CLASSES = new Set(['Tao Thread Event Target', 'IME', 'MSCTFIME UI'])

class ToolError extends Error {
  constructor(message, exitCode = 1) {
    super(message)
    this.name = 'ToolError'
    this.exitCode = exitCode
  }
}

function log(message) {
  process.stderr.write(`[verify-desktop-silent] ${message}\n`)
}

function sleep(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new ToolError(`缺少必需环境变量 ${name}，请通过 eucli-inst run 托管执行内层。`)
  return value
}

function parsePort(raw, name) {
  const port = Number(String(raw || '').trim())
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolError(`环境变量 ${name} 不是合法端口：${raw}`)
  }
  return port
}

async function fetchJson(url, timeoutMs = 5000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`GET ${url} 返回 HTTP ${response.status}`)
  return response.json()
}

function isAppPageUrl(url) {
  return url.startsWith('http://tauri.localhost') || url.startsWith('http://127.0.0.1')
}

function extractInnerReport(output) {
  const lines = output.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const at = lines[index].indexOf(REPORT_MARKER)
    if (at === -1) continue
    const raw = lines[index].slice(at + REPORT_MARKER.length).trim()
    if (!raw) continue
    try {
      return JSON.parse(raw)
    } catch {
      continue
    }
  }
  return null
}

function parseArgs(argv) {
  const options = { inner: false, buildIfMissing: false, appDir: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
    } else if (arg === '--build-if-missing') {
      options.buildIfMissing = true
    } else if (arg === '--app-dir') {
      const value = argv[index + 1]
      if (!value) throw new ToolError('--app-dir 需要一个目录参数。')
      options.appDir = value
      index += 1
    } else if (arg.startsWith('--app-dir=')) {
      const value = arg.slice('--app-dir='.length)
      if (!value) throw new ToolError('--app-dir 需要一个目录参数。')
      options.appDir = value
    } else {
      throw new ToolError(`未知参数：${arg}\n用法：node ${path.relative(process.cwd(), SCRIPT_PATH)} [--app-dir <dir>] [--build-if-missing]`)
    }
  }
  return options
}

// ---------------------------------------------------------------------------
// 外层：应用包发现与 eucli-inst 托管
// ---------------------------------------------------------------------------

function hasAppPackage(dir) {
  return isDirectory(dir) && isFile(path.join(dir, APP_EXE_NAME)) && isFile(path.join(dir, BACKEND_EXE_NAME))
}

function resolveAppDir(options) {
  if (options.appDir !== null) {
    const dir = path.resolve(process.cwd(), options.appDir)
    if (!hasAppPackage(dir)) {
      throw new ToolError(
        `桌面应用包目录不可用：${dir}\n` +
        `该目录必须同时包含 ${APP_EXE_NAME} 与 ${BACKEND_EXE_NAME}。`
      )
    }
    return dir
  }

  const stablePackage = path.join(REPO_ROOT, 'dist-app', 'v5-windows', 'package')
  const devPackage = path.join(REPO_ROOT, 'dist-app', 'v5-windows-dev', 'package')
  if (hasAppPackage(stablePackage)) return stablePackage
  if (hasAppPackage(devPackage)) return devPackage

  if (options.buildIfMissing) {
    log('未发现桌面应用包，执行 pnpm run build:app:dev ...')
    const built = spawnSync('pnpm', ['run', 'build:app:dev'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
      windowsHide: true,
    })
    if (built.status !== 0) {
      throw new ToolError(`pnpm run build:app:dev 失败（退出码 ${built.status ?? 'null'}）。`)
    }
    if (hasAppPackage(devPackage)) return devPackage
    throw new ToolError(`已执行 pnpm run build:app:dev，但未找到桌面应用包：${devPackage}`)
  }

  throw new ToolError(
    '未找到可用的桌面应用包。\n' +
    '请先执行 pnpm run build:app（正式档）或 pnpm run build:app:dev（开发档），' +
    '或附加 --build-if-missing 让本工具自动构建开发档。\n' +
    `已查找：\n- ${stablePackage}\n- ${devPackage}`
  )
}

function eucliInstCommand() {
  return process.platform === 'win32' ? 'eucli-inst.exe' : 'eucli-inst'
}

async function runOuter(options) {
  const appDir = resolveAppDir(options)
  log(`桌面应用包：${appDir}`)

  const args = [
    'run',
    '--manifest', MANIFEST_PATH,
    '--var', `app_dir=${appDir}`,
    '--',
    process.execPath, SCRIPT_PATH, '--inner',
  ]
  log(`托管命令：${eucliInstCommand()} ${args.join(' ')}`)

  const child = spawn(eucliInstCommand(), args, {
    cwd: REPO_ROOT,
    stdio: ['inherit', 'pipe', 'inherit'],
    windowsHide: true,
  })

  let output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    output += chunk
    process.stdout.write(chunk)
  })

  let exit
  try {
    exit = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
  } catch (error) {
    throw new ToolError(`无法启动 eucli-inst：${error.message}`)
  }

  if (exit.code !== 0) {
    const code = typeof exit.code === 'number' && exit.code > 0 ? exit.code : 1
    throw new ToolError(`eucli-inst 托管运行失败（退出码 ${exit.code ?? 'null'}，信号 ${exit.signal ?? 'null'}）。`, code)
  }

  const report = extractInnerReport(output)
  if (!report) {
    throw new ToolError('eucli-inst 运行结束但未找到内层验收报告标记，无法继续核验进程树与端口。')
  }
  if (!/protect:\s*clean/.test(output)) {
    throw new ToolError('eucli-inst 输出中未出现 protect: clean，零污染保护未通过。')
  }
  if (!report.leaseTempDir || !report.leaseDataDir || !report.cdpPort) {
    throw new ToolError(`内层验收报告缺少 leaseTempDir、leaseDataDir 或 cdpPort：${JSON.stringify(report)}`)
  }

  const residualProcesses = await waitForLeaseProcessesCleared(report.leaseTempDir, report.leaseDataDir)
  if (residualProcesses.length > 0) {
    throw new ToolError(
      '退出后仍有本次租约的残留进程：\n' +
      residualProcesses.map(item => `- pid=${item.pid} name=${item.name} path=${item.path || '(unknown)'}`).join('\n')
    )
  }
  log('进程树清零：0 个本次租约残留进程。')

  const cdpPortOpen = await isTcpPortOpen(report.cdpPort)
  if (cdpPortOpen) {
    throw new ToolError(`CDP 端口 ${report.cdpPort} 在退出后仍可建立 TCP 连接，端口未关闭。`)
  }
  log(`CDP 端口关闭：127.0.0.1:${report.cdpPort} 无法建连。`)

  const summary = {
    ok: true,
    appDir,
    leaseId: report.leaseId || '',
    leaseTempDir: report.leaseTempDir,
    cdpPort: report.cdpPort,
    mainWindowHandle: report.silentWindow ? report.silentWindow.mainWindowHandle : null,
    visibleAppWindowCount: report.silentWindow ? report.silentWindow.visibleAppWindowCount : null,
    driver: report.driver || '',
    protect: 'clean',
    residualProcesses: 0,
    cdpPortClosed: true,
  }
  process.stdout.write(`\n[verify-desktop-silent] 验收通过：${JSON.stringify(summary)}\n`)
}

// ---------------------------------------------------------------------------
// 外层：进程树与端口核验
// ---------------------------------------------------------------------------

const PROCESS_PROBE_SCRIPT = `
$tempRoot = $env:EUCLI_VERIFY_TEMP_DIR
$dataRoot = $env:EUCLI_VERIFY_DATA_DIR
if (-not $tempRoot) { ConvertTo-Json -InputObject @() -Compress; exit 0 }
$appPrefix = $tempRoot.TrimEnd('\\') + '\\app\\'
$items = @(Get-CimInstance Win32_Process | Where-Object {
  ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($appPrefix, [StringComparison]::OrdinalIgnoreCase)) -or
  ($_.CommandLine -and $dataRoot -and $_.CommandLine.IndexOf($dataRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0)
} | ForEach-Object {
  [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name; path = $_.ExecutablePath }
})
ConvertTo-Json -InputObject $items -Compress
`

function queryLeaseProcesses(leaseTempDir, leaseDataDir) {
  if (process.platform !== 'win32') return []
  let stdout
  try {
    stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_PROBE_SCRIPT], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: {
        ...process.env,
        EUCLI_VERIFY_TEMP_DIR: leaseTempDir || '',
        EUCLI_VERIFY_DATA_DIR: leaseDataDir || '',
      },
    })
  } catch (error) {
    throw new ToolError(`查询本次租约进程失败：${error.message}`)
  }
  const raw = stdout.trim()
  if (!raw) return []
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ToolError(`进程查询输出不是合法 JSON：${raw}`)
  }
  return Array.isArray(parsed) ? parsed : [parsed]
}

async function waitForLeaseProcessesCleared(leaseTempDir, leaseDataDir) {
  const deadline = Date.now() + CLEANUP_GRACE_MS
  let residuals = queryLeaseProcesses(leaseTempDir, leaseDataDir)
  while (residuals.length > 0 && Date.now() < deadline) {
    await sleep(500)
    residuals = queryLeaseProcesses(leaseTempDir, leaseDataDir)
  }
  return residuals
}

function isTcpPortOpen(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = open => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(1500)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

// ---------------------------------------------------------------------------
// 内层：环境与 CDP
// ---------------------------------------------------------------------------

function readInnerEnv() {
  return {
    cdpPort: parsePort(process.env.EUCLI_INST_PORT_CDP, 'EUCLI_INST_PORT_CDP'),
    dataDir: requiredEnv('EUCLI_INST_DATA_DIR'),
    tempDir: requiredEnv('EUCLI_INST_TEMP_DIR'),
    evidenceDir: requiredEnv('EUCLI_INST_EVIDENCE_DIR'),
    leaseId: String(process.env.EUCLI_INST_LEASE_ID || '').trim(),
  }
}

async function verifyCdpEndpoint(cdpPort) {
  let version
  try {
    version = await fetchJson(`http://127.0.0.1:${cdpPort}/json/version`)
  } catch (error) {
    throw new ToolError(`无法读取 CDP /json/version：${error.message}`)
  }
  const browser = String(version.Browser || '').trim()
  const webSocketDebuggerUrl = String(version.webSocketDebuggerUrl || '').trim()
  if (!browser || !webSocketDebuggerUrl) {
    throw new ToolError(`CDP /json/version 缺少 Browser 或 webSocketDebuggerUrl：${JSON.stringify(version)}`)
  }

  const deadline = Date.now() + CDP_LIST_TIMEOUT_MS
  let targets = []
  let pageTarget = null
  let lastListError = null
  while (Date.now() <= deadline) {
    try {
      const listed = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`)
      lastListError = null
      targets = Array.isArray(listed) ? listed : []
      pageTarget = targets.find(target => target && target.type === 'page' && isAppPageUrl(String(target.url || ''))) || null
      if (pageTarget) break
    } catch (error) {
      lastListError = error
    }
    await sleep(250)
  }
  if (!pageTarget) {
    throw new ToolError(
      `${CDP_LIST_TIMEOUT_MS / 1000} 秒内未找到类型为 page 且指向应用源的 CDP 目标。` +
      `当前目标：${JSON.stringify(targets.map(target => ({ type: target.type, url: target.url })))}` +
      `；最后错误：${lastListError ? lastListError.message : '(无)'}`
    )
  }

  return {
    browser,
    webSocketDebuggerUrl,
    pageTarget: {
      id: String(pageTarget.id || ''),
      title: String(pageTarget.title || ''),
      url: String(pageTarget.url || ''),
    },
    targets: targets.map(target => ({ type: target.type, url: target.url })),
  }
}

// ---------------------------------------------------------------------------
// 内层：静默隐藏窗口硬验收
// ---------------------------------------------------------------------------

const WINDOW_PROBE_SCRIPT = `
$tempRoot = $env:EUCLI_VERIFY_TEMP_DIR
if (-not $tempRoot) { Write-Output '{"found":false,"error":"missing temp dir"}'; exit 0 }
$appPrefix = $tempRoot.TrimEnd('\\') + '\\app\\'
$proc = Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq 'ai-studio-app.exe' -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appPrefix, [StringComparison]::OrdinalIgnoreCase)
} | Select-Object -First 1
if ($null -eq $proc) { Write-Output '{"found":false,"alive":false}'; exit 0 }
$process = Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue
if (-not $process) { Write-Output '{"found":false,"alive":false,"exited":true}'; exit 0 }
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AiStudioWindowProbe {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);
  public static string[] Describe(uint pid) {
    var rows = new List<string>();
    EnumWindows((hWnd, lParam) => {
      uint windowPid;
      GetWindowThreadProcessId(hWnd, out windowPid);
      if (windowPid == pid) {
        var name = new StringBuilder(256);
        GetClassName(hWnd, name, 256);
        rows.Add(hWnd.ToInt64() + "|" + IsWindowVisible(hWnd) + "|" + GetWindowTextLength(hWnd) + "|" + name.ToString());
      }
      return true;
    }, IntPtr.Zero);
    return rows.ToArray();
  }
}
"@
$rows = [AiStudioWindowProbe]::Describe([uint32]$proc.ProcessId)
$windows = @()
foreach ($row in $rows) {
  $parts = $row.Split([char]124)
  $windows += [pscustomobject]@{
    handle = [long]$parts[0]
    visible = [bool]::Parse($parts[1])
    titleLength = [int]$parts[2]
    className = $parts[3]
  }
}
$mainHandle = [long]$process.MainWindowHandle
$payload = [pscustomobject]@{
  found = $true
  alive = $true
  pid = [int]$proc.ProcessId
  mainWindowHandle = $mainHandle
  mainWindowHandleZero = ($mainHandle -eq 0)
  windows = $windows
}
ConvertTo-Json -InputObject $payload -Compress -Depth 4
`

function querySilentWindow(tempDir) {
  let stdout
  try {
    stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOW_PROBE_SCRIPT], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, EUCLI_VERIFY_TEMP_DIR: tempDir },
    })
  } catch (error) {
    throw new ToolError(`查询静默窗口失败：${error.message}`)
  }
  try {
    return JSON.parse(stdout.trim())
  } catch {
    throw new ToolError(`静默窗口探针输出不是合法 JSON：${stdout.trim()}`)
  }
}

function decorateSilentWindow(probe) {
  const windows = Array.isArray(probe.windows) ? probe.windows : []
  const visibleWindows = windows.filter(item => item.visible === true)
  const visibleAppWindows = visibleWindows.filter(item => !INFRASTRUCTURE_WINDOW_CLASSES.has(String(item.className || '')))
  const tauriWindows = windows.filter(item => String(item.className || '') === TAURI_WINDOW_CLASS)
  const mainWindow = windows.find(item => item.handle === probe.mainWindowHandle)
  return {
    ...probe,
    windows,
    windowsEnumerable: windows.length > 0,
    visibleWindowCount: visibleWindows.length,
    visibleAppWindowCount: visibleAppWindows.length,
    tauriWindowCount: tauriWindows.length,
    tauriWindowVisible: tauriWindows.some(item => item.visible === true),
    mainWindowClass: mainWindow ? String(mainWindow.className || '') : '',
    mainWindowIsInfrastructure: mainWindow ? INFRASTRUCTURE_WINDOW_CLASSES.has(String(mainWindow.className || '')) : false,
  }
}

async function verifySilentWindow(tempDir) {
  if (process.platform !== 'win32') {
    throw new ToolError('静默隐藏窗口硬验收目前只支持 Windows。')
  }
  const startedAt = Date.now()
  let probe = decorateSilentWindow(querySilentWindow(tempDir))
  // 同桌面下窗口可能略晚于 CDP 就绪登记；跨桌面运行时窗口不可枚举，
  // 此时以 Get-Process 的 MainWindowHandle 作为权威信号。
  while (
    (!probe.found || !probe.alive || (probe.windows.length === 0 && probe.mainWindowHandleZero)) &&
    Date.now() - startedAt < SILENT_WINDOW_TIMEOUT_MS
  ) {
    await sleep(POLL_INTERVAL_MS)
    probe = decorateSilentWindow(querySilentWindow(tempDir))
  }
  probe.probeWaitMs = Date.now() - startedAt
  if (!probe.found || !probe.alive) {
    throw new ToolError(`未找到运行中的 ${APP_EXE_NAME} 进程（应位于 ${path.join(tempDir, 'app')}）：${JSON.stringify(probe)}`)
  }
  if (probe.visibleAppWindowCount > 0 || probe.tauriWindowVisible) {
    throw new ToolError(`检测到可见应用窗口，静默隐藏未生效：${JSON.stringify(probe)}`)
  }
  if (!probe.mainWindowHandleZero && !probe.mainWindowIsInfrastructure) {
    throw new ToolError(
      `MainWindowHandle=${probe.mainWindowHandle} 指向非基础设施窗口（class=${probe.mainWindowClass || 'unknown'}），` +
      `静默隐藏状态不成立：${JSON.stringify(probe)}`
    )
  }
  return probe
}

// ---------------------------------------------------------------------------
// 内层：浏览器驱动工具
// ---------------------------------------------------------------------------

function quoteWindowsArg(value) {
  const text = String(value)
  if (text && !/[\s"&|<>^()]/.test(text)) return text
  return `"${text.replace(/"/g, '\\"')}"`
}

function runCli(command, args, options = {}) {
  const { cwd, timeout = 30000, env } = options
  // Windows 上 cmd.exe 需要自行处理引号：先拼接成单条命令再交给 shell，
  // 避免向 shell 传递参数数组触发 Node 的 DEP0190 警告。
  const result = process.platform === 'win32'
    ? spawnSync([command, ...args].map(quoteWindowsArg).join(' '), {
      cwd,
      timeout,
      encoding: 'utf8',
      windowsHide: true,
      shell: true,
      env: env || process.env,
    })
    : spawnSync(command, args, {
      cwd,
      timeout,
      encoding: 'utf8',
      windowsHide: true,
      env: env || process.env,
    })
  const stdout = result.stdout || ''
  const stderr = result.stderr || ''
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout,
    stderr,
    combined: `${stdout}${stderr}`.trim(),
  }
}

function parsePlaywrightJson(result, label) {
  if (result.status !== 0) {
    throw new Error(`${label} 失败（status=${result.status ?? 'null'}）：${result.combined || '(no output)'}`)
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`${label} 输出不是 JSON：${result.stdout.slice(0, 500)}`)
  }
}

function createPlaywrightDriver(cdpPort, evidenceDir, sessionName) {
  const run = (args, timeout) => runCli('playwright-cli', args, { cwd: evidenceDir, timeout })
  let attached = false

  return {
    name: 'playwright-cli',
    session: sessionName,
    async attach() {
      const first = run([`-s=${sessionName}`, 'attach', '--cdp', `http://127.0.0.1:${cdpPort}`])
      if (first.status === 0) {
        attached = true
        return
      }
      // 会话残留时先分离再重试一次，避免旧会话名阻塞本次租约。
      run([`-s=${sessionName}`, 'detach'], 15000)
      const second = run([`-s=${sessionName}`, 'attach', '--cdp', `http://127.0.0.1:${cdpPort}`])
      if (second.status !== 0) {
        throw new Error(`playwright-cli attach 失败：${second.combined || first.combined}`)
      }
      attached = true
    },
    async evaluate(source) {
      const payload = parsePlaywrightJson(run([`-s=${sessionName}`, 'eval', source, '--json']), 'playwright-cli eval')
      const raw = payload.result
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw)
        } catch {
          return raw
        }
      }
      return raw
    },
    async consoleErrors() {
      const payload = parsePlaywrightJson(run([`-s=${sessionName}`, 'console', 'error', '--json']), 'playwright-cli console')
      const text = String(payload.result || '').trim()
      const match = text.match(/Errors:\s*(\d+)/)
      if (match && Number(match[1]) === 0) return []
      if (/Total messages:\s*0\b/.test(text)) return []
      return text ? [text] : []
    },
    async screenshot(filePath) {
      const result = run([`-s=${sessionName}`, 'screenshot', `--filename=${filePath}`], 30000)
      if (result.status !== 0) {
        throw new Error(`playwright-cli screenshot 失败：${result.combined || '(no output)'}`)
      }
    },
    async dispose() {
      if (!attached) return
      attached = false
      const result = run([`-s=${sessionName}`, 'detach'], 15000)
      if (result.status !== 0) {
        log(`playwright-cli detach 未成功（会话 ${sessionName}）：${result.combined}`)
      }
    },
  }
}

function createChromeDevtoolsDriver(cdpPort, evidenceDir, sessionId) {
  const browserUrl = `http://127.0.0.1:${cdpPort}`
  const probeFile = path.join(evidenceDir, '.chrome-devtools-probe.json')
  const run = (args, timeout) => runCli('chrome-devtools', [...args, '--sessionId', sessionId], { cwd: evidenceDir, timeout })
  let pageId = null
  let started = false

  function runJson(args, label) {
    const result = run(args, 60000)
    if (result.status !== 0) {
      throw new Error(`${label} 失败（status=${result.status ?? 'null'}）：${result.combined || '(no output)'}`)
    }
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw new Error(`${label} 输出不是 JSON：${result.stdout.slice(0, 500)}`)
    }
  }

  return {
    name: 'chrome-devtools',
    async attach() {
      const startedResult = run(['start', '--browserUrl', browserUrl], 60000)
      started = true
      if (startedResult.status !== 0) {
        throw new Error(`chrome-devtools start 失败：${startedResult.combined || '(no output)'}`)
      }
      const listed = runJson(['list_pages', '--output-format', 'json'], 'chrome-devtools list_pages')
      const pages = Array.isArray(listed.pages) ? listed.pages : []
      const page = pages.find(item => item && isAppPageUrl(String(item.url || '')))
      if (!page) {
        throw new Error(`chrome-devtools 未找到应用页面目标：${JSON.stringify(pages.map(item => item.url))}`)
      }
      pageId = page.id
    },
    async evaluate(source) {
      try {
        fs.rmSync(probeFile, { force: true })
      } catch {
        // 探针文件不存在时无需处理。
      }
      run(['evaluate_script', source, '--pageId', String(pageId), '--filePath', probeFile, '--waitForStableDom=false'], 60000)
      if (!isFile(probeFile)) throw new Error('chrome-devtools evaluate_script 未生成结果文件。')
      const raw = fs.readFileSync(probeFile, 'utf8')
      fs.rmSync(probeFile, { force: true })
      try {
        return JSON.parse(raw)
      } catch {
        return raw
      }
    },
    async consoleErrors() {
      const listed = runJson(['list_console_messages', String(pageId), '--types', 'error', '--output-format', 'json'], 'chrome-devtools list_console_messages')
      const messages = Array.isArray(listed.consoleMessages) ? listed.consoleMessages : []
      return messages.filter(item => item && String(item.type || '') === 'error').map(item => String(item.text || item.message || JSON.stringify(item)))
    },
    async screenshot(filePath) {
      const result = run(['take_screenshot', String(pageId), '--filePath', filePath], 30000)
      if (result.status !== 0) {
        throw new Error(`chrome-devtools take_screenshot 失败：${result.combined || '(no output)'}`)
      }
    },
    async dispose() {
      if (!started) return
      started = false
      const result = run(['stop'], 30000)
      if (result.status !== 0) {
        log(`chrome-devtools stop 未成功：${result.combined}`)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 内层：真机运行时断言
// ---------------------------------------------------------------------------

// 驱动工具经 cmd.exe 传参，探针函数必须保持单行且不含 shell 元字符。
const INSTALL_ERROR_LISTENER_FN = "() => { window.__aiStudioVerifyDesktopErrors = []; window.addEventListener('error', event => { window.__aiStudioVerifyDesktopErrors.push(String(event.message ? event.message : 'error')) }); window.addEventListener('unhandledrejection', event => { const reason = event.reason; const message = reason ? (reason.message ? reason.message : String(reason)) : 'unhandledrejection'; window.__aiStudioVerifyDesktopErrors.push(message) }); return true }"

const PROBE_DOM_FN = "() => { const boot = document.querySelector('.bootFallback'); const root = document.querySelector('#ai-studio-chat-root'); const composer = document.querySelector('#ai-studio-chat-root textarea'); const text = document.body ? String(document.body.textContent || '') : ''; return { tauriInternals: typeof window.__TAURI_INTERNALS__, bootFallback: !!boot, chatRoot: !!root, composer: !!composer, composerPlaceholder: composer ? String(composer.getAttribute('placeholder') || '') : '', controllerType: typeof window.__aiStudioController, defaultRoleVisible: text.indexOf('默认角色') !== -1, emptyChatVisible: text.indexOf('还没有消息') !== -1, href: String(location.href) } }"

const READ_UNCAUGHT_ERRORS_FN = "() => { const list = window.__aiStudioVerifyDesktopErrors; return Array.isArray(list) ? list.slice(0, 20) : null }"

function readExpectedClientVersion(tempDir) {
  // 优先读取被测运行副本自带的 fw-app.json，保证版本断言针对实际桌面应用包。
  const candidates = [
    path.join(tempDir, 'app', 'fw-app.json'),
    path.join(REPO_ROOT, 'src-tauri', 'tauri.conf.json'),
    path.join(REPO_ROOT, 'package.json'),
  ]
  const failures = []
  for (const file of candidates) {
    try {
      const version = String(JSON.parse(fs.readFileSync(file, 'utf8')).version || '').trim()
      if (version) return version
      failures.push(`${file} 缺少 version`)
    } catch (error) {
      failures.push(`${file}：${error.message}`)
    }
  }
  throw new ToolError(`无法确定被测桌面应用的客户端版本：\n${failures.join('\n')}`)
}

function domReady(probe) {
  if (!probe || probe.tauriInternals !== 'object') return false
  if (probe.bootFallback) return false
  if (!probe.chatRoot || !probe.composer) return false
  if (!String(probe.composerPlaceholder || '').includes('输入消息')) return false
  if (probe.controllerType !== 'object') return false
  if (!probe.defaultRoleVisible || !probe.emptyChatVisible) return false
  return true
}

async function waitForRuntime(driver) {
  const deadline = Date.now() + RUNTIME_TIMEOUT_MS
  let lastProbe = null
  let lastError = null
  while (Date.now() <= deadline) {
    try {
      lastProbe = await driver.evaluate(PROBE_DOM_FN)
      lastError = null
      if (domReady(lastProbe)) return lastProbe
    } catch (error) {
      lastError = error
    }
    await sleep(POLL_INTERVAL_MS)
  }
  throw new ToolError(
    `${RUNTIME_TIMEOUT_MS / 1000} 秒内未达到真机 Tauri 运行时断言条件。\n` +
    `最后探针：${JSON.stringify(lastProbe)}\n` +
    `最后错误：${lastError ? lastError.message : '(无)'}`
  )
}

function verifyRuntimeProbe(probe) {
  if (!probe || probe.tauriInternals !== 'object') {
    throw new ToolError(`window.__TAURI_INTERNALS__ 类型不是 object：${JSON.stringify(probe)}`)
  }
  if (probe.bootFallback) {
    throw new ToolError(`主界面仍停留在启动兜底页：${JSON.stringify(probe)}`)
  }
  if (!probe.chatRoot || !probe.composer) {
    throw new ToolError(`真实对话工作区未渲染完成：${JSON.stringify(probe)}`)
  }
  if (!String(probe.composerPlaceholder || '').includes('输入消息')) {
    throw new ToolError(`未找到真实消息输入区：${JSON.stringify(probe.composerPlaceholder)}`)
  }
  if (probe.controllerType !== 'object') {
    throw new ToolError(`控制器未注册到页面：${JSON.stringify(probe.controllerType)}`)
  }
  if (!probe.defaultRoleVisible || !probe.emptyChatVisible) {
    throw new ToolError(`侧车数据未完成渲染（缺少默认角色或空会话提示）：${JSON.stringify(probe)}`)
  }
}

// ---------------------------------------------------------------------------
// 内层：隔离数据目录核验
// ---------------------------------------------------------------------------

const WEBVIEW_PROBE_SCRIPT = `
$expectedDir = $env:EUCLI_VERIFY_WEBVIEW_DIR
$poisonDir = $env:EUCLI_VERIFY_POISON_WEBVIEW_DIR
$expected = @()
$poisoned = @()
Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine
} | ForEach-Object {
  $item = [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name }
  if ($expectedDir -and $_.CommandLine.IndexOf($expectedDir, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
    $expected += $item
  }
  if ($poisonDir -and $_.CommandLine.IndexOf($poisonDir, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
    $poisoned += $item
  }
}
ConvertTo-Json -InputObject ([pscustomobject]@{ expected = $expected; poisoned = $poisoned }) -Compress -Depth 3
`

function toProcessArray(value) {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}

function verifyIsolation(dataDir, tempDir) {
  const resolvedDataDir = path.resolve(dataDir)
  const resolvedTempDir = path.resolve(tempDir)
  const expectedWebviewDir = path.join(resolvedDataDir, 'webview2')
  const poisonWebviewDir = path.join(resolvedTempDir, 'poison-webview2-env')

  if (!isDirectory(resolvedDataDir)) {
    throw new ToolError(`租约数据目录不存在：${resolvedDataDir}`)
  }
  if (!isDirectory(expectedWebviewDir)) {
    throw new ToolError(`租约 WebView2 数据目录不存在：${expectedWebviewDir}`)
  }
  if (fs.existsSync(poisonWebviewDir)) {
    throw new ToolError(`检测到外部毒化 WEBVIEW2_USER_DATA_FOLDER 目录被创建，窗口级隔离失效：${poisonWebviewDir}`)
  }
  if (process.platform !== 'win32') {
    return {
      dataDir: resolvedDataDir,
      expectedWebviewDir,
      poisonWebviewDir,
      poisonWebviewDirCreated: false,
      webviewProcessCount: 0,
      poisonedWebviewProcessCount: 0,
      webviewUserDataUnderLease: false,
    }
  }
  let stdout
  try {
    stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WEBVIEW_PROBE_SCRIPT], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: {
        ...process.env,
        EUCLI_VERIFY_WEBVIEW_DIR: expectedWebviewDir,
        EUCLI_VERIFY_POISON_WEBVIEW_DIR: poisonWebviewDir,
      },
    })
  } catch (error) {
    throw new ToolError(`查询 WebView2 隔离数据目录失败：${error.message}`)
  }
  const raw = stdout.trim()
  let parsed = { expected: [], poisoned: [] }
  if (raw) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ToolError(`WebView2 进程查询输出不是合法 JSON：${raw}`)
    }
  }
  const expected = toProcessArray(parsed.expected)
  const poisoned = toProcessArray(parsed.poisoned)
  if (poisoned.length > 0) {
    throw new ToolError(
      `检测到 msedgewebview2.exe 使用了外部毒化目录（${poisonWebviewDir}），进程：${JSON.stringify(poisoned)}`
    )
  }
  if (expected.length === 0) {
    throw new ToolError(`未找到使用租约 WebView2 数据目录的 msedgewebview2.exe 进程，隔离数据目录未生效：${expectedWebviewDir}`)
  }
  return {
    dataDir: resolvedDataDir,
    expectedWebviewDir,
    poisonWebviewDir,
    poisonWebviewDirCreated: false,
    webviewProcessCount: expected.length,
    poisonedWebviewProcessCount: 0,
    webviewUserDataUnderLease: true,
  }
}

// ---------------------------------------------------------------------------
// 内层：主流程
// ---------------------------------------------------------------------------

function innerSessionName(leaseId) {
  const suffix = leaseId || `p${process.pid}`
  return `ai-studio-desktop-${suffix}`.replace(/[^A-Za-z0-9_.-]/g, '-')
}

async function connectDriver(cdpPort, evidenceDir, leaseId) {
  const sessionName = innerSessionName(leaseId)
  const playwright = createPlaywrightDriver(cdpPort, evidenceDir, sessionName)
  let playwrightAttachError = null
  try {
    await playwright.attach()
    await playwright.evaluate(INSTALL_ERROR_LISTENER_FN)
    return { driver: playwright, fallbackReason: '' }
  } catch (error) {
    playwrightAttachError = error
    await playwright.dispose().catch(() => {})
  }

  log(`playwright-cli 接入真机 WebView2 失败，改用 chrome-devtools：${playwrightAttachError.message}`)
  // chrome-devtools 的 daemon 会话名只接受十六进制与连字符，按本次租约派生唯一值。
  const chromeSessionId = crypto
    .createHash('sha1')
    .update(`${sessionName}-${Date.now()}-${process.pid}`)
    .digest('hex')
    .slice(0, 16)
  const chromeDevtools = createChromeDevtoolsDriver(cdpPort, evidenceDir, chromeSessionId)
  try {
    await chromeDevtools.attach()
    await chromeDevtools.evaluate(INSTALL_ERROR_LISTENER_FN)
    return { driver: chromeDevtools, fallbackReason: playwrightAttachError.message }
  } catch (error) {
    await chromeDevtools.dispose().catch(() => {})
    throw new ToolError(
      `playwright-cli 与 chrome-devtools 均无法接入真机 WebView2。\n` +
      `playwright-cli：${playwrightAttachError.message}\n` +
      `chrome-devtools：${error.message}`
    )
  }
}

async function runInner() {
  const inner = readInnerEnv()
  fs.mkdirSync(inner.evidenceDir, { recursive: true })
  const expectedVersion = readExpectedClientVersion(inner.tempDir)
  const screenshotPath = path.join(inner.evidenceDir, SCREENSHOT_FILE)
  const report = {
    ok: false,
    tool: 'verify-desktop-silent',
    leaseId: inner.leaseId,
    leaseTempDir: inner.tempDir,
    leaseDataDir: inner.dataDir,
    evidenceDir: inner.evidenceDir,
    cdpPort: inner.cdpPort,
    expectedClientVersion: expectedVersion,
    startedAt: new Date().toISOString(),
    checks: [],
  }

  let driver = null
  try {
    const cdp = await verifyCdpEndpoint(inner.cdpPort)
    report.cdp = { browser: cdp.browser, webSocketDebuggerUrl: cdp.webSocketDebuggerUrl, pageTarget: cdp.pageTarget, targets: cdp.targets }
    report.checks.push({ name: 'cdpEndpoint', ok: true, detail: `${cdp.browser} -> ${cdp.pageTarget.url}` })
    log(`CDP 就绪：Browser=${cdp.browser} 页面=${cdp.pageTarget.url}`)

    const silentWindow = await verifySilentWindow(inner.tempDir)
    report.silentWindow = silentWindow
    report.checks.push({
      name: 'silentWindow',
      ok: true,
      detail: `pid=${silentWindow.pid} mainWindowHandle=${silentWindow.mainWindowHandle} visibleAppWindowCount=${silentWindow.visibleAppWindowCount}`,
    })
    log(
      `静默窗口核验：pid=${silentWindow.pid} MainWindowHandle=${silentWindow.mainWindowHandle} ` +
      `可见应用窗口=${silentWindow.visibleAppWindowCount} 可枚举顶级窗口=${silentWindow.windows.length}`
    )

    const connected = await connectDriver(inner.cdpPort, inner.evidenceDir, inner.leaseId)
    driver = connected.driver
    report.driver = driver.name
    report.driverFallbackReason = connected.fallbackReason
    report.checks.push({ name: 'driverAttach', ok: true, detail: driver.name })
    log(`真机驱动接入成功：${driver.name}`)

    const probe = await waitForRuntime(driver)
    verifyRuntimeProbe(probe)
    report.tauriRuntime = {
      internalsType: probe.tauriInternals,
      clientVersion: expectedVersion,
      defaultRoleVisible: probe.defaultRoleVisible,
      emptyChatVisible: probe.emptyChatVisible,
      href: probe.href,
    }
    report.checks.push({
      name: 'tauriRuntime',
      ok: true,
      detail: `__TAURI_INTERNALS__=${probe.tauriInternals} version=${expectedVersion} href=${probe.href}`,
    })
    log(`Tauri 运行时断言通过：版本=${expectedVersion} 页面=${probe.href}`)

    report.isolation = verifyIsolation(inner.dataDir, inner.tempDir)
    report.checks.push({
      name: 'isolation',
      ok: true,
      detail: `WebView2 进程=${report.isolation.webviewProcessCount} 数据目录=${report.isolation.expectedWebviewDir} poison未创建`,
    })
    log(`隔离数据目录核验通过：WebView2 进程数=${report.isolation.webviewProcessCount} 目录=${report.isolation.expectedWebviewDir}`)

    const consoleErrors = await driver.consoleErrors()
    const uncaughtErrors = await driver.evaluate(READ_UNCAUGHT_ERRORS_FN)
    if (!Array.isArray(uncaughtErrors)) {
      throw new ToolError('未捕获错误监听器状态丢失（页面可能已重载），无法确认控制台无错误。')
    }
    if (consoleErrors.length > 0 || uncaughtErrors.length > 0) {
      throw new ToolError(
        `页面控制台存在错误。\nconsole error：${JSON.stringify(consoleErrors)}\n` +
        `未捕获错误：${JSON.stringify(uncaughtErrors)}`
      )
    }
    report.console = { driverErrorCount: 0, uncaughtErrors: [] }
    report.checks.push({ name: 'console', ok: true, detail: '0 errors' })
    log('控制台检查通过：0 个错误。')

    await driver.screenshot(screenshotPath)
    const stat = fs.statSync(screenshotPath)
    if (!stat.isFile() || stat.size <= 1024) {
      throw new ToolError(`截图文件过小：${stat.size} 字节`)
    }
    report.screenshot = { path: screenshotPath, bytes: stat.size }
    report.checks.push({ name: 'screenshot', ok: true, detail: `${stat.size} bytes` })
    log(`截图留存：${screenshotPath}（${stat.size} 字节）`)

    report.ok = true
    report.finishedAt = new Date().toISOString()
    const reportPath = path.join(inner.evidenceDir, REPORT_FILE)
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    return report
  } finally {
    if (driver) {
      try {
        await driver.dispose()
      } catch (error) {
        log(`驱动工具清理失败：${error.message}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) {
    const report = await runInner()
    process.stdout.write(`\n${REPORT_MARKER}${JSON.stringify(report)}\n`)
    return
  }
  await runOuter(options)
}

main().catch(error => {
  const exitCode = error instanceof ToolError ? error.exitCode : 1
  process.stderr.write(`[verify-desktop-silent] 错误：${error && error.message ? error.message : error}\n`)
  process.exitCode = exitCode
})
