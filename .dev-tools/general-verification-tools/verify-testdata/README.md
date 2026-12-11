> 归属：[长期验证原子](../README.md)

# verify-testdata：测试数据生成器真机端到端验收

把 `eucli-testdata` 生成的数据灌入 `eucli-inst` 命名租约，拉起真实编译的 `backend-go` 本地侧车与 `dev-web` 轻量托管实例，经真实 WebSocket IPC 逐项核验供应商、角色、角色会话包、群聊、偏好标记与 PNG 参考图素材；再用冻结异常样本对真实侧车做反证，最后验证 `clean` 的安全回收与源码零污染。

## 前置条件

- Node 22+（使用原生全局 `WebSocket` 与 `fetch`）；
- Go 工具链可执行 `go -C backend-go build`；
- `eucli-inst-server` 正在运行，`eucli-inst` 已在 PATH 中；
- 仓库依赖已安装（`dev-web` 托管需要 `node_modules/vite`）。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

全部检查通过时退出码为 `0`，逐项打印 `PASS` 与最终汇总；任一失败以 `1` 退出并打印失败原因。

## 场景 A：真实租约 + 真实本地侧车 IPC

1. 现场编译最新 `backend-go` 侧车到系统临时目录（`os.tmpdir()` 下独立目录，结束时彻底清理）。
2. 以唯一命名租约申请 `eucli-inst` 隔离目录，向 `data` 目录写入两批测试数据：
   - `--preset showcase`：3 家本地占位供应商、3 个角色、6 个角色会话包、2 个群聊与 5 张 1×1 PNG 参考图；
   - `--append --topics custom-inject --custom-json '{"meta":{"settings":{"e2eMarker":"verified-ok"}}}'`。
3. 通过 `eucli-inst up` 拉起 `dev-web` 轻量托管实例，读取 `http://127.0.0.1:<port.web>/__ai_studio_dev_endpoint` 取得侧车 WebSocket 地址、会话令牌与 `dataDir`。
4. 按 `backend-go/main.go` 的真实帧协议逐项断言：
   - `aiChat.healthCheck`：`status === "ok"`；
   - `studio.bootstrap`：`schemaVersion` 等于生成器解析出的 `aiStudioDataVersion`，`providers` 数量与 `providers/index` 一致；
   - `studio.provider.list`：供应商 ID 顺序与 `providers/index` 完全一致，地址为本地占位地址、密钥为占位格式；
   - `studio.conversation.list`：返回数组（当前侧车以 split storage 为准，列表为空）；
   - `aiChat.storageGet("chats/index")`：角色顺序与文件夹映射完整；
   - `aiChat.storageGet("roles/<folder>/role")`、`aiChat.storageGet("chats/<folder>/index")`、`aiChat.storageGet("chats/<folder>/<chat>/chat")`：角色、会话索引与多轮富文本/代码块会话包逐项匹配；
   - `aiChat.storageGet("groups/index")`、群组文件与 `groups/<folder>/chats/<chat>`：群聊数据可读；
   - `aiChat.storageGet("meta/index")`：`settings.e2eMarker === "verified-ok"` 且 `dataVersion` 与生成器一致；
   - 数据目录内恰好 5 张 PNG，全部通过文件头魔数校验。
5. `eucli-inst down` 后断言 `protectReport.clean === true`，释放租约后断言 `eucli-inst ls --json` 不含本次租约。

## 场景 B：冻结异常样本反证与 `clean` 回收

1. 在系统临时目录运行 `eucli-testdata generate --topics corrupt-and-legacy --json`。
2. 以 `FW_APP_DATA_DIR=<tmp>/future-version` 启动真实侧车，断言进程非零退出且 stderr 明确报告「存储数据版本过高」与高版本号 `999`。
3. 以 `FW_APP_DATA_DIR=<tmp>/corrupt-meta` 启动真实侧车，断言进程非零退出且 stderr 指向 JSON 解析失败，同时 `meta/index.json` 的原损坏字节未被静默覆盖。
4. 以 `FW_APP_DATA_DIR=<tmp>/invalid-schema` 启动真实侧车，断言 stderr 报告「存储索引损坏」。
5. 执行 `eucli-testdata clean --out <tmp> --json`，断言 `ok: true`、`removed: true` 且目录彻底消失；再对普通目录执行 `clean`，断言退出码 `1` 且原文件完好。

## 收尾与零污染

- 命名租约在 `finally` 中保证 `down` 与 `lease release`，即使中途失败也不残留实例；
- 临时侧车与临时样本目录全部落在 `os.tmpdir()`，`finally` 中递归删除；
- 运行前后比对 `git status --porcelain=v1 --untracked-files=all`，断言源码工作区零变化。

## 备注

- 场景 A 只验证客户端数据与本地侧车的真实读取链路，不依赖 eucli-box 在线；
- PNG 参考图按文件头魔数校验，真实图片读取接口需要可用的连接身份，不在本原子范围内。
