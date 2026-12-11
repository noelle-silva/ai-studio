> 归属：[开发工具](../README.md)

# general-verification-tools：长期验证原子

本目录存放 `ai-studio` 的长期验证工具，一个工具一个子目录。全部工具可独立直调，并由仓根 `eucli-run.json` 的薄封装按动作名自由叠层：底层原子只做一件事，上层封装只做串行编排。

## 原子清单

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [`verify-static-lint`](verify-static-lint/README.md) | `node .dev-tools/general-verification-tools/verify-static-lint/run.mjs` | 三语言统一静态检查：`tsc --noEmit`、`eslint .`、Go `golangci-lint`、Rust `cargo clippy -- -D warnings`；`--rust-test` 复用同一零污染保护执行 Rust 单测 |
| [`verify-secret-scan`](verify-secret-scan/README.md) | `node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs` | 静态密钥扫描：以仓根 `.gitleaks.toml`（继承上游默认规则集）扫描工作树、暂存区与全量历史，命中内容强制脱敏 |
| [`verify-testdata`](verify-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-testdata/run.mjs` | 测试数据真机验收：隔离命名租约 + 真实 Go 本地侧车 + 真实 WebSocket IPC，覆盖 `showcase` 预设、增量注入、冻结异常样本反证、PNG 素材校验与 `clean` 安全回收 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档界面验收：`eucli-inst` 托管隔离的 Go 侧车与 Vite 开发服务器，无头 `playwright-cli` 完成真实界面交互与持久化回环 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：以确定性 `mulberry32(seed)` 序列驱动无头浏览器连续多步真实交互，逐步校验异常、主工作区挂载与控制台洁净度，失败输出种子、轨迹与故障截图 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档验收：临时目录组装独立桌面副本，静默拉起真实 Tauri 客户端，经 WebView2 CDP 完成运行时、静默窗口、隔离与退出回收核验 |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，封装层只按动作名串行调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-version-check` | 静态检查、密钥扫描与版本一致性 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-go` → `atom-test-rust` → `atom-test-property` → `atom-test-testdata` → `atom-test-secret-scan` | 全部构建脚本单测、前端单测、Go/Rust 单测、代码级属性测试、测试数据单测与密钥扫描单测 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 界面轻量档验收与界面级随机属性探索 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 静态、属性测试与界面轻量档的快速全链路 |
| `verify-all` | `verify-static` → `verify-unit` → `verify-ui-fast` → `atom-inst-testdata` → `atom-desktop-silent` | 整仓完整验收闭环（含测试数据真机端到端与桌面静默实机） |

测试数据相关动作：

- `atom-test-testdata`：`eucli-testdata` 单测与 `verify-testdata` 辅助断言单测；
- `atom-inst-testdata`：真实 `eucli-inst` 租约 + 真实本地侧车的测试数据端到端验收；
- `testdata-list`：列出生成器当前挂载的全部预设与主题。

底层原子除上述封装外也可按动作名单独直调：`atom-test-property`、`atom-test-testdata`、`atom-inst-testdata`、`atom-ui-light`、`atom-ui-property`、`atom-desktop-silent`。

在仓库根运行封装：

```text
eucli-run run ai-studio verify-static
```

封装统一使用 `ProcessStartInfo('cmd.exe')` `/d /c` 的无插值命令形态：只按动作名从 `eucli-run.json` 取值，不做 PowerShell 变量插值，失败立即透传退出码。因此任意封装都可以安全地嵌套引用其他封装；也可在仓库根直接以 `pwsh` 执行同名动作命令完成同样演练。

<!-- edm-dep: eucli-run.json @ 6138996dcb3c -->
