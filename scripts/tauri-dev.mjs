// Tauri 开发启动：把 devUrl 对齐到启动配置里的前端开发服务器端口，再启动 tauri dev。
import process from 'node:process'
import { createRequire } from 'node:module'
import { devServerPort } from './lib/launch-config.mjs'
import { applyCargoTargetEnv } from './lib/build-locations.mjs'

const require = createRequire(import.meta.url)
const cli = require('@tauri-apps/cli/main.js')

applyCargoTargetEnv(process.env)

const devUrl = `http://127.0.0.1:${devServerPort()}`
const args = ['dev', '--config', 'src-tauri/tauri.conf.dev.json', '--config', JSON.stringify({ build: { devUrl } }), ...process.argv.slice(2)]

cli.run(args, 'pnpm run tauri:dev').catch(error => {
  cli.logError(error.message)
  process.exit(1)
})
