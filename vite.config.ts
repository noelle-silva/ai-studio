import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { devServerPort } from './scripts/lib/launch-config.mjs'

// 轻量快检档的只读桥接端点：仅在开发服务器注册，`vite build` 不会执行。
// 环境变量由 scripts/dev-web-harness.mjs 注入；缺失时保持普通开发服务器行为。
function aiStudioDevEndpoint(): Plugin {
  return {
    name: 'fw:ai-studio-dev-endpoint',
    configureServer(server) {
      const url = String(process.env.AI_STUDIO_DEV_BACKEND_URL || '').trim()
      const token = String(process.env.AI_STUDIO_DEV_BACKEND_TOKEN || '').trim()
      const dataDir = String(process.env.AI_STUDIO_DEV_DATA_DIR || '').trim()
      if (!url || !token) return

      server.middlewares.use((req, res, next) => {
        const pathname = String(req.url || '').split('?')[0]
        if (pathname !== '/__ai_studio_dev_endpoint' || req.method !== 'GET') {
          next()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify({ url, token, dataDir }))
      })
    },
  }
}

export default defineConfig({
  clearScreen: false,
  plugins: [react(), aiStudioDevEndpoint()],
  server: {
    host: '127.0.0.1',
    // 端口取自启动配置（launch/launch.local.json 的 devServerPort），缺省 1438。
    port: devServerPort(),
    strictPort: true,
    watch: {
      // 排除 Rust / Go 构建产物与发版目录，避免扫描上万文件拖慢依赖预打包与首屏加载。
      ignored: [
        '**/src-tauri/**',
        '**/backend-go/**',
        '**/dist/**',
        '**/dist-app/**',
        '**/.tmp/**',
      ],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: process.env.TAURI_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
})
