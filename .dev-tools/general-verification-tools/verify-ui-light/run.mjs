#!/usr/bin/env node
// verify-ui-light：ai-studio 轻量档界面自动化验收原子。
//
// 外层模式：准备真实 backend-go 侧车，交给 eucli-inst 托管轻量档实例，
// 运行结束后核验租约回收与留证；内层模式（--inner）运行在租约上下文内，
// 由无头 playwright-cli 驱动真实页面完成主界面的完整交互回环。
//
// 全程零弹窗、零源码工作区污染：临时侧车只落在系统临时目录，
// playwright-cli 的工作目录固定为 EUCLI_INST_EVIDENCE_DIR，退出即回收浏览器会话。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-light/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = path.join(REPO_ROOT, 'launch', 'eucli-inst.toml')

const POLL_INTERVAL_MS = 250
const UI_READY_TIMEOUT_MS = 30000
const PERSIST_TIMEOUT_MS = 10000
const SHORT_STATE_TIMEOUT_MS = 5000
const PLAYWRIGHT_TIMEOUT_MS = 120000
const CLOSE_TIMEOUT_MS = 30000
const DEV_ENDPOINT_TIMEOUT_MS = 10000
const SCREENSHOT_MIN_BYTES = 1024

const VIEWPORT_WIDTH = '1280'
const VIEWPORT_HEIGHT = '800'

const IS_WINDOWS = process.platform === 'win32'

// 仅允许过滤 Emotion 开发构建对 :nth-child 的 SSR 提示；这是样式库的开发期提醒，
// 不是未捕获异常、React 报错或资源加载失败。其余 console error 一律失败。
const EMOTION_SSR_WARNING_PATTERN = /The pseudo class ":nth-child" is potentially unsafe when doing server-side rendering\. Try changing it to ":nth-of-type"\./
const CONSOLE_ERROR_LINE_PATTERN = /^\[ERROR\]/

function isKnownConsoleNoise(line) {
  return EMOTION_SSR_WARNING_PATTERN.test(line)
}

const INSTALL_ERROR_LISTENER_CODE = [
  '() => {',
  'window.__aiStudioVerifyErrors = [];',
  "window.addEventListener('error', function (event) { window.__aiStudioVerifyErrors.push('error: ' + String(event.message)) });",
  "window.addEventListener('unhandledrejection', function (event) { var reason = event.reason; var text = 'unknown'; if (reason) { if (reason.message) { text = reason.message } else { text = String(reason) } } window.__aiStudioVerifyErrors.push('unhandledrejection: ' + text) });",
  'return true',
  '}',
].join(' ')

const READ_ERRORS_CODE = [
  '() => {',
  'var list = window.__aiStudioVerifyErrors;',
  'if (!list) { return { installed: false, items: [] } }',
  'return { installed: true, items: list }',
  '}',
].join(' ')

// 主界面就绪的判据：真实对话工作区已挂载、默认角色与空会话提示已由侧车数据渲染，
// 且不存在启动兜底页。仅等待条件成立，不做盲等。
const MAIN_UI_STATE_CODE = [
  '() => {',
  "var boot = document.querySelector('.bootFallback');",
  "var root = document.querySelector('#ai-studio-chat-root');",
  "var composer = document.querySelector('textarea[placeholder^=\"输入消息\"]');",
  "var toggle = document.querySelector('header input[type=\"checkbox\"]');",
  "var text = document.body ? String(document.body.textContent || '') : '';",
  'return {',
  'hasBootFallback: Boolean(boot),',
  'hasChatRoot: Boolean(root),',
  'hasComposer: Boolean(composer),',
  'hasStreamToggle: Boolean(toggle),',
  'controllerType: typeof window.__aiStudioController,',
  "defaultRoleVisible: text.indexOf('默认角色') >= 0,",
  "emptyChatVisible: text.indexOf('还没有消息') >= 0,",
  'errors: window.__aiStudioVerifyErrors ? window.__aiStudioVerifyErrors.length : -1',
  '}',
  '}',
].join(' ')

const STREAM_TOGGLE_STATE_CODE = [
  '() => {',
  "var toggle = document.querySelector('header input[type=\"checkbox\"]');",
  'if (!toggle) { return { present: false, checked: null, disabled: null } }',
  'return { present: true, checked: Boolean(toggle.checked), disabled: Boolean(toggle.disabled) }',
  '}',
].join(' ')

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-ui-light] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-ui-light] ${message}\n`)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 4000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

async function pollUntil(description, probe, options = {}) {
  const timeoutMs = options.timeoutMs ?? UI_READY_TIMEOUT_MS
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS
  const deadline = Date.now() + timeoutMs
  let lastObservation = null

  while (Date.now() <= deadline) {
    try {
      const observation = await probe()
      lastObservation = observation
      if (observation?.done) return observation.value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(intervalMs)
  }

  throw new Error(`等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`)
}

function recordCheck(checks, name, detail) {
  checks.push({ name, ok: true, detail })
}

function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJsonFile(filePath, description) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new Error(`读取${description}失败（${filePath}）：${errorText(error)}`)
  }
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return IS_WINDOWS ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

// ---------------------------------------------------------------------------
// 外层模式：准备侧车 → eucli-inst 托管 → 租约与留证核验
// ---------------------------------------------------------------------------

async function runOuter(argv) {
  let tempRoot = ''
  try {
    const options = parseOuterArgs(argv)
    const backendExe = prepareBackendExe(options.backendExe, (created) => {
      tempRoot = created
    })
    const managed = await runManagedProbe(backendExe)
    return inspectManagedRun(managed)
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时侧车目录：${tempRoot}`)
    }
  }
}

function parseOuterArgs(argv) {
  let backendExe = ''
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      assert(value && !value.startsWith('--'), '--backend-exe 缺少路径参数')
      backendExe = value
      index += 1
      continue
    }
    if (arg.startsWith('--backend-exe=')) {
      backendExe = arg.slice('--backend-exe='.length)
      continue
    }
    throw new Error(`未知参数：${arg}`)
  }
  return { backendExe }
}

function prepareBackendExe(requestedExe, rememberTempRoot) {
  if (requestedExe) {
    const requestedPath = path.resolve(process.cwd(), requestedExe)
    if (isUsableBackendExe(requestedPath)) {
      log(`使用外部侧车：${requestedPath}`)
      return requestedPath
    }
    warn(`--backend-exe 指向的文件不存在或为空：${requestedPath}，改为现场编译`)
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-studio-ui-light-'))
  rememberTempRoot(tempRoot)
  const exeName = IS_WINDOWS ? 'ai-studio-backend.exe' : 'ai-studio-backend'
  const exePath = path.join(tempRoot, exeName)

  log('现场编译最新 backend-go 侧车到临时目录…')
  const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', exePath, '.'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
  if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
  if (!isUsableBackendExe(exePath)) throw new Error(`go build 未产出有效侧车：${exePath}`)

  log(`侧车编译完成：${exePath}`)
  return exePath
}

function isUsableBackendExe(filePath) {
  try {
    const stat = fs.statSync(filePath)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

function eucliInstCommand() {
  return IS_WINDOWS ? 'eucli-inst.exe' : 'eucli-inst'
}

function runManagedProbe(backendExe) {
  return new Promise((resolve, reject) => {
    const args = ['run', '--manifest', MANIFEST_PATH, '--var', `backend_exe=${backendExe}`, '--', process.execPath, SCRIPT_PATH, '--inner']
    log('托管运行：eucli-inst run（内层探针经租约上下文启动）')

    const child = spawn(eucliInstCommand(), args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let output = ''
    const forward = (stream) => (chunk) => {
      const text = chunk.toString('utf8')
      output += text
      stream.write(text)
    }
    child.stdout.on('data', forward(process.stdout))
    child.stderr.on('data', forward(process.stderr))
    child.once('error', (error) => reject(new Error(`无法启动 eucli-inst：${errorText(error)}`)))
    child.once('close', (code) => resolve({ code: code ?? 1, output }))
  })
}

function inspectManagedRun(managed) {
  const leaseId = firstMatch(managed.output, /run finished:\s*lease\s+(\S+)/)
  const evidenceDir = firstMatch(managed.output, /^\s*evidence:[ \t]*(.+)$/m)
  const protectClean = /protect:\s*clean/.test(managed.output)
  const commandExitText = firstMatch(managed.output, /command exit:\s*(\d+)/)
  const commandExit = commandExitText ? Number(commandExitText) : null

  if (leaseId) log(`本次租约：${leaseId}`)
  log(`本次命令退出码：${commandExit ?? managed.code}`)

  if (managed.code !== 0) {
    warn(`eucli-inst run 退出码 ${managed.code}，跳过留证校验`)
    verifyLeaseReleased(leaseId)
    return managed.code
  }

  assert(protectClean, 'eucli-inst 未报告 protect: clean，工作区保护未通过')
  assert(commandExit === 0, `eucli-inst 报告的命令退出码非 0：${commandExit ?? '(缺失)'}`)

  verifyLeaseReleased(leaseId)
  assert(evidenceDir, '无法从 eucli-inst 输出解析留证目录（evidence）')
  verifyEvidence(path.resolve(REPO_ROOT, evidenceDir.trim()))
  log('PASS：轻量档界面自动化验收通过')
  return 0
}

function firstMatch(text, pattern) {
  const match = String(text || '').match(pattern)
  return match ? String(match[1] || '').trim() : ''
}

function verifyLeaseReleased(leaseId) {
  const result = spawnSync(eucliInstCommand(), ['ls', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.error) throw new Error(`执行 eucli-inst ls --json 失败：${errorText(result.error)}`)
  if (result.status !== 0) throw new Error(`eucli-inst ls --json 退出码 ${result.status}`)

  let payload = null
  try {
    payload = JSON.parse(String(result.stdout || '').trim())
  } catch (error) {
    throw new Error(`解析 eucli-inst ls --json 输出失败：${errorText(error)}`)
  }

  const leases = Array.isArray(payload?.data) ? payload.data : []
  if (!leaseId) {
    log(`eucli-inst ls --json 返回 ${leases.length} 份活跃租约；本次租约 ID 不可解析，仅确认命令成功`)
    return
  }

  const stillActive = leases.some((lease) => String(lease?.leaseId || lease?.id || '') === leaseId)
  assert(!stillActive, `本次租约 ${leaseId} 仍残留在活跃列表中`)
  log(`租约已回收：${leaseId}`)
}

function verifyEvidence(evidenceDir) {
  const screenshotPath = path.join(evidenceDir, 'ui-light-verified.png')
  const reportPath = path.join(evidenceDir, 'verify-ui-light.report.json')

  assert(fs.existsSync(screenshotPath), `截图不存在：${screenshotPath}`)
  const screenshotStat = fs.statSync(screenshotPath)
  assert(screenshotStat.size > SCREENSHOT_MIN_BYTES, `截图体积不足：${screenshotStat.size} 字节（要求 > ${SCREENSHOT_MIN_BYTES}）`)

  const report = readJsonFile(reportPath, '留证报告')
  assert(report.ok === true, '留证报告 ok 不为 true')
  assert(samePath(report.screenshot, screenshotPath), '留证报告记录的截图路径与期望不一致')

  log(`截图留证：${screenshotPath}（${screenshotStat.size} 字节，> 1KB）`)
  log(`留证报告：${reportPath}（${Array.isArray(report.checks) ? report.checks.length : 0} 项检查）`)
}

// ---------------------------------------------------------------------------
// 内层模式：租约上下文内的无头界面验收
// ---------------------------------------------------------------------------

async function runInner() {
  const session = `ai-studio-ui-light-${String(process.env.EUCLI_INST_LEASE_ID || '').trim() || process.pid}`
  const checks = []
  let settings = null
  let report = null
  let playwright = null
  let browserAttempted = false

  try {
    settings = readInnerSettings()
    fs.mkdirSync(settings.evidenceDir, { recursive: true })
    playwright = createPlaywrightRunner(session, settings.evidenceDir)
    report = {
      ok: false,
      webPort: settings.webPort,
      dataDir: settings.dataDir,
      screenshot: '',
      checks,
    }

    await verifyDevEndpoint(settings, checks)
    browserAttempted = true
    await openBrowser(playwright, settings.webPort)
    const initial = await waitForMainUi(playwright, settings, '启动')
    log('主界面已就绪（真实侧车数据完成渲染）')
    recordCheck(checks, 'startup-main-ui', {
      defaultRoleVisible: initial.defaultRoleVisible,
      emptyChatVisible: initial.emptyChatVisible,
      dataDir: settings.dataDir,
    })

    const persisted = await verifyStreamPreferencePersistence(playwright, settings)
    recordCheck(checks, 'preference-persistence', persisted)

    const runtimeErrors = await assertNoRuntimeErrors(playwright, 'reload 后')
    const consoleResult = await verifyConsoleClean(playwright)
    recordCheck(checks, 'console-errors', consoleResult)
    recordCheck(checks, 'runtime-errors', { count: runtimeErrors.items.length })

    const screenshotPath = captureScreenshot(playwright, settings.evidenceDir)
    report.ok = true
    report.screenshot = screenshotPath
    writeJsonFile(path.join(settings.evidenceDir, 'verify-ui-light.report.json'), report)
    log(`内层探针通过；逐项检查：${checks.map((check) => check.name).join(' → ')}`)
    process.stdout.write(`[verify-ui-light] ${JSON.stringify({
      ok: true,
      webPort: settings.webPort,
      dataDir: settings.dataDir,
      screenshot: screenshotPath,
      checks: checks.map((check) => check.name),
    })}\n`)
    return 0
  } catch (error) {
    const message = errorText(error)
    warn(`内层探针失败：${message}`)
    if (settings && report) {
      report.error = message
      try {
        writeJsonFile(path.join(settings.evidenceDir, 'verify-ui-light.report.json'), report)
      } catch (reportError) {
        warn(`写入失败留证报告出错：${errorText(reportError)}`)
      }
    }
    return 1
  } finally {
    closeBrowserSession(playwright, browserAttempted)
  }
}

function readInnerSettings() {
  const required = ['EUCLI_INST_PORT_WEB', 'EUCLI_INST_DATA_DIR', 'EUCLI_INST_EVIDENCE_DIR']
  const missing = required.filter((name) => !String(process.env[name] || '').trim())
  if (missing.length) {
    throw new Error(`缺少必需环境变量：${missing.join('、')}（请在 eucli-inst run 的租约上下文内使用 --inner）`)
  }

  const webPort = Number(String(process.env.EUCLI_INST_PORT_WEB).trim())
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
    throw new Error(`EUCLI_INST_PORT_WEB 不合法：${process.env.EUCLI_INST_PORT_WEB}`)
  }

  return {
    webPort,
    dataDir: path.resolve(String(process.env.EUCLI_INST_DATA_DIR).trim()),
    evidenceDir: path.resolve(String(process.env.EUCLI_INST_EVIDENCE_DIR).trim()),
  }
}

async function verifyDevEndpoint(settings, checks) {
  const endpointUrl = `http://127.0.0.1:${settings.webPort}/__ai_studio_dev_endpoint`
  let response
  try {
    response = await fetch(endpointUrl, {
      cache: 'no-store',
      signal: AbortSignal.timeout(DEV_ENDPOINT_TIMEOUT_MS),
    })
  } catch (error) {
    const cause = error?.cause?.code || error?.cause?.message || ''
    throw new Error(`无法连接开发桥接端点 ${endpointUrl}：${errorText(error)}${cause ? `（${cause}）` : ''}`)
  }
  assert(response.status === 200, `开发桥接端点状态码应为 200，实际 ${response.status}`)

  const cacheControl = String(response.headers.get('cache-control') || '')
  assert(cacheControl.toLowerCase().includes('no-store'), `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`)

  const payload = await response.json()
  const backendUrl = String(payload?.url || '').trim()
  const token = String(payload?.token || '').trim()
  const dataDir = String(payload?.dataDir || '').trim()

  assert(backendUrl.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${backendUrl || '(空)'}`)
  assert(token, '开发桥接端点 token 为空')
  assert(dataDir, '开发桥接端点 dataDir 为空')
  assert(samePath(dataDir, settings.dataDir), `开发桥接端点 dataDir 与 EUCLI_INST_DATA_DIR 不一致：${dataDir} ≠ ${settings.dataDir}`)

  recordCheck(checks, 'dev-endpoint', {
    status: response.status,
    cacheControl,
    url: backendUrl,
    dataDir,
  })
}

function createPlaywrightRunner(session, evidenceDir) {
  const executable = IS_WINDOWS ? 'cmd.exe' : 'playwright-cli'
  const launcher = IS_WINDOWS ? ['/d', '/c', 'playwright-cli'] : []

  function run(command, args = [], options = {}) {
    const result = spawnSync(executable, [...launcher, `-s=${session}`, command, ...args], {
      cwd: evidenceDir,
      encoding: 'utf8',
      windowsHide: true,
      timeout: options.timeoutMs ?? PLAYWRIGHT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    })
    if (result.error) throw new Error(`playwright-cli ${command} 无法执行：${errorText(result.error)}`)
    if (result.status !== 0) {
      throw new Error(`playwright-cli ${command} 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(`${result.stdout || ''}${result.stderr || ''}`)}`)
    }
    return String(result.stdout || '')
  }

  async function evalValue(code, target) {
    const args = [code]
    if (target) args.push(target)
    try {
      return parseEvalResult(run('eval', args))
    } catch (error) {
      throw new Error(`页面求值失败（${target || '无目标'}）：${compactOutput(code, 160)}\n${errorText(error)}`)
    }
  }

  return { run, evalValue }
}

function parseEvalResult(stdout) {
  const resultText = extractResultText(stdout)
  if (resultText === 'undefined') return undefined
  try {
    return JSON.parse(resultText)
  } catch {
    return resultText
  }
}

function extractResultText(stdout) {
  const marker = '### Result'
  const markerIndex = stdout.indexOf(marker)
  assert(markerIndex >= 0, `playwright-cli 输出缺少「${marker}」：${compactOutput(stdout)}`)
  let rest = stdout.slice(markerIndex + marker.length)
  const nextSection = rest.indexOf('\n### ')
  if (nextSection >= 0) rest = rest.slice(0, nextSection)
  return rest.trim()
}

async function openBrowser(playwright, webPort) {
  const pageUrl = `http://127.0.0.1:${webPort}/`
  log(`无头会话打开页面：${pageUrl}`)
  playwright.run('open', [pageUrl])
  log(`设置标准视口：${VIEWPORT_WIDTH}×${VIEWPORT_HEIGHT}`)
  playwright.run('resize', [VIEWPORT_WIDTH, VIEWPORT_HEIGHT])
  log('安装页面未处理异常监听')
  await playwright.evalValue(INSTALL_ERROR_LISTENER_CODE)
}

async function waitForMainUi(playwright, settings, phaseLabel) {
  return pollUntil(`主界面就绪（${phaseLabel}）`, async () => {
    const state = await playwright.evalValue(MAIN_UI_STATE_CODE)
    if (!state || typeof state !== 'object') return { done: false, detail: state }
    const ready = state.hasBootFallback === false
      && state.hasChatRoot === true
      && state.hasComposer === true
      && state.hasStreamToggle === true
      && state.controllerType === 'object'
      && state.defaultRoleVisible === true
      && state.emptyChatVisible === true
      && state.errors === 0
    return { done: ready, value: state, detail: state }
  }, { timeoutMs: UI_READY_TIMEOUT_MS })
}

async function verifyStreamPreferencePersistence(playwright, settings) {
  const initial = await playwright.evalValue(STREAM_TOGGLE_STATE_CODE)
  assert(initial?.present === true, `未找到流式输出开关：${JSON.stringify(initial)}`)
  assert(initial?.disabled === false, `流式输出开关不可交互：${JSON.stringify(initial)}`)
  assert(initial?.checked === true, `流式输出默认应为开启：${JSON.stringify(initial)}`)

  log('通过界面关闭流式输出偏好')
  playwright.run('click', ['header input[type="checkbox"]'])
  await pollUntil('流式输出开关关闭', async () => {
    const state = await playwright.evalValue(STREAM_TOGGLE_STATE_CODE)
    return { done: state?.checked === false, value: state, detail: state }
  }, { timeoutMs: SHORT_STATE_TIMEOUT_MS })

  // 真实侧车落盘校验：设置变更必须经 ai-studio-backend.exe 写入租约数据目录。
  const persisted = await pollUntil('侧车写入 meta/index.json', async () => {
    const value = readPersistedStreamEnabled(settings.dataDir)
    return { done: value === false, value, detail: { streamEnabled: value } }
  }, { timeoutMs: PERSIST_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS })

  playwright.run('reload')
  await playwright.evalValue(INSTALL_ERROR_LISTENER_CODE)
  await waitForMainUi(playwright, settings, '刷新后')

  const reloaded = await pollUntil('刷新后流式输出偏好仍为关闭', async () => {
    const state = await playwright.evalValue(STREAM_TOGGLE_STATE_CODE)
    return { done: state?.checked === false, value: state, detail: state }
  }, { timeoutMs: UI_READY_TIMEOUT_MS })

  log('持久化回环通过：设置经真实侧车落盘并在刷新后保持')
  return {
    streamEnabledBefore: initial.checked,
    streamEnabledPersisted: persisted,
    streamEnabledAfterReload: reloaded.checked,
    dataDir: settings.dataDir,
  }
}

function readPersistedStreamEnabled(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'meta', 'index.json'), 'utf8'))
    const settings = raw && typeof raw === 'object' && raw.settings && typeof raw.settings === 'object' ? raw.settings : {}
    return typeof settings.streamEnabled === 'boolean' ? settings.streamEnabled : null
  } catch {
    return null
  }
}

async function assertNoRuntimeErrors(playwright, stageLabel) {
  const state = await playwright.evalValue(READ_ERRORS_CODE)
  assert(state?.installed === true, `${stageLabel}：window.__aiStudioVerifyErrors 未安装`)
  assert(state.items.length === 0, `${stageLabel}：页面捕获到未处理异常：${state.items.join(' | ')}`)
  return state
}

async function verifyConsoleClean(playwright) {
  const stdout = playwright.run('console', ['error'])
  const resultText = extractResultText(stdout)
  const errorLines = resultText.split(/\r?\n/).map((line) => line.trim()).filter((line) => CONSOLE_ERROR_LINE_PATTERN.test(line))
  const known = errorLines.filter((line) => isKnownConsoleNoise(line))
  const unexpected = errorLines.filter((line) => !isKnownConsoleNoise(line))
  assert(unexpected.length === 0, `控制台存在未预期错误：\n${unexpected.join('\n')}`)
  log(`控制台错误检查：共 ${errorLines.length} 条，已知开发噪声 ${known.length} 条，未预期 0 条`)
  return { total: errorLines.length, known: known.length }
}

function captureScreenshot(playwright, evidenceDir) {
  const screenshotPath = path.join(evidenceDir, 'ui-light-verified.png')
  fs.rmSync(screenshotPath, { force: true })
  playwright.run('screenshot', [`--filename=${screenshotPath}`])
  assert(fs.existsSync(screenshotPath), `截图未生成：${screenshotPath}`)
  const stat = fs.statSync(screenshotPath)
  assert(stat.size > SCREENSHOT_MIN_BYTES, `截图体积不足：${stat.size} 字节（要求 > ${SCREENSHOT_MIN_BYTES}）`)
  log(`截图已保存：${screenshotPath}（${stat.size} 字节）`)
  return screenshotPath
}

function closeBrowserSession(playwright, attempted) {
  if (!playwright || !attempted) return
  try {
    playwright.run('close', [], { timeoutMs: CLOSE_TIMEOUT_MS })
    log('无头浏览器会话已关闭')
  } catch (error) {
    warn(`关闭无头浏览器会话失败（请检查是否有残留进程）：${errorText(error)}`)
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

const isInnerMode = process.argv.slice(2).includes('--inner')
const run = isInnerMode ? runInner : () => runOuter(process.argv.slice(2))
run().then((code) => {
  process.exitCode = code
})
