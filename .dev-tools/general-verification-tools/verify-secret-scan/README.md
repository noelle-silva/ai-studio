> 归属：[长期验证原子](../README.md)

# verify-secret-scan：静态密钥扫描

以仓库根 `.gitleaks.toml`（显式继承 gitleaks 官方默认规则集）为唯一配置，对工作树、git 暂存区与全量历史执行静态密钥扫描；全部命令强制携带 `--config`、`--no-banner` 与 `--redact`，命中内容在日志中脱敏。

## 前置条件

- Node 22+；
- `gitleaks` 8.x 可执行文件：加入 `PATH`，或通过 `GITLEAKS_BIN` 环境变量 / `--gitleaks-bin` 参数指定。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs
```

全部步骤通过时退出码为 `0`，逐段打印耗时汇总；任一步非零退出立即失败并以 `1` 退出。

## 参数

| 参数 | 说明 |
| --- | --- |
| `--root <dir>` | 目标仓库根，默认由脚本位置上溯 3 级得到；该目录必须同时存在 `fw-app.json` 与 `.gitleaks.toml`，否则显式拒绝 |
| `--gitleaks-bin <path>` | gitleaks 可执行文件；缺省按 `--gitleaks-bin` > `GITLEAKS_BIN` 环境变量 > `PATH` 查找 `gitleaks` 的顺序定位 |
| `--mode <mode>` | 扫描范围：`all`（默认）、`dir`、`staged`、`git` |
| `-h` / `--help` | 打印中文用法并以退出码 `0` 退出 |

## 三大扫描模式

| 模式 | 实际命令 | 用途 |
| --- | --- | --- |
| `dir` | `gitleaks dir --config <cfg> --no-banner --redact <root>` | 扫描当前工作树文件 |
| `staged` | `gitleaks git --config <cfg> --no-banner --redact --staged <root>` | 扫描 git 暂存区变更，适合提交前自查 |
| `git` | `gitleaks git --config <cfg> --no-banner --redact --log-opts=--all <root>` | 扫描全量历史提交 |

`all` 依次执行 `dir` → `staged` → `git`，任一步失败立即中止并透传非零退出码。

## 最小白名单纪律

`.gitleaks.toml` 的 `[allowlist]` 只排除非源码的构建 / 依赖 / 运行时目录与编译二进制（对齐 `.gitignore`，例如 `node_modules/`、`src-tauri/target/`、`dist/`、`data/`、`*.exe` 等），每一项都附有中文理由。

- 严禁把测试目录（如 `src/**/*.test.*`、`scripts/tests/`）整体加入排除列表：测试样本同样属于需要守护的源码；
- 白名单路径正则以 `[\\/]` 同时接受 `/` 与 `\`，保证 git 模式与 Windows 本地目录模式一致；
- 规则集始终继承上游官方默认规则，不靠自定义规则或内联豁免掩盖真实命中。

## 反证验证方法

单测包含强制负向反证：在 `os.tmpdir()` 下创建临时目录，运行期分段拼接一把符合真实 GitHub PAT 格式的合成陷阱凭据并写入临时文件，再用仓库真实 `.gitleaks.toml` 执行 `gitleaks dir`。断言退出码非 0（确实拦下）且输出不含完整明文（`--redact` 生效）；临时目录在 `finally` 中彻底清理。

```text
node --test ".dev-tools/general-verification-tools/verify-secret-scan/**/*.test.mjs"
```
