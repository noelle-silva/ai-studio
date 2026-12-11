import { registerPreset } from './engine/registry.mjs'

// 自由叠层封装：预设只声明「主题组合 + 主题缺省值」，
// 不携带任何生成逻辑，具体产物完全由被引用的主题原子负责。
// fresh-empty 已在 engine/registry.mjs 预注册，这里只登记新增两套。

registerPreset({
  name: 'showcase',
  description: '多供应商、多角色、多轮会话、群聊与 PNG 参考图展示态',
  topics: ['workspace-showcase'],
})

registerPreset({
  name: 'stress-chats',
  description: '展示态之上叠加按 --scale 放缩的大规模会话压力数据',
  topics: ['workspace-showcase', 'bulk-conversations'],
})
