> 归属：[长期验证原子](../README.md)

# verify-ui-property：界面级随机属性探索原子

`verify-ui-property` 是 `ai-studio` 的**界面级随机属性探索原子**：复用轻量档 `launch/eucli-inst.toml` 与真实 `backend-go` 侧车，由无头 `playwright-cli` 连续执行多步权重化真实交互，并在每一步后立即校验硬不变量。随机序列完全由种子确定性生成，任何失败都能用同一命令原样复现。

## 运行

在仓库根直接执行：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs
```

可选参数：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261210 --steps 24
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --backend-exe <path>
```

| 参数 | 含义 |
| --- | --- |
| `--seed <safeInt>` | 伪随机种子，默认 `20261210`；同一 seed 与 steps 生成完全相同的动作序列 |
| `--steps <1..500>` | 随机交互步数，默认 `24` |
| `--backend-exe <path>` | 复用已有侧车；省略时在系统临时目录现场执行 `go -C backend-go build`，结束后清理 |
| `-h/--help` | 显示帮助 |

非法参数、非法种子或越界步数会立即非零退出，不做静默回落。工作树定位完全相对 `import.meta.url` 上溯，不包含硬编码绝对路径。

## 前置依赖

| 依赖 | 用途 |
| --- | --- |
| `eucli-inst`（含常驻 `eucli-inst-server`） | 分配隔离租约、托管轻量档进程树、注入端口与留证目录、退出后做零污染核验 |
| `playwright-cli` | 无头浏览器驱动；需已安装可用浏览器 |
| Go 工具链 | 未指定 `--backend-exe` 时现场编译 `backend-go` 侧车 |
| Node.js 与仓库依赖 | 运行原子脚本与 Vite 开发服务器 |

> `launch/eucli-inst.toml` 开启了 `git_clean = true`，运行前必须先提交当前分支的全部改动，保持工作树干净。

## 两段式结构

- **外层**：定位仓库根 → 准备侧车 → 以
  `eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=<exe> -- node <run.mjs> --inner --seed <seed> --steps <steps>`
  托管轻量档实例并透传输出 → 结束后执行 `eucli-inst ls --json`，确认本次租约已不在活跃列表，并核验证据目录中的终态截图与报告（`ok: true`、`seed`、`steps`、完整 `trace`）。
- **内层**（`--inner`，运行在租约上下文内）：读取 `EUCLI_INST_PORT_WEB`、`EUCLI_INST_DATA_DIR`、`EUCLI_INST_EVIDENCE_DIR` 与 `EUCLI_INST_LEASE_ID`，在 `EUCLI_INST_EVIDENCE_DIR` 内创建按租约派生的唯一无头会话，以 `mulberry32(seed)` 驱动动作选择与参数生成；任何一步失败都会截图、写出报告并以非 0 退出，`finally` 必定关闭浏览器会话。

## 动作空间

动作按权重抽取，`reload_page` 权重最低；每一步开始前都会做状态归一化（关闭设置页与悬浮面板），确保动作从干净的主工作区出发。

| 动作 | 权重 | 交互内容 |
| --- | --- | --- |
| `fill_composer_input` | 30 | 向消息输入框填入由 seed 与步号派生的确定性文本并回读校验 |
| `toggle_settings_drawer_or_modal` | 15 | 打开设置页并校验主工作区让位，再关闭设置页回到主工作区 |
| `switch_sidebar_tab_or_panel` | 15 | 打开聊天记录面板，切换收藏夹视图、返回历史视图并关闭面板 |
| `press_navigation_key` | 20 | 聚焦输入框后按键（方向键 / Home / End / Tab / Escape） |
| `resize_viewport` | 12 | 调整视口尺寸并回读确认生效 |
| `reload_page` | 8 | 刷新页面、重新安装异常监听并等待主界面完整恢复 |

## 逐步骤硬不变量

每一步交互结束后立即校验：

1. **零异常**：`window.__aiStudioVerifyErrors` 中未捕获异常为 0；`console error` 为 0，仅过滤 Emotion 开发构建的 `:nth-child` SSR 提示这一已知开发噪声。页面未声明 favicon 时浏览器自动请求 `/favicon.ico` 会产生与界面无关的 404，harness 在导航前以确定性 204 响应接管该请求，而不是过滤控制台错误。
2. **主工作区在线**：`#ai-studio-chat-root` 持续挂载、消息输入框存在，且未退回 `.bootFallback` 报错态。
3. **刷新可恢复**：`reload_page` 后主工作区必须恢复就绪，且异常计数为 0。

所有等待均为带上限超时的条件轮询，不使用盲目 `sleep`。

## 故障复现流程

任意一步违背不变量时，内层会：

1. 截取故障截图 `ui-property-failure.png`；
2. 写出含 `seed`、`failedStep`、`trace`、`reproduceCommand` 的 `verify-ui-property.report.json`；
3. 向 stderr 打印可直接复现的命令并返回非 0。

外层会在失败时透传退出码并继续核验租约回收。复现时直接执行打印的命令：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed <seed> --steps <steps>
```

同一 `seed` + `steps` 的动作序列、参数与校验顺序完全一致，因此失败可稳定重放。

## 留证

全部产物写入租约注入的 `EUCLI_INST_EVIDENCE_DIR`，不落在源码工作区：

- `ui-property-final.png`：全部步骤通过后的终态截图（要求大于 1KB）。
- `ui-property-failure.png`：任意不变量失败时的故障截图。
- `verify-ui-property.report.json`：结构化报告，含 `ok`、`seed`、`steps`、`webPort`、`dataDir`、`screenshot` 与逐步完整 `trace`。

`playwright-cli` 的工作目录固定为该留证目录，因此仓库根不会出现临时快照；外层编译的临时侧车也会在 `finally` 中删除。
