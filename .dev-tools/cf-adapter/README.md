# cf-adapter（ai-studio 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试。

## 契约 3 子命令（`eucli-cf` 调用）

`deps`、`build`、`start`、`health`、`stop`、`seed`、`test` 七个动作由 `eucli-cf` 注入 `EUCLI_CF_*` 环境变量后调用，stdout 统一输出 `{"status":"ok"}` 回执。

## `package`：正式发布打包（供 `eucli-run` / 发布链路调用）

调用方式：

```text
eucli-cf exec --branch <分支> -- node .dev-tools/cf-adapter/index.mjs package
```

行为要点：

- 依赖与 `verify` 共用空间级 `node_modules` 快照（锁文件一致时直接挂载）。
- 使用**真实 Release 档位**编译（独立 `release-cargo-target`，不继承 `verify` 的 `fastVerify` 降级变量，仅复用 `CARGO_HOME`、`npm_config_cache`、`GOMODCACHE`、`GOCACHE`、空间级 `sccache` 与 `rust-lld`）。
- 依次执行 `npm run build:ui` 与 `cargo build --release --manifest-path src-tauri/Cargo.toml`。
- 装配产物到 `release-stage/package`，写入运行时清单 `fw-app.json`，校验 Windows exe 元数据，再打原始 ZIP 到当前分支构建区的 `release-out/`。
- **stdout 契约与契约 3 不同**：只写一行紧凑 JSON，不包 `{ status: 'ok' }`；所有日志走 stderr：

```json
{"appId":"ai-studio","version":"0.1.10","zipName":"ai-studio-0.1.10-windows.zip","zipPath":"<绝对路径>","sha256":"<64位小写hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
```

失败时错误写入 stderr 并以退出码 `1` 结束。构建结束后会清理工作树中间产物并恢复被工具链改写的行尾。

## `run-ephemeral.mjs`：`eucli-run.json` 的临时分支隔离调度

仅使用 Node 内置模块，不读写工作树内的任何文件，也不写 C 盘临时目录。三个子命令：

| 子命令 | 作用 |
| --- | --- |
| `package` | 开出 `000-ephemeral/pkg-<ts>-<pid>` 临时分支，在分支内执行上面的 `package`，成功时把 `branch` 字段合并进回执输出，**暂不退役**临时分支，等待发布链路收尾 |
| `package-cleanup [branch]` | 退役指定临时分支；省略参数时扫描 `eucli-cf status` 中所有 `000-ephemeral/pkg-` 分支逐一退役，输出 `{"status":"ok","retired":[...]}` |
| `test` | 开出 `000-ephemeral/test-<ts>-<pid>` 临时分支并在其中执行 `npm run test`，无论成败都在 `finally` 中退役该分支 |

`package` 失败（打包失败、回执非法或缺少 `zipPath`）时会立即退役刚创建的临时分支再以退出码 `1` 退出，避免泄漏工作树与运行区。

标准发布链路（`fw-release-protocol publish --app ai-studio --build`）：

```text
eucli-run run ai-studio package        # 打包，回执含 zipPath / sha256 / branch
...                                    # 封商店包、离线校验、上传
eucli-run run ai-studio package-cleanup -- <branch>   # 无论发布成败都清理临时分支
```
