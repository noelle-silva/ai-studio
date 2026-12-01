import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LAUNCH_CONFIG_FILE, launchConfigPath } from './lib/launch-config.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(__dirname, '..')
const targetDir = process.env.CARGO_TARGET_DIR
  ? path.resolve(process.env.CARGO_TARGET_DIR)
  : path.join(appDir, 'src-tauri', 'target')

async function copyAssets(target) {
  await fs.rm(path.join(target, 'assets'), { recursive: true, force: true })
  await fs.mkdir(target, { recursive: true })
  await fs.cp(path.join(appDir, 'assets'), path.join(target, 'assets'), { recursive: true })
}

async function copyResources(target) {
  await copyAssets(target)
}

await copyResources(path.join(targetDir, 'debug'))
await copyResources(path.join(targetDir, 'resources'))

// 启动配置只进开发产物：有本地启动配置就复制到开发程序本体旁边，没有就清掉旧副本。
async function syncLaunchConfig(target) {
  const dest = path.join(target, LAUNCH_CONFIG_FILE)
  try {
    await fs.copyFile(launchConfigPath, dest)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await fs.rm(dest, { force: true })
  }
}

await syncLaunchConfig(path.join(targetDir, 'debug'))
