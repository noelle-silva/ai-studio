import { TestDataError } from './errors.mjs'

export const TOPIC_CATEGORIES = Object.freeze(['base', 'curated', 'synthetic', 'custom', 'legacy'])
export const DEFAULT_PRESET_NAME = 'fresh-empty'

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u

function compareNames(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function assertName(value, label) {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new TestDataError(`${label} 必须由字母、数字、下划线或连字符组成`)
  }
  return value
}

function assertTopic(topic) {
  if (topic === null || typeof topic !== 'object' || Array.isArray(topic)) {
    throw new TestDataError('主题必须是对象')
  }
  assertName(topic.name, '主题 name')
  if (!TOPIC_CATEGORIES.includes(topic.category)) {
    throw new TestDataError(
      `主题「${topic.name}」的分类「${String(topic.category)}」非法；合法分类：${TOPIC_CATEGORIES.join('、')}`,
    )
  }
  if (typeof topic.description !== 'string' || topic.description.trim() === '') {
    throw new TestDataError(`主题「${topic.name}」必须提供非空 description`)
  }
  if (typeof topic.standaloneRaw !== 'boolean') {
    throw new TestDataError(`主题「${topic.name}」的 standaloneRaw 必须是布尔值`)
  }
  if (typeof topic.generate !== 'function') {
    throw new TestDataError(`主题「${topic.name}」必须提供 generate 函数`)
  }
}

function assertPreset(preset) {
  if (preset === null || typeof preset !== 'object' || Array.isArray(preset)) {
    throw new TestDataError('预设必须是对象')
  }
  assertName(preset.name, '预设 name')
  if (typeof preset.description !== 'string' || preset.description.trim() === '') {
    throw new TestDataError(`预设「${preset.name}」必须提供非空 description`)
  }
  if (!Array.isArray(preset.topics)) {
    throw new TestDataError(`预设「${preset.name}」的 topics 必须是字符串数组`)
  }
  const seenTopics = new Set()
  for (const topicName of preset.topics) {
    assertName(topicName, `预设「${preset.name}」的 topics 项`)
    if (seenTopics.has(topicName)) {
      throw new TestDataError(`预设「${preset.name}」的 topics 包含重复主题：${topicName}`)
    }
    seenTopics.add(topicName)
  }
  if (preset.defaults !== undefined) {
    if (preset.defaults === null || typeof preset.defaults !== 'object' || Array.isArray(preset.defaults)) {
      throw new TestDataError(`预设「${preset.name}」的 defaults 必须是对象`)
    }
  }
}

function normalizeRequestTopics(rawTopics) {
  if (rawTopics === undefined) return undefined
  if (!Array.isArray(rawTopics)) {
    throw new TestDataError('topics 必须是字符串数组')
  }
  const topics = []
  for (const item of rawTopics) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new TestDataError('topics 的每一项必须是非空字符串')
    }
    const name = item.trim()
    if (!topics.includes(name)) topics.push(name)
  }
  return topics
}

function copyPreset(preset) {
  return {
    name: preset.name,
    description: preset.description,
    topics: [...preset.topics],
    defaults: preset.defaults ? { ...preset.defaults } : null,
  }
}

export function createRegistry() {
  const topics = new Map()
  const presets = new Map()

  const registry = {
    registerTopic(topic) {
      assertTopic(topic)
      if (topics.has(topic.name)) {
        throw new TestDataError(`主题重复注册：${topic.name}`)
      }
      topics.set(topic.name, topic)
      return registry
    },

    registerPreset(preset) {
      assertPreset(preset)
      if (presets.has(preset.name)) {
        throw new TestDataError(`预设重复注册：${preset.name}`)
      }
      presets.set(preset.name, preset)
      return registry
    },

    // 预设与显式 topics 按「先预设、后显式」去重合并；
    // standaloneRaw 主题独立成批，普通主题一律把 base 前置。
    resolvePlan(request = {}) {
      if (request === null || typeof request !== 'object' || Array.isArray(request)) {
        throw new TestDataError('生成请求必须是对象')
      }
      const explicitTopics = normalizeRequestTopics(request.topics)

      let preset = null
      if (request.preset !== undefined && request.preset !== null) {
        if (typeof request.preset !== 'string' || request.preset.trim() === '') {
          throw new TestDataError('preset 必须是非空字符串')
        }
        const presetName = request.preset.trim()
        preset = presets.get(presetName) ?? null
        if (!preset) {
          throw new TestDataError(`未注册的预设：${presetName}`)
        }
      } else if (explicitTopics === undefined) {
        preset = presets.get(DEFAULT_PRESET_NAME) ?? null
      }

      const mergedNames = []
      if (preset) {
        for (const topicName of preset.topics) mergedNames.push(topicName)
      }
      if (explicitTopics) {
        for (const topicName of explicitTopics) {
          if (!mergedNames.includes(topicName)) mergedNames.push(topicName)
        }
      }

      const selected = mergedNames.map((topicName) => {
        const topic = topics.get(topicName)
        if (!topic) {
          throw new TestDataError(`未注册的主题：${topicName}`)
        }
        return topic
      })

      const standaloneTopics = selected.filter((topic) => topic.standaloneRaw)
      const regularTopics = selected.filter((topic) => !topic.standaloneRaw)
      if (standaloneTopics.length > 0 && regularTopics.length > 0) {
        throw new TestDataError(
          `standaloneRaw 主题（${standaloneTopics.map((topic) => topic.name).join('、')}）` +
            `禁止与常规主题（${regularTopics.map((topic) => topic.name).join('、')}）混跑`,
        )
      }

      let resolvedTopics
      if (standaloneTopics.length > 0) {
        resolvedTopics = standaloneTopics
      } else {
        const baseTopic = topics.get('base')
        if (!baseTopic) {
          throw new TestDataError('常规主题运行需要 base 主题，但 base 尚未注册')
        }
        resolvedTopics = [baseTopic, ...regularTopics.filter((topic) => topic.name !== 'base')]
      }

      return {
        preset: preset ? copyPreset(preset) : null,
        topics: resolvedTopics,
        topicNames: resolvedTopics.map((topic) => topic.name),
      }
    },

    listTopics() {
      return [...topics.values()]
        .map((topic) => ({
          name: topic.name,
          category: topic.category,
          description: topic.description,
          standaloneRaw: topic.standaloneRaw,
        }))
        .sort((left, right) => compareNames(left.name, right.name))
    },

    listPresets() {
      return [...presets.values()]
        .map(copyPreset)
        .sort((left, right) => compareNames(left.name, right.name))
    },
  }

  return registry
}

export const defaultRegistry = createRegistry()

defaultRegistry.registerPreset({
  name: DEFAULT_PRESET_NAME,
  description: '仅铺设必备基底（base），用于空工作台数据目录',
  topics: [],
})

export function registerTopic(topic) {
  return defaultRegistry.registerTopic(topic)
}

export function registerPreset(preset) {
  return defaultRegistry.registerPreset(preset)
}

export function resolvePlan(request) {
  return defaultRegistry.resolvePlan(request)
}
