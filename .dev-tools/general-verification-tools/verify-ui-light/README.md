> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量档界面自动化验收原子

`verify-ui-light` 是 `ai-studio` 的**轻量档界面自动化验收原子**：不启动桌面壳、不依赖发版构建，秒级拉起隔离的 Vite 开发服务器与真实 `backend-go` 本地侧车，由无头 `playwright-cli` 驱动真实页面完成主界面的交互与持久化回环。全程无弹窗、不污染源码工作区，退出即回收浏览器会话与临时产物。

## 运行

在仓库根直接执行：

```text
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs
```

可选参数：

```text
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --backend-exe <path>
```

- 传入 `--backend-exe` 且文件存在、体积大于 0 时，直接使用该侧车。
- 未传入或路径无效时，在系统临时目录现场执行 `go -C backend-go build` 编译最新侧车，结束后清理临时目录。
- 工作树定位完全相对 `import.meta.url` 上溯，不包含硬编码绝对路径。

## 前置依赖

| 依赖 | 用途 |
| --- | --- |
| `eucli-inst`（含常驻 `eucli-inst-server`） | 分配隔离租约、托管轻量档进程树、注入端口与留证目录、退出后做零污染核验 |
| `playwright-cli` | 无头浏览器驱动；需已安装可用浏览器 |
| Go 工具链 | 未指定 `--backend-exe` 时现场编译 `backend-go` 侧车 |
| Node.js 与仓库依赖 | 运行原子脚本与 Vite 开发服务器 |

## 两段式结构

- **外层**：定位仓库根 → 准备侧车 → 以
  `eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=<exe> -- node <run.mjs> --inner`
  托管轻量档实例并透传输出 → 结束后执行 `eucli-inst ls --json`，确认本次租约（可解析时）已不在活跃列表，并核验证据目录中的截图与报告。
- **内层**（`--inner`，运行在租约上下文内）：读取 `EUCLI_INST_PORT_WEB`、`EUCLI_INST_DATA_DIR`、`EUCLI_INST_EVIDENCE_DIR` 与 `EUCLI_INST_LEASE_ID`，在 `EUCLI_INST_EVIDENCE_DIR` 内创建唯一无头会话 `ai-studio-ui-light-<租约或进程号>`，完成下述检查；任何一步失败都会输出清晰诊断并以非 0 退出，`finally` 必定关闭浏览器会话。

## 覆盖的检查项

1. **开发桥接端点与侧车连通**：`GET /__ai_studio_dev_endpoint` 返回 200、`Cache-Control` 含 `no-store`、`url` 为本机 WebSocket 地址、`token` 非空、`dataDir` 与 `EUCLI_INST_DATA_DIR` 一致。
2. **真实启动链路与主界面挂载**：页面从启动过渡到真实对话工作区，断言不存在 `.bootFallback`、`#ai-studio-chat-root` 与消息输入区已渲染、控制器已注册，并出现由侧车数据驱动的默认角色与空会话提示，证明界面已经由真实 WebSocket 完成 `bootstrap` 握手。
3. **真实交互与持久化回环**：通过界面关闭「流式输出」偏好，断言设置经真实 `ai-studio-backend.exe` 写入租约数据目录的 `meta/index.json`；随后刷新页面并重新安装异常监听，断言主界面恢复且该偏好仍为关闭，证明落盘是真实存储而非内存假态。
4. **控制台洁净与截图留证**：检查 `console error`，仅过滤 Emotion 开发构建的 `:nth-child` SSR 提示这一已知开发噪声，其余未捕获异常、React 报错与资源加载失败一律判失败；同时以 `window.__aiStudioVerifyErrors` 监听 `error` 与 `unhandledrejection` 并断言其为空。

所有等待均为带上限超时的条件轮询，并使用明确的失败诊断输出，不使用盲目 `sleep`。

## 留证

全部产物写入租约注入的 `EUCLI_INST_EVIDENCE_DIR`，不落在源码工作区：

- `ui-light-verified.png`：真实渲染截图（要求大于 1KB）。
- `verify-ui-light.report.json`：结构化摘要，含 `ok`、`webPort`、`dataDir`、`screenshot` 与逐项 `checks`。

`playwright-cli` 的工作目录固定为该留证目录，因此仓库根不会出现 `.playwright-cli/` 临时快照；外层编译的临时侧车也会在 `finally` 中删除。
