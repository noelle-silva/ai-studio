import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PRESET_NAME,
  TOPIC_CATEGORIES,
  createRegistry,
  defaultRegistry,
  registerPreset,
  registerTopic,
  resolvePlan,
} from '../engine/registry.mjs'
import { registerBaseTopic } from '../topics/base.mjs'

function createTopic(name, overrides = {}) {
  return {
    name,
    category: 'custom',
    description: `${name} 测试主题`,
    standaloneRaw: false,
    generate() {
      return { counts: {} }
    },
    ...overrides,
  }
}

function createDemoRegistry() {
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic(createTopic('alpha', { category: 'curated' }))
  registry.registerTopic(createTopic('beta', { category: 'synthetic' }))
  registry.registerPreset({
    name: 'demo',
    description: '演示预设',
    topics: ['alpha', 'base'],
    defaults: { disconnected: true },
  })
  return registry
}

test('默认注册表预注册 fresh-empty 并自动前置 base', () => {
  assert.ok(TOPIC_CATEGORIES.includes('base'))
  assert.deepEqual(defaultRegistry.listTopics().map((topic) => topic.name), ['base'])
  assert.deepEqual(defaultRegistry.listPresets().map((preset) => preset.name), [DEFAULT_PRESET_NAME])

  const plan = resolvePlan()
  assert.equal(plan.preset.name, DEFAULT_PRESET_NAME)
  assert.deepEqual(plan.topicNames, ['base'])
  assert.deepEqual(plan.topics.map((topic) => topic.name), ['base'])
})

test('预设与显式 topics 先预设后显式去重合并，base 始终前置', () => {
  const registry = createDemoRegistry()
  const plan = registry.resolvePlan({ preset: 'demo', topics: ['base', 'beta', 'beta'] })
  assert.equal(plan.preset.name, 'demo')
  assert.deepEqual(plan.preset.topics, ['alpha', 'base'])
  assert.deepEqual(plan.preset.defaults, { disconnected: true })
  assert.deepEqual(plan.topicNames, ['base', 'alpha', 'beta'])
})

test('未指定预设时不会隐式套用 fresh-empty', () => {
  const registry = createDemoRegistry()
  const plan = registry.resolvePlan({ topics: ['beta'] })
  assert.equal(plan.preset, null)
  assert.deepEqual(plan.topicNames, ['base', 'beta'])

  const emptyExplicit = registry.resolvePlan({ topics: [] })
  assert.equal(emptyExplicit.preset, null)
  assert.deepEqual(emptyExplicit.topicNames, ['base'])
})

test('standaloneRaw 主题独立成批且禁止与常规主题混跑', () => {
  const registry = createDemoRegistry()
  registry.registerTopic(createTopic('raw-pack', { standaloneRaw: true }))

  const standalonePlan = registry.resolvePlan({ topics: ['raw-pack'] })
  assert.deepEqual(standalonePlan.topicNames, ['raw-pack'])

  assert.throws(
    () => registry.resolvePlan({ topics: ['raw-pack', 'alpha'] }),
    /standaloneRaw 主题（raw-pack）禁止与常规主题（alpha）混跑/u,
  )
  assert.throws(() => registry.resolvePlan({ topics: ['raw-pack', 'base'] }), /禁止与常规主题/u)
})

test('重复注册与非法分类立即抛错', () => {
  const registry = createRegistry()
  registerBaseTopic(registry)
  assert.throws(() => registerBaseTopic(registry), /主题重复注册：base/u)
  assert.throws(
    () => registry.registerTopic(createTopic('bad-category', { category: 'unknown' })),
    /分类「unknown」非法/u,
  )
  assert.throws(
    () => registry.registerTopic(createTopic('bad-name!')),
    /字母、数字、下划线或连字符/u,
  )
  assert.throws(
    () => registry.registerTopic({ ...createTopic('no-generate'), generate: undefined }),
    /generate 函数/u,
  )
  registry.registerPreset({ name: 'p1', description: 'x', topics: [] })
  assert.throws(
    () => registry.registerPreset({ name: 'p1', description: 'x', topics: [] }),
    /预设重复注册/u,
  )
})

test('预设重复与非法 defaults 抛错', () => {
  const registry = createRegistry()
  registry.registerPreset({ name: 'p1', description: 'x', topics: [] })
  assert.throws(
    () => registry.registerPreset({ name: 'p1', description: 'x', topics: [] }),
    /预设重复注册：p1/u,
  )
  assert.throws(
    () => registry.registerPreset({ name: 'p2', description: 'x', topics: [], defaults: [] }),
    /defaults 必须是对象/u,
  )
})

test('未知预设、未知主题与缺失 base 抛错', () => {
  const registry = createDemoRegistry()
  assert.throws(() => registry.resolvePlan({ preset: 'missing' }), /未注册的预设：missing/u)
  assert.throws(() => registry.resolvePlan({ topics: ['missing'] }), /未注册的主题：missing/u)

  const bareRegistry = createRegistry()
  bareRegistry.registerTopic(createTopic('only-topic'))
  assert.throws(() => bareRegistry.resolvePlan({ topics: ['only-topic'] }), /base 尚未注册/u)
})

test('列表输出稳定排序且只含声明字段', () => {
  const registry = createDemoRegistry()
  assert.deepEqual(registry.listTopics().map((topic) => topic.name), ['alpha', 'base', 'beta'])
  assert.deepEqual(registry.listTopics()[0], {
    name: 'alpha',
    category: 'curated',
    description: 'alpha 测试主题',
    standaloneRaw: false,
  })
  assert.deepEqual(registry.listPresets().map((preset) => preset.name), ['demo'])
})

test('顶层注册函数作用于默认注册表', () => {
  const name = 'default-registry-check'
  assert.equal(registerTopic(createTopic(name)), defaultRegistry)
  assert.ok(defaultRegistry.listTopics().some((topic) => topic.name === name))

  assert.equal(
    registerPreset({ name: 'default-preset-check', description: '检查', topics: [name] }),
    defaultRegistry,
  )
  assert.ok(defaultRegistry.listPresets().some((preset) => preset.name === 'default-preset-check'))
})
