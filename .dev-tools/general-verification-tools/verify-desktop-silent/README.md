> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档桌面验收原子

`verify-desktop-silent` 是 `ai-studio` 的**完整静默实机档桌面验收原子**：在租约临时目录组装独立运行副本，静默拉起真实 Tauri 客户端与 Go 侧车，经 WebView2 远程调试端口完成真机运行时断言，并在退出后核验进程树清零与端口关闭。全程零桌面弹窗、零源码工作区污染。

## 运行

在仓库根直接执行：

```text
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs
```

可选参数：

```text
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --app-dir <dir> [--build-if-missing]
```

- `--app-dir <dir>`：指定桌面应用包目录，必须同时包含 `ai-studio-app.exe` 与 `ai-studio-backend.exe`。
- 未传入时按顺序探测 `dist-app/v5-windows/package`、`dist-app/v5-windows-dev/package`；均缺失且附加 `--build-if-missing` 时自动执行 `pnpm run build:app:dev`。
- 工作树定位完全相对 `import.meta.url` 上溯，不包含硬编码绝对路径。

## 前置依赖

| 依赖 | 用途 |
| --- | --- |
| `eucli-inst`（含常驻 `eucli-inst-server`） | 分配隔离租约与动态 CDP 端口、托管桌面进程树、退出后做零污染核验 |
| 桌面应用包 | 真实 `ai-studio-app.exe` 与同级 `ai-studio-backend.exe`、`assets` 等运行文件 |
| `playwright-cli` | 首选真机 WebView2 CDP 驱动；失败时自动回退 `chrome-devtools` |
| PowerShell（Windows） | `Win32_Process` 进程查询与 `user32.dll` 静默窗口探针 |

## 两段式结构

- **外层**：定位桌面应用包 → 以
  `eucli-inst run --manifest launch/eucli-inst-desktop.toml --var app_dir=<dir> -- node <run.mjs> --inner`
  托管静默实例并透传输出 → 结束后硬核验：
  1. 输出包含 `protect: clean` 与内层验收报告标记；
  2. 通过 Windows `Win32_Process` 查询确认路径位于 `<租约临时目录>\app\` 或命令行含租约数据目录的残留进程数为 0；
  3. TCP 探针确认 `127.0.0.1:<CDP 端口>` 已关闭不可建连。
- **内层**（`--inner`，运行在租约上下文内）：读取 `EUCLI_INST_PORT_CDP`、`EUCLI_INST_DATA_DIR`、`EUCLI_INST_TEMP_DIR`、`EUCLI_INST_EVIDENCE_DIR` 与 `EUCLI_INST_LEASE_ID`，接管已由 `scripts/launch-desktop-silent.mjs` 拉起的桌面实例，完成下述检查；`finally` 必定分离或停止驱动会话。

## 覆盖的验收项

1. **CDP 就绪与页面目标**：`/json/version` 返回有效 `Browser` 与调试地址，`/json/list` 出现指向 `http://tauri.localhost` 或 `http://127.0.0.1` 的 `page` 目标。
2. **静默隐藏窗口硬验收**：通过 PowerShell + `user32.dll` 的 `EnumWindows` / `IsWindowVisible` / `GetClassName` 枚举运行中的 `ai-studio-app.exe`（位于 `<tempDir>\app\`），断言可见应用窗口数为 0（排除 `Tao Thread Event Target`、`IME`、`MSCTFIME UI` 基础设施窗口），`Tauri Window` 不可见，`MainWindowHandle` 为 0 或仅指向基础设施窗口。
3. **真机 WebView2 CDP 接入**：优先 `playwright-cli -s=<session> attach --cdp http://127.0.0.1:<port>`，失败时自动回退 `chrome-devtools`；`finally` 必执行 `detach` / `stop`。
4. **真机运行时与隔离断言**：校验 `typeof window.__TAURI_INTERNALS__ === 'object'`；校验主界面就绪（不存在 `.bootFallback`、真实对话工作区与消息输入区已渲染、默认角色与空会话提示由侧车数据驱动，证明 `ai-studio-app.exe` 与 `ai-studio-backend.exe` 完成启动握手）；校验 `msedgewebview2.exe` 进程命令行指向本次租约 `EUCLI_INST_DATA_DIR`；校验 `console error` 与页面未捕获异常均为 0，并留存截图与报告。

## 留证

全部产物写入租约注入的 `EUCLI_INST_EVIDENCE_DIR`，不落在源码工作区：

- `desktop-silent.png`：隐藏窗口下的真机渲染截图。
- `verify-desktop-silent.report.json`：结构化摘要，含租约目录、CDP 端口、静默窗口探针、驱动工具、隔离核验、控制台结果与截图。
