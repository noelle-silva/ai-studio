// 完整静默实机档：在租约临时目录内组装独立运行副本并静默拉起桌面程序。
//
// 绝不修改源 app_dir：可执行文件、同级侧车与 assets 全部复制到
// <tempDir>/app 后再启动。launch.local.json 由本脚本按注入的实例名与
// 隔离数据目录直接序列化写出，避免 Windows 路径反斜杠被字面替换进
// JSON 字符串后触发转义解析失败。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const APP_EXE_NAME = 'ai-studio-app.exe'

let appChild = null
let shuttingDown = false

function fail(message) {
  process.stderr.write(`[launch-desktop-silent] ${message}\n`)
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
  if (reason) process.stderr.write(`[launch-desktop-silent] ${reason}\n`)
  killTree(appChild)
  process.exit(exitCode)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

function writeLaunchConfig(runDir, instance, dataDir) {
  const config = { instance, dataDir }
  fs.writeFileSync(path.join(runDir, 'launch.local.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8')
}

function assembleRunDir(sourceDir, tempDir, instance, dataDir) {
  const runDir = path.join(tempDir, 'app')
  fs.rmSync(runDir, { recursive: true, force: true })
  fs.mkdirSync(runDir, { recursive: true })

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name)
    const target = path.join(runDir, entry.name)
    if (entry.isDirectory()) {
      fs.cpSync(source, target, { recursive: true })
    } else if (entry.isFile()) {
      fs.copyFileSync(source, target)
    }
  }

  writeLaunchConfig(runDir, instance, dataDir)
  return runDir
}

function main() {
  const sourceDir = path.resolve(repoRoot, requiredEnv('AI_STUDIO_SILENT_APP_DIR'))
  const tempDir = path.resolve(repoRoot, requiredEnv('AI_STUDIO_SILENT_TEMP_DIR'))
  const cdpPort = Number(requiredEnv('AI_STUDIO_SILENT_CDP_PORT'))
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
    fail(`AI_STUDIO_SILENT_CDP_PORT 不合法：${process.env.AI_STUDIO_SILENT_CDP_PORT}`)
  }
  const instance = requiredEnv('AI_STUDIO_SILENT_INSTANCE')
  const dataDir = path.resolve(repoRoot, requiredEnv('AI_STUDIO_SILENT_DATA_DIR'))

  const sourceExe = path.join(sourceDir, APP_EXE_NAME)
  if (!fs.existsSync(sourceExe) || !fs.statSync(sourceExe).isFile()) {
    fail(`桌面程序不存在：${sourceExe}`)
  }

  fs.mkdirSync(tempDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const runDir = assembleRunDir(sourceDir, tempDir, instance, dataDir)
  const appExe = path.join(runDir, APP_EXE_NAME)
  const poisonWebviewDir = path.join(tempDir, 'poison-webview2-env')
  fs.rmSync(poisonWebviewDir, { recursive: true, force: true })

  appChild = spawn(appExe, ['--fw-launched', '--fw-action', 'hide'], {
    cwd: runDir,
    env: {
      ...process.env,
      // 故意注入外部毒化目录，验证桌面外壳会清理继承环境并按窗口级 data_directory 隔离。
      WEBVIEW2_USER_DATA_FOLDER: poisonWebviewDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
    },
    stdio: 'inherit',
    windowsHide: true,
  })
  appChild.on('error', error => shutdown(1, `桌面程序启动失败：${error.message}`))
  appChild.on('exit', (code, signal) => {
    if (!shuttingDown) shutdown(code && code > 0 ? code : 1, `桌面程序意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
  })

  process.stdout.write(`[launch-desktop-silent] ready: exe=${appExe} cdp=${cdpPort}\n`)
}

try {
  main()
} catch (error) {
  shutdown(1, String(error?.message || error || '静默启动失败'))
}
