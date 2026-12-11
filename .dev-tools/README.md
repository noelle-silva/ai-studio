> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- `eucli-testdata/`：开发期测试数据生成器（3 套自由叠层封装、5 颗主题原子、确定性与安全回收）；用法、预设、主题清单与数据契约来源见 [eucli-testdata/README.md](eucli-testdata/README.md)。
- `general-verification-tools/`：仓库长期验证原子（静态检查、密钥扫描、测试数据真机验收与界面验收），入口与 `eucli-run` 封装编排见 [general-verification-tools/README.md](general-verification-tools/README.md)。

<!-- edm-dep: .dev-tools/adapter.toml @ 997f91243c1c -->
