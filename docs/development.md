> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 自动化验证

```powershell
go -C backend-go test ./...
cargo test --manifest-path src-tauri/Cargo.toml
pnpm exec tsc --noEmit
pnpm test
```

测试数据生成器与真机端到端验收：

```powershell
node .dev-tools/eucli-testdata/cli.mjs list --json
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

完整闭环（静态、单测、界面快检、测试数据真机与桌面静默实机）由 `eucli-run` 的 `verify-all` 动作统一编排。

<!-- edm-dep: package.json @ 6138996dcb3c -->
<!-- edm-dep: fw-app.json @ c26785c45b6d -->
