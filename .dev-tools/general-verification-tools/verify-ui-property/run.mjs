#!/usr/bin/env node
// verify-ui-property：ai-studio 界面级随机属性探索原子。
//
// 外层模式：准备真实 backend-go 侧车，交给 eucli-inst 托管轻量档实例，
// 运行结束后核验租约回收与留证；内层模式（--inner）运行在租约上下文内，
// 以纯确定性 Mulberry32 伪随机序列驱动无头 playwright-cli 对真实页面连续
// 执行多步权重化交互，并在每一步后立即校验硬不变量。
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
// 从 .dev-tools/general-verification-tools/verify-ui-property/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = path.join(REPO_ROOT, 'launch', 'eucli-inst.toml')
const RELATIVE_SCRIPT_PATH = '.dev-tools/general-verification-tools/verify-ui-property/run.mjs'

const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500

const POLL_INTERVAL_MS = 250
const UI_READY_TIMEOUT_MS = 30000
const ACTION_TIMEOUT_MS = 15000
const SHORT_STATE_TIMEOUT_MS = 5000
const PLAYWRIGHT_TIMEOUT_MS = 120000
const CLOSE_TIMEOUT_MS = 30000
const SCREENSHOT_MIN_BYTES = 1024

const REPORT_FILE_NAME = 'verify-ui-property.report.json'
const FINAL_SCREENSHOT_FILE_NAME = 'ui-property-final.png'
const FAILURE_SCREENSHOT_FILE_NAME = 'ui-property-failure.png'

const VIEWPORT_WIDTH = '1280'
const VIEWPORT_HEIGHT = '800'

const COMPOSER_SELECTOR = 'textarea[placeholder^="输入消息"]'
const SETTINGS_OPEN_SELECTOR = 'header button:has(svg[data-testid="SettingsIcon"])'
const SETTINGS_CLOSE_SELECTOR = 'header button:has(svg[data-testid="ChevronLeftIcon"])'
const HISTORY_OPEN_SELECTOR = 'header button:has(svg[data-testid="HistoryIcon"])'
const FAVORITES_OPEN_SELECTOR = '.MuiPopover-root button:has(svg[data-testid="StarBorderRoundedIcon"])'
const FAVORITES_BACK_SELECTOR = '.MuiPopover-root button:has(svg[data-testid="ArrowBackRoundedIcon"])'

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

const MAIN_UI_STATE_CODE = [
  '() => {',
  "var boot = document.querySelector('.bootFallback');",
  "var root = document.querySelector('#ai-studio-chat-root');",
  "var composer = document.querySelector('textarea[placeholder^=\"输入消息\"]');",
  "var text = document.body ? String(document.body.textContent || '') : '';",
  'return {',
  'hasBootFallback: Boolean(boot),',
  'hasChatRoot: Boolean(root),',
  'hasComposer: Boolean(composer),',
  'controllerType: typeof window.__aiStudioController,',
  "defaultRoleVisible: text.indexOf('默认角色') >= 0,",
  "emptyChatVisible: text.indexOf('还没有消息') >= 0,",
  'errors: window.__aiStudioVerifyErrors ? window.__aiStudioVerifyErrors.length : -1',
  '}',
  '}',
].join(' ')

const UI_STATE_CODE = [
  '() => {',
  "var composer = document.querySelector('textarea[placeholder^=\"输入消息\"]');",
  "var root = document.querySelector('#ai-studio-chat-root');",
  "var boot = document.querySelector('.bootFallback');",
  "var popover = document.querySelector('.MuiPopover-root');",
  "var header = document.querySelector('header');",
  "var headerText = header ? String(header.textContent || '') : '';",
  'var errors = window.__aiStudioVerifyErrors;',
  'return {',
  'hasComposer: Boolean(composer),',
  'hasChatRoot: Boolean(root),',
  'hasBootFallback: Boolean(boot),',
  'hasPopover: Boolean(popover),',
  "settingsOpen: headerText.indexOf('外观') >= 0 && headerText.indexOf('角色管理') >= 0,",
  'errorsInstalled: Boolean(errors),',
  'errorCount: errors ? errors.length : -1',
  '}',
  '}',
].join(' ')

const POPOVER_VIEW_CODE = [
  '() => {',
  "var pop = document.querySelector('.MuiPopover-root');",
  'if (!pop) { return { open: false, favoritesView: false } }',
  "var nodes = pop.querySelectorAll('div');",
  'var favoritesView = false;',
  'for (var index = 0; index < nodes.length; index++) {',
  'var transform = getComputedStyle(nodes[index]).transform;',
  "if (transform && transform.indexOf('-420') >= 0) { favoritesView = true; break }",
  '}',
  'return { open: true, favoritesView: favoritesView }',
  '}',
].join(' ')

const READ_COMPOSER_VALUE_CODE = [
  '() => {',
  "var el = document.querySelector('textarea[placeholder^=\"输入消息\"]');",
  "return el ? String(el.value) : ''",
  '}',
].join(' ')

const READ_ERRORS_CODE = [
  '() => {',
  'var list = window.__aiStudioVerifyErrors;',
  'if (!list) { return { installed: false, items: [] } }',
  'return { installed: true, items: list }',
  '}',
].join(' ')

const READ_VIEWPORT_CODE = '() => ({ width: window.innerWidth, height: window.innerHeight })'

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-ui-property] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-ui-property] ${message}\n`)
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

// ---------------------------------------------------------------------------
// 确定性伪随机：与种子一一对应，禁止读取时钟或 Math.random()
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let state = Number(seed) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------------------
// 动作空间：至少 5 类权重化真实界面交互；reload 使用最低权重
// ---------------------------------------------------------------------------

// playwright-cli 的 press 直接透传 page.keyboard.press，键名必须是 Playwright 认可的
// 标准键（如 ArrowLeft / Tab / Escape），小写别名不会被归一化。
const NAVIGATION_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Tab', 'Escape']

const ACTIONS = [
  {
    name: 'fill_composer_input',
    weight: 30,
    makeParams: (random, step, seed) => ({ text: `property-${seed}-step-${step}` }),
    run: async (playwright, params) => {
      playwright.run('fill', [COMPOSER_SELECTOR, params.text])
      const value = await pollUntil('输入框回填生效', async () => {
        const observed = await playwright.evalValue(READ_COMPOSER_VALUE_CODE)
        return { done: observed === params.text, value: observed }
      }, { timeoutMs: SHORT_STATE_TIMEOUT_MS })
      return { textLength: String(value).length }
    },
  },
  {
    name: 'toggle_settings_drawer_or_modal',
    weight: 15,
    makeParams: () => ({}),
    run: async (playwright) => {
      playwright.run('click', [SETTINGS_OPEN_SELECTOR])
      await pollUntil('设置页打开', async () => {
        const state = await playwright.evalValue(UI_STATE_CODE)
        return { done: state?.settingsOpen === true && state?.hasComposer === false, value: state, detail: state }
      }, { timeoutMs: ACTION_TIMEOUT_MS })

      playwright.run('click', [SETTINGS_CLOSE_SELECTOR])
      const restored = await pollUntil('设置页关闭并回到主工作区', async () => {
        const state = await playwright.evalValue(UI_STATE_CODE)
        return {
          done: state?.settingsOpen === false && state?.hasComposer === true && state?.hasBootFallback === false,
          value: state,
          detail: state,
        }
      }, { timeoutMs: ACTION_TIMEOUT_MS })
      return { roundTrip: true, chatRoot: restored.hasChatRoot }
    },
  },
  {
    name: 'switch_sidebar_tab_or_panel',
    weight: 15,
    makeParams: () => ({}),
    run: async (playwright) => {
      playwright.run('click', [HISTORY_OPEN_SELECTOR])
      await pollUntil('聊天记录面板打开', async () => {
        const observed = await playwright.evalValue(POPOVER_VIEW_CODE)
        return { done: observed?.open === true && observed?.favoritesView === false, value: observed, detail: observed }
      }, { timeoutMs: ACTION_TIMEOUT_MS })

      playwright.run('click', [FAVORITES_OPEN_SELECTOR])
      await pollUntil('切换到收藏夹视图', async () => {
        const observed = await playwright.evalValue(POPOVER_VIEW_CODE)
        return { done: observed?.open === true && observed?.favoritesView === true, value: observed, detail: observed }
      }, { timeoutMs: ACTION_TIMEOUT_MS })

      playwright.run('click', [FAVORITES_BACK_SELECTOR])
      await pollUntil('返回历史记录视图', async () => {
        const observed = await playwright.evalValue(POPOVER_VIEW_CODE)
        return { done: observed?.open === true && observed?.favoritesView === false, value: observed, detail: observed }
      }, { timeoutMs: ACTION_TIMEOUT_MS })

      playwright.run('press', ['Escape'])
      await pollUntil('聊天记录面板关闭', async () => {
        const observed = await playwright.evalValue(POPOVER_VIEW_CODE)
        return { done: observed?.open === false, value: observed, detail: observed }
      }, { timeoutMs: ACTION_TIMEOUT_MS })
      return { views: ['history', 'favorites', 'history'], closed: true }
    },
  },
  {
    name: 'press_navigation_key',
    weight: 20,
    makeParams: (random) => ({ key: NAVIGATION_KEYS[Math.floor(random() * NAVIGATION_KEYS.length) % NAVIGATION_KEYS.length] }),
    run: async (playwright, params) => {
      const focused = await playwright.evalValue([
        '() => {',
        "var el = document.querySelector('textarea[placeholder^=\"输入消息\"]');",
        'if (!el) { return false }',
        'el.focus();',
        'return true',
        '}',
      ].join(' '))
      assert(focused === true, '无法聚焦消息输入框')
      playwright.run('press', [params.key])
      return { key: params.key }
    },
  },
  {
    name: 'resize_viewport',
    weight: 12,
    makeParams: (random) => ({
      width: 960 + Math.floor(random() * 5) * 120,
      height: 640 + Math.floor(random() * 4) * 80,
    }),
    run: async (playwright, params) => {
      playwright.run('resize', [String(params.width), String(params.height)])
      const observed = await pollUntil('视口尺寸生效', async () => {
        const size = await playwright.evalValue(READ_VIEWPORT_CODE)
        const done =
          size &&
          Math.abs(Number(size.width) - params.width) <= 24 &&
          Math.abs(Number(size.height) - params.height) <= 24
        return { done: Boolean(done), value: size, detail: size }
      }, { timeoutMs: SHORT_STATE_TIMEOUT_MS })
      return { width: Number(observed.width), height: Number(observed.height) }
    },
  },
  {
    name: 'reload_page',
    weight: 8,
    makeParams: () => ({}),
    run: async (playwright) => {
      playwright.run('reload')
      const installed = await playwright.evalValue(INSTALL_ERROR_LISTENER_CODE)
      assert(installed === true, '刷新后未能重新安装页面异常监听')
      const state = await waitForMainUi(playwright, '刷新后')
      return { reloaded: true, errorCount: state.errors }
    },
  },
]

function pickAction(random) {
  const totalWeight = ACTIONS.reduce((sum, action) => sum + action.weight, 0)
  let roll = random() * totalWeight
  for (const action of ACTIONS) {
    roll -= action.weight
    if (roll < 0) return action
  }
  return ACTIONS[ACTIONS.length - 1]
}

// ---------------------------------------------------------------------------
// 外层模式：准备侧车 → eucli-inst 托管 → 租约与留证核验
// ---------------------------------------------------------------------------

async function runOuter(argv) {
  let tempRoot = ''
  try {
    const options = parseOuterArgs(argv)
    if (options.help) {
      printHelp()
      return 0
    }

    const backendExe = prepareBackendExe(options.backendExe, (created) => {
      tempRoot = created
    })
    const managed = await runManagedProbe(backendExe, options)
    return inspectManagedRun(managed, options)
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
  let seed = DEFAULT_SEED
  let steps = DEFAULT_STEPS
  let backendExe = ''
  let help = false

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (arg === '--seed') {
      seed = readOptionValue(argv, index, '--seed')
      index += 1
      continue
    }
    if (arg.startsWith('--seed=')) {
      seed = arg.slice('--seed='.length)
      continue
    }
    if (arg === '--steps') {
      steps = readOptionValue(argv, index, '--steps')
      index += 1
      continue
    }
    if (arg.startsWith('--steps=')) {
      steps = arg.slice('--steps='.length)
      continue
    }
    if (arg === '--backend-exe') {
      backendExe = readOptionValue(argv, index, '--backend-exe')
      index += 1
      continue
    }
    if (arg.startsWith('--backend-exe=')) {
      backendExe = arg.slice('--backend-exe='.length)
      continue
    }
    throw new Error(`未知参数：${arg}`)
  }

  return {
    help,
    seed: validateSeed(seed),
    steps: validateSteps(steps),
    backendExe,
  }
}

function readOptionValue(argv, index, optionName) {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${optionName} 缺少参数值`)
  }
  return value
}

function validateSeed(raw) {
  const text = String(raw ?? '').trim()
  const seed = Number(text)
  if (!text || !Number.isSafeInteger(seed)) {
    throw new Error(`--seed 必须是安全整数，收到：${raw}`)
  }
  return seed
}

function validateSteps(raw) {
  const text = String(raw ?? '').trim()
  const steps = Number(text)
  if (!text || !Number.isInteger(steps) || steps < MIN_STEPS || steps > MAX_STEPS) {
    throw new Error(`--steps 必须是 ${MIN_STEPS}..${MAX_STEPS} 的整数，收到：${raw}`)
  }
  return steps
}

function printHelp() {
  process.stdout.write([
    '用法：node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [选项]',
    '',
    '界面级随机属性探索：以确定性 Mulberry32 序列驱动无头浏览器连续交互，',
    '逐步校验页面异常、主工作区挂载与控制台洁净度。',
    '',
    '选项：',
    `  --seed <safeInt>     伪随机种子（默认 ${DEFAULT_SEED}）`,
    `  --steps <${MIN_STEPS}..${MAX_STEPS}>    随机交互步数（默认 ${DEFAULT_STEPS}）`,
    '  --backend-exe <path> 复用已有 backend-go 侧车；省略时现场编译到系统临时目录',
    '  -h, --help           显示本帮助',
    '',
    '留证（租约证据目录）：',
    '  ui-property-final.png            全部步骤通过后的终态截图（> 1KB）',
    '  verify-ui-property.report.json   含 seed、steps、完整 trace 的结构化报告',
    '  ui-property-failure.png          任意不变量失败时的故障截图',
    '',
  ].join('\n'))
}

function prepareBackendExe(requestedExe, rememberTempRoot) {
  if (requestedExe) {
    const requestedPath = path.resolve(process.cwd(), requestedExe)
    if (!isUsableBackendExe(requestedPath)) {
      throw new Error(`--backend-exe 指向的文件不存在或为空：${requestedPath}`)
    }
    log(`使用外部侧车：${requestedPath}`)
    return requestedPath
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-studio-ui-property-'))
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

function runManagedProbe(backendExe, options) {
  return new Promise((resolve, reject) => {
    const args = [
      'run',
      '--manifest',
      MANIFEST_PATH,
      '--var',
      `backend_exe=${backendExe}`,
      '--',
      process.execPath,
      SCRIPT_PATH,
      '--inner',
      '--seed',
      String(options.seed),
      '--steps',
      String(options.steps),
    ]
    log(`托管运行：eucli-inst run（seed=${options.seed}，steps=${options.steps}）`)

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

function inspectManagedRun(managed, options) {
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
  verifyEvidence(path.resolve(REPO_ROOT, evidenceDir.trim()), options)
  log('PASS：界面级随机属性探索通过')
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

function verifyEvidence(evidenceDir, options) {
  const screenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT_FILE_NAME)
  const reportPath = path.join(evidenceDir, REPORT_FILE_NAME)

  assert(fs.existsSync(screenshotPath), `终态截图不存在：${screenshotPath}`)
  const screenshotStat = fs.statSync(screenshotPath)
  assert(screenshotStat.size > SCREENSHOT_MIN_BYTES, `终态截图体积不足：${screenshotStat.size} 字节（要求 > ${SCREENSHOT_MIN_BYTES}）`)

  const report = readJsonFile(reportPath, '留证报告')
  assert(report?.ok === true, '留证报告 ok 不为 true')
  assert(report.seed === options.seed, `留证报告 seed 不一致：${report.seed} ≠ ${options.seed}`)
  assert(report.steps === options.steps, `留证报告 steps 不一致：${report.steps} ≠ ${options.steps}`)
  assert(Array.isArray(report.trace), '留证报告缺少 trace 数组')
  assert(report.trace.length === options.steps, `留证报告 trace 长度 ${report.trace.length} ≠ steps ${options.steps}`)
  report.trace.forEach((entry, index) => {
    assert(entry?.step === index + 1, `留证报告 trace 第 ${index + 1} 条 step 序号不连续`)
    assert(typeof entry?.action === 'string' && entry.action.length > 0, `留证报告 trace 第 ${index + 1} 条缺少 action`)
    assert(entry?.ok === true, `留证报告 trace 第 ${index + 1} 条不是成功状态`)
  })
  assert(samePath(report.screenshot, screenshotPath), '留证报告记录的截图路径与期望不一致')
  assert(report.webPort > 0, '留证报告缺少有效 webPort')

  log(`终态截图留证：${screenshotPath}（${screenshotStat.size} 字节，> 1KB）`)
  log(`留证报告：${reportPath}（${report.trace.length} 步完整 trace）`)
}

// ---------------------------------------------------------------------------
// 内层模式：租约上下文内的确定性界面随机探索
// ---------------------------------------------------------------------------

async function runInner(argv) {
  const options = parseInnerArgs(argv)
  const reproduceCommand = `node ${RELATIVE_SCRIPT_PATH} --seed ${options.seed} --steps ${options.steps}`
  const checks = []
  const trace = []
  let settings = null
  let playwright = null
  let browserAttempted = false
  let report = null

  try {
    settings = readInnerSettings()
    fs.mkdirSync(settings.evidenceDir, { recursive: true })
    const session = buildSessionName()
    playwright = createPlaywrightRunner(session, settings.evidenceDir)
    report = {
      ok: false,
      seed: options.seed,
      steps: options.steps,
      webPort: settings.webPort,
      dataDir: settings.dataDir,
      session,
      screenshot: '',
      reproduceCommand,
      trace,
    }

    log(`种子 ${options.seed}，步数 ${options.steps}；确定性动作序列开始`)
    browserAttempted = true
    await openBrowser(playwright, settings.webPort)
    const initial = await waitForMainUi(playwright, '启动')
    checks.push({ name: 'startup-main-ui', ok: true, detail: { defaultRoleVisible: initial.defaultRoleVisible, emptyChatVisible: initial.emptyChatVisible } })

    const random = mulberry32(options.seed)
    for (let step = 1; step <= options.steps; step += 1) {
      const action = pickAction(random)
      const params = action.makeParams(random, step, options.seed)
      await ensureChatWorkspace(playwright, `第 ${step} 步归一化`)
      const observation = await action.run(playwright, params)
      const invariants = await verifyInvariants(playwright, `第 ${step} 步 ${action.name}`)
      trace.push({ step, action: action.name, params, ok: true, observation, invariants })
      log(`步骤 ${step}/${options.steps} 通过：${action.name}`)
    }

    const screenshotPath = captureScreenshot(playwright, settings.evidenceDir, FINAL_SCREENSHOT_FILE_NAME)
    report.ok = true
    report.screenshot = screenshotPath
    report.checks = checks
    writeJsonFile(path.join(settings.evidenceDir, REPORT_FILE_NAME), report)
    log(`PASS：${options.steps} 步随机属性探索全部通过`)
    process.stdout.write(`[verify-ui-property] ${JSON.stringify({
      ok: true,
      seed: options.seed,
      steps: options.steps,
      webPort: settings.webPort,
      dataDir: settings.dataDir,
      screenshot: screenshotPath,
      trace: trace.length,
    })}\n`)
    return 0
  } catch (error) {
    const message = errorText(error)
    warn(`内层探针失败：${message}`)
    if (settings && report) {
      report.ok = false
      report.failedStep = trace.length + 1
      report.error = message
      report.checks = checks
      if (browserAttempted && playwright) {
        try {
          report.screenshot = captureScreenshot(playwright, settings.evidenceDir, FAILURE_SCREENSHOT_FILE_NAME)
        } catch (screenshotError) {
          warn(`故障截图失败：${errorText(screenshotError)}`)
        }
      }
      try {
        writeJsonFile(path.join(settings.evidenceDir, REPORT_FILE_NAME), report)
      } catch (reportError) {
        warn(`写入失败留证报告出错：${errorText(reportError)}`)
      }
    }
    warn(`复现命令：${reproduceCommand}`)
    return 1
  } finally {
    closeBrowserSession(playwright, browserAttempted)
  }
}

function parseInnerArgs(argv) {
  let seed = DEFAULT_SEED
  let steps = DEFAULT_STEPS

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') continue
    if (arg === '--seed') {
      seed = readOptionValue(argv, index, '--seed')
      index += 1
      continue
    }
    if (arg.startsWith('--seed=')) {
      seed = arg.slice('--seed='.length)
      continue
    }
    if (arg === '--steps') {
      steps = readOptionValue(argv, index, '--steps')
      index += 1
      continue
    }
    if (arg.startsWith('--steps=')) {
      steps = arg.slice('--steps='.length)
      continue
    }
    throw new Error(`内层未知参数：${arg}`)
  }

  return { seed: validateSeed(seed), steps: validateSteps(steps) }
}

function buildSessionName() {
  const leaseId = String(process.env.EUCLI_INST_LEASE_ID || '').trim() || `pid-${process.pid}`
  const sanitized = leaseId.replace(/[^a-zA-Z0-9._-]/g, '-')
  return `ai-studio-ui-property-${sanitized}`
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

  // index.html 未声明 favicon 时，Chromium 会自动请求 /favicon.ico；
  // 开发服务器对该路径返回 404，会在控制台留下与界面无关的 resource error。
  // harness 在导航前用确定性 204 响应接管该请求，使「除 Emotion 开发噪声外
  // console error 为 0」这条硬不变量在真实运行中成立，而不是靠过滤掩盖。
  log('打开空白无头会话并安装 favicon 网络桩')
  playwright.run('open', [])
  playwright.run('route', ['**/favicon.ico', '--status', '204'])

  log(`无头会话导航到页面：${pageUrl}`)
  playwright.run('goto', [pageUrl])
  log(`设置标准视口：${VIEWPORT_WIDTH}×${VIEWPORT_HEIGHT}`)
  playwright.run('resize', [VIEWPORT_WIDTH, VIEWPORT_HEIGHT])
  log('安装页面未处理异常监听')
  const installed = await playwright.evalValue(INSTALL_ERROR_LISTENER_CODE)
  assert(installed === true, '未能安装页面异常监听')
}

async function waitForMainUi(playwright, phaseLabel) {
  return pollUntil(`主界面就绪（${phaseLabel}）`, async () => {
    const state = await playwright.evalValue(MAIN_UI_STATE_CODE)
    if (!state || typeof state !== 'object') return { done: false, detail: state }
    const ready = state.hasBootFallback === false
      && state.hasChatRoot === true
      && state.hasComposer === true
      && state.controllerType === 'object'
      && state.defaultRoleVisible === true
      && state.emptyChatVisible === true
      && state.errors === 0
    return { done: ready, value: state, detail: state }
  }, { timeoutMs: UI_READY_TIMEOUT_MS })
}

async function ensureChatWorkspace(playwright, phaseLabel) {
  const state = await playwright.evalValue(UI_STATE_CODE)
  if (state?.settingsOpen === true) {
    log(`归一化（${phaseLabel}）：关闭设置页`)
    playwright.run('click', [SETTINGS_CLOSE_SELECTOR])
  }
  if (state?.hasPopover === true) {
    log(`归一化（${phaseLabel}）：关闭悬浮面板`)
    playwright.run('press', ['Escape'])
  }

  return pollUntil(`主工作区就绪（${phaseLabel}）`, async () => {
    const observed = await playwright.evalValue(UI_STATE_CODE)
    const ready = observed?.hasBootFallback === false
      && observed?.hasChatRoot === true
      && observed?.hasComposer === true
      && observed?.settingsOpen === false
      && observed?.hasPopover === false
    return { done: ready, value: observed, detail: observed }
  }, { timeoutMs: UI_READY_TIMEOUT_MS })
}

async function verifyInvariants(playwright, label) {
  const state = await ensureChatWorkspace(playwright, `${label} 后校验`)

  const errors = await playwright.evalValue(READ_ERRORS_CODE)
  assert(errors?.installed === true, `${label}：window.__aiStudioVerifyErrors 未安装`)
  assert(Array.isArray(errors.items) && errors.items.length === 0, `${label}：页面捕获到未处理异常：${(errors.items || []).join(' | ')}`)

  const consoleResult = verifyConsoleClean(playwright)
  return {
    errorCount: 0,
    consoleErrors: consoleResult.total,
    consoleKnownNoise: consoleResult.known,
    chatRoot: state.hasChatRoot,
    composer: state.hasComposer,
    bootFallback: state.hasBootFallback,
  }
}

function verifyConsoleClean(playwright) {
  const stdout = playwright.run('console', ['error'])
  const resultText = extractResultText(stdout)
  const errorLines = resultText.split(/\r?\n/).map((line) => line.trim()).filter((line) => CONSOLE_ERROR_LINE_PATTERN.test(line))
  const known = errorLines.filter((line) => isKnownConsoleNoise(line))
  const unexpected = errorLines.filter((line) => !isKnownConsoleNoise(line))
  assert(unexpected.length === 0, `控制台存在未预期错误：\n${unexpected.join('\n')}`)
  return { total: errorLines.length, known: known.length }
}

function captureScreenshot(playwright, evidenceDir, fileName) {
  const screenshotPath = path.join(evidenceDir, fileName)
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
const run = isInnerMode ? () => runInner(process.argv.slice(2)) : () => runOuter(process.argv.slice(2))
run().then((code) => {
  process.exitCode = code
})
