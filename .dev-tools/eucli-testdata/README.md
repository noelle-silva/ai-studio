> 归属：[开发工具](../README.md)

# eucli-testdata：ai-studio 测试数据生成器

开发期测试数据生成器：在仓库之外的独立目录里生成可重复、可核验的 `ai-studio` split storage 数据，用于空工作台基线、多角色展示态、大规模会话压力态与冻结异常反证。纯 Node ESM 实现，零第三方依赖，不修改产品源码、`package.json` 或 `pnpm-lock.yaml`。

全部 5 颗主题原子（`base` + 4 主题）与 3 套自由叠层封装均已挂载：

- 预设：`fresh-empty`、`showcase`、`stress-chats`；
- 主题：`base`、`bulk-conversations`、`corrupt-and-legacy`、`custom-inject`、`workspace-showcase`。

## 快速开始

在仓库根运行：

```powershell
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP/ai-studio-demo"
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP/ai-studio-demo" --append --json
node .dev-tools/eucli-testdata/cli.mjs clean --out "$env:TEMP/ai-studio-demo" --json
```

`generate` 的常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` | 输出目录，必填；必须是仓库之外的安全目录 |
| `--root <dir>` | 仓库根，缺省时从工具所在位置向上定位 |
| `--preset <name>` | 预设名称；与 `--topics` 同时给出时先预设后显式去重合并 |
| `--topics <a,b>` | 主题名称列表，逗号分隔 |
| `--seed <int>` | 随机种子，默认 `20261211` |
| `--scale <int>` | 生成规模，默认 `1`，必须 `>= 1` |
| `--reset` | 清空并重建本工具生成的目录 |
| `--append` | 在已有生成目录追加批次 |
| `--custom-file <path>` | 读取自定义规格原文 |
| `--custom-json <json>` | 直接提供自定义规格原文 |
| `--json` | 以 JSON 输出结果 |

退出码：成功 `0`，运行失败 `1`，参数错误 `2`。`clean --json` 额外返回 `removed`，表示目录是否真的从文件系统消失。

## 预设（自由叠层封装）

封装只声明主题组合与主题缺省值，不携带生成逻辑；`base` 由引擎自动前置，无需写入封装。

| 预设 | 主题组合 | 用途 |
| --- | --- | --- |
| `fresh-empty` | 仅引擎自动前置的 `base` | 空工作台：空拆分索引与空迁移账本 |
| `showcase` | `workspace-showcase` | 多供应商、多角色、多轮会话、群聊与 PNG 参考图展示态 |
| `stress-chats` | `workspace-showcase`、`bulk-conversations` | 展示态之上叠加按 `--scale` 放缩的大规模会话压力数据 |

## 主题原子

| 主题 | 类别 | 落盘模式 | 职责 |
| --- | --- | --- | --- |
| `base` | base | 常规 | 契约元信息、迁移账本与空拆分索引；`--append` 时只核验并复用 |
| `workspace-showcase` | curated | 常规 | 3 家本地占位供应商、3 个角色、6 个角色会话包、2 个群聊与 5 张 1×1 PNG 参考图 |
| `bulk-conversations` | synthetic | 常规 | 由 `--scale` 线性放缩的确定性角色与多轮会话集合 |
| `custom-inject` | custom | 常规 | 按 JSON 规格定向注入 `meta` 偏好标记、角色属性与会话标题 |
| `corrupt-and-legacy` | legacy | standaloneRaw | 冻结异常快照，独立成批，禁止 `--append` 或与常规主题混跑 |

`corrupt-and-legacy` 在 `<outDir>/` 下生成 3 个隔离变体目录：

- `future-version/`：`meta/index` 的 `dataVersion = 999`，触发侧车启动期高版本拒绝；
- `corrupt-meta/`：`meta/index` 被截断，触发启动期 JSON 解析失败；
- `invalid-schema/`：`meta/index` 的 `schemaVersion = 99`，触发启动期格式拒绝。

可通过 `--custom-json '{"variant":"future-version"}'` 只生成指定变体；`{"variant":"all-variants"}` 与缺省等价。

## 单仓用法

```powershell
# 空工作台
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP/ai-studio-fresh" --preset fresh-empty --json

# 展示态
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP/ai-studio-showcase" --preset showcase --json

# 追加偏好标记（批次 2），与既有数据共存
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP/ai-studio-showcase" --append `
  --topics custom-inject --custom-json '{"meta":{"settings":{"demoMarker":"ready"}}}' --json

# 大规模会话压力态
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP/ai-studio-stress" --preset stress-chats --scale 3 --json

# 冻结异常样本（独立目录，不支持 --append）
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP/ai-studio-legacy" --topics corrupt-and-legacy --json
```

`custom-inject` 规格示例：

```json
{
  "meta": { "settings": { "demoMarker": "ready" } },
  "roles": { "role-b001-01": { "name": "自定义角色名" } },
  "chats": { "chat-b001-r01-c01": { "title": "自定义会话标题" } }
}
```

- `meta` 只允许 `ui`、`settings`、`favorites`，深合并覆写；契约版本与基准时间由引擎维护，禁止覆写；
- `roles` 按真实角色 ID 定向合并角色属性（`name`、`avatar`、`avatarImage`、`systemPrompt`、`temperature`、`modelRef`）；
- `chats` 按真实会话 ID 定向改写标题，并同步刷新对应索引的 `chatMetas` 与 `chatUpdatedAt`；
- 所有目标在写入前统一校验并生成合并计划，任一失败都不落盘半成品。

## 数据契约来源

所有文件名、字段名与契约版本号均以本仓真实源码为准，引擎不硬编码版本数字：

- `backend-go/migration_runner.go`：`aiStudioSchemaVersion`、`aiStudioDataVersion`、`_migrations` 迁移账本结构；
- `backend-go/main.go`：`storagePathForKey` 以「存储键 + `.json`」落盘；
- `backend-go/split_indexes.go`、`backend-go/chat_storage_prepare.go`：`meta/index`、`chats/index`、`chats/<folder>/index`、`chats/<folder>/<chat>/chat`、`groups/index`、`groups/<folder>/chats/index`、`groups/<folder>/chats/<chat>`、`providers/index`、`providers/<folder>/provider`；
- `src/domain/storageKeys.ts`、`src/storage/splitStorage.ts`、`src/domain/chatMeta.ts`：文件夹名清洗、索引结构与 `chatMetas` 字段语义。

`engine/paths.mjs` 在每次运行时解析 `backend-go/migration_runner.go` 中的两个整数常量；分支升级数据版本后生成器自动跟随。

## 输出结构

常规主题在 `fresh` / `reset` 批次写入：

```text
<outDir>/
  .testdata-manifest.json
  meta/index.json
  _migrations.json
  chats/index.json
  chats/<角色文件夹>/index.json
  chats/<角色文件夹>/<会话 ID>/chat.json
  chats/<角色文件夹>/<会话 ID>/images/ref-image.png    # showcase 写入
  groups/index.json
  groups/<群组文件夹>/group.json
  groups/<群组文件夹>/chats/index.json
  groups/<群组文件夹>/chats/<群聊 ID>.json
  groups/<群组文件夹>/chats/<群聊 ID>/images/ref-image.png
  providers/index.json
  providers/<供应商文件夹>/provider.json
  roles/<角色文件夹>/role.json
```

- `meta/index.json`：`schemaVersion`、`dataVersion`、`updatedAt`（本批次确定性基准时间）、`ui`、`settings`、`favorites`；
- `_migrations.json`：`{ "schemaVersion": 1, "updatedAt": <ms>, "applied": [] }`，与 Go 侧 `migrationState` 一致；
- 拆分索引：`schemaVersion: 1` + `roleOrder`/`roleFolders`、`groupOrder`/`groupFolders`、`providerOrder`/`providerFolders`；
- 会话包与群聊的 `id`/`title`/`messages`/`branching` 与前端 `normalizeData` 的读取结构一致；
- PNG 均为 1×1 RGBA，文件名固定为 `ref-image.png`。

`append` 批次的 `base` 只核验上述基底文件存在、JSON 合法且版本与当前仓库一致，随后原样复用，绝不覆盖已有内容；其余主题按各自语义合并，并使用 `b002`、`b003` 等批次前缀避免 ID 与文件夹冲突。

清单 `.testdata-manifest.json` 由本工具独占维护：

```json
{
  "tool": "ai-studio-testdata",
  "schemaVersion": 1,
  "dataSchemaVersion": 1,
  "dataVersion": 7,
  "batches": [
    {
      "batchIndex": 1,
      "batchPrefix": "b001",
      "mode": "fresh",
      "seed": 20261211,
      "preset": "showcase",
      "topics": ["base", "workspace-showcase"],
      "counts": { "base": { "meta": 1, "migrations": 1, "indexes": 3 } }
    }
  ]
}
```

`counts` 按主题名分组，指标值均为非负整数。清单采用同目录临时文件 + 原子重命名落盘。

## 确定性

- 批次基准时间固定为 `Date.UTC(2026, 0, 1) + batchIndex * 86400000`，绝不读取当前时钟；
- 每个主题的伪随机源由 `(seed, batchIndex, topicName)` 经 FNV-1a 与 mulberry32 派生，相同输入产出逐位一致的序列；
- 相同 `--seed`、相同批次与主题组合，在两个目录生成的产物逐字节一致；
- 占位供应商地址固定为本机端口，`apiKey` 统一为 `td-placeholder-key-<hash>` 占位格式，绝不触发密钥扫描。

## 安全守则

- 输出目录必须是仓库之外、文件系统根目录之外、当前用户主目录之外，且不能是当前工作目录、仓库根、仓库根的任意子路径或上级目录；
- 路径判定前先消解已存在父目录的符号链接；
- `fresh` 只接受不存在或为空的目录；
- `reset` 只接受空目录或带本工具合法清单的生成器目录；
- `clean` 只删除带本工具合法清单的目录，普通目录与外来清单一律拒绝；
- `append` 要求合法清单且数据契约版本一致；
- `fresh` / `reset` 在新建目录后若主题失败，自动回滚删除，不留半成品。

## 目录与模块

```text
.dev-tools/eucli-testdata/
  cli.mjs                   CLI 入口：挂载全部主题与预设
  presets.mjs               新增 2 套自由叠层封装
  engine/
    errors.mjs              统一错误类型
    validation.mjs          共享值校验
    atomic-file.mjs         原子落盘
    paths.mjs               仓库根定位、契约版本动态读取、输出目录守卫
    prng.mjs                确定性伪随机源
    json-merge.mjs          深合并与缺省合并
    split-storage.mjs       split storage 键名、路径、索引与 chatMetas 构造
    manifest.mjs            清单结构与读写
    lifecycle.mjs           fresh / reset / append / clean 生命周期
    png.mjs                 零依赖 PNG 二进制构造
    runner.mjs              批次上下文与主题编排
  topics/
    base.mjs                必备基底主题
    workspace-showcase.mjs  多供应商/多角色/群聊展示态主题
    bulk-conversations.mjs  确定性大规模会话主题
    custom-inject.mjs       定向注入主题
    corrupt-and-legacy.mjs  冻结异常快照主题
  tests/                    node:test 单测
```

## 主题接口

```js
{
  name: 'topic-name',
  category: 'base' | 'curated' | 'synthetic' | 'custom' | 'legacy',
  description: '主题说明',
  standaloneRaw: false,
  generate(context) {
    return { counts: { metric: 1 }, notes: ['可选说明'] }
  },
}
```

- `generate` 返回对象可省略；`counts` 为可选的非负整数指标表，`notes` 为可选的字符串说明数组；
- `standaloneRaw: true` 的主题不前置 `base`，且禁止与常规主题混跑、禁止用于 `--append`；
- 常规主题自动前置 `base`；
- 预设对象为 `{ name, description, topics, defaults? }`，`defaults` 以浅拷贝写入共享的 `context.state.presetDefaults`。

## 验证

```text
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

单测覆盖受保护路径守卫、完整生命周期、确定性、非生成器目录反证、版本不匹配拒绝、`standaloneRaw` 约束、PNG 合法性、3 套封装与 5 颗主题清单及叠加去重；`verify-testdata` 覆盖真实 `eucli-inst` 租约、真实本地侧车 IPC、冻结样本反证与 `clean` 安全回收。
