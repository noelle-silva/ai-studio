> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 配置项

| 项 | 作用 | 不写时 |
|---|---|---|
| `instance` | 实例名，追加到程序标识后，单实例锁按它区分 | 用默认标识 |
| `dataDir` | 实例根目录（绝对路径），其下放 `data`（应用数据）与 `webview2`（内嵌浏览器内核数据） | 程序本体旁边 |
| `devServerPort` | 开发时前端开发服务器的端口 | 1438 |

三项都可省略；整个文件不存在时，App 按默认方式启动。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

## eucli-inst 托管（自动化验证）

两档清单都让运行数据落在租约隔离目录，不弹出桌面窗口，也不改写源码工作区：

- `eucli-inst.toml`（轻量快检档）：分配动态 `web` 端口与隔离目录，由 `scripts/dev-web-harness.mjs` 拉起已编译的 Go 侧车与 Vite 开发服务器。开发服务器仅在开发期注册只读的 `/__ai_studio_dev_endpoint`，把侧车 WebSocket 地址、会话令牌与数据目录交给浏览器；正式构建与 Tauri 运行路径完全不经过这条通道。
- `eucli-inst-desktop.toml`（完整静默实机档）：分配动态 `cdp` 调试端口与隔离目录，把实例名与隔离数据目录以 `AI_STUDIO_SILENT_INSTANCE` / `AI_STUDIO_SILENT_DATA_DIR` 注入托管进程；由 `scripts/launch-desktop-silent.mjs` 在临时目录内组装独立运行副本时，用 `JSON.stringify` 直接写出合法的 `launch.local.json`（不经过字面替换模板，避免 Windows 路径反斜杠触发 JSON 转义错误），再以 `--fw-launched --fw-action hide` 静默拉起桌面程序，并对 WebView2 注入远程调试端口。

完整静默实机档的端到端自动化验收由 [verify-desktop-silent](../.dev-tools/general-verification-tools/verify-desktop-silent/README.md) 承担；轻量快检档的界面回环由 [verify-ui-light](../.dev-tools/general-verification-tools/verify-ui-light/README.md) 承担。

两档各自需要一个前置产物，并用模板变量传入：

- 轻量档先用 `pnpm run build:backend` 产出 Go 侧车，再通过 `--var backend_exe=...` 传入（相对路径按仓库根解析）：

```text
eucli-inst validate --manifest launch/eucli-inst.toml
eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=src-tauri/binaries/ai-studio-backend-x86_64-pc-windows-msvc.exe -- node -e "..."
```

- 实机档先用 `pnpm run build:app` 产出 `dist-app/` 运行目录，再通过 `--var app_dir=...` 传入：

```text
eucli-inst validate --manifest launch/eucli-inst-desktop.toml
eucli-inst up --manifest launch/eucli-inst-desktop.toml --var app_dir=dist-app/v5-windows/package
```

<!-- edm-dep: launch/launch.example.json @ 997f91243c1c -->
