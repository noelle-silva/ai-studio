// Tauri CLI 的统一入口：先把构建产物位置定下来，再把参数原样交给 tauri。
// 所有 pnpm run tauri / build:exe* 都从这里进，保证 cargo 落在开发配置指定的目录。
import process from 'node:process'
import { createRequire } from 'node:module'
import { applyCargoTargetEnv } from './lib/build-locations.mjs'

const require = createRequire(import.meta.url)
const cli = require('@tauri-apps/cli/main.js')

applyCargoTargetEnv(process.env)

cli.run(process.argv.slice(2), 'pnpm run tauri').catch(error => {
  cli.logError(error.message)
  process.exit(1)
})
