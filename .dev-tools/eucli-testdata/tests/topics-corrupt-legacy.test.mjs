import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { TestDataError } from '../engine/errors.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { createRegistry, defaultRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { corruptAndLegacyTopic } from '../topics/corrupt-and-legacy.mjs'
import { REPO_ROOT, assertSameTree, createTempDir, readJson } from './test-helpers.mjs'

const TOPIC_NAME = 'corrupt-and-legacy'
const VARIANT_NAMES = Object.freeze(['future-version', 'corrupt-meta', 'invalid-schema'])
const ALL_VARIANTS = Object.freeze([...VARIANT_NAMES, 'all-variants'])
const VARIANT_FILE_NAMES = Object.freeze([
  'meta/index.json',
  '_migrations.json',
  'chats/index.json',
  'groups/index.json',
  'providers/index.json',
])

function createCorruptLegacyRegistry() {
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic(corruptAndLegacyTopic)
  return registry
}

function variantPath(outDir, variant, fileName) {
  return path.join(outDir, variant, ...fileName.split('/'))
}

function verifyVariant(context, outDir, variant) {
  if (variant === 'corrupt-meta') {
    const metaPath = variantPath(outDir, variant, 'meta/index.json')
    const text = fs.readFileSync(metaPath, 'utf8')
    assert.throws(() => JSON.parse(text), SyntaxError)
    assert.match(text, /"ui": \{/u)
    assert.equal(text.trimEnd().endsWith('}'), false)
    const migrations = readJson(variantPath(outDir, variant, '_migrations.json'))
    assert.equal(migrations.schemaVersion, 1)
    assert.deepEqual(migrations.applied, [])
    for (const fileName of ['chats/index.json', 'groups/index.json', 'providers/index.json']) {
      assert.equal(readJson(variantPath(outDir, variant, fileName)).schemaVersion, 1)
    }
    return
  }

  const meta = readJson(variantPath(outDir, variant, 'meta/index.json'))
  const migrations = readJson(variantPath(outDir, variant, '_migrations.json'))
  assert.equal(migrations.schemaVersion, 1)
  assert.deepEqual(migrations.applied, [])

  if (variant === 'future-version') {
    assert.equal(meta.dataVersion, 999)
    assert.equal(meta.schemaVersion, context.dataSchemaVersion)
    for (const fileName of ['chats/index.json', 'groups/index.json', 'providers/index.json']) {
      assert.equal(readJson(variantPath(outDir, variant, fileName)).schemaVersion, 1)
    }
    return
  }

  if (variant === 'invalid-schema') {
    assert.equal(meta.schemaVersion, 99)
    assert.equal(meta.dataVersion, context.dataVersion)
    for (const fileName of ['chats/index.json', 'groups/index.json', 'providers/index.json']) {
      assert.equal(readJson(variantPath(outDir, variant, fileName)).schemaVersion, 1)
    }
    return
  }

  assert.fail(`未知变体：${variant}`)
}

test('主题声明为 legacy 独立原始主题并自动注册进默认注册表', () => {
  assert.equal(corruptAndLegacyTopic.name, TOPIC_NAME)
  assert.equal(corruptAndLegacyTopic.category, 'legacy')
  assert.equal(corruptAndLegacyTopic.standaloneRaw, true)
  assert.equal(typeof corruptAndLegacyTopic.generate, 'function')

  const registered = defaultRegistry.listTopics().find((topic) => topic.name === TOPIC_NAME)
  assert.ok(registered)
  assert.equal(registered.category, 'legacy')
  assert.equal(registered.standaloneRaw, true)
})

test('与常规主题混跑及 --append 均被引擎明确拒绝', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-reject')
  const registry = createCorruptLegacyRegistry()

  const mixedDir = path.join(workspace, 'mixed')
  assert.throws(
    () => generate({ outDir: mixedDir, topics: [TOPIC_NAME, 'base'] }, registry),
    /禁止与常规主题/u,
  )
  assert.equal(fs.existsSync(mixedDir), false)

  const appendDir = path.join(workspace, 'append')
  assert.throws(
    () => generate({ outDir: appendDir, mode: 'append', topics: [TOPIC_NAME] }, registry),
    /不支持 --append/u,
  )
  assert.equal(fs.existsSync(appendDir), false)
})

test('全部输入形式的落盘路径、冻结内容与两次运行逐字节一致', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-inputs')
  const registry = createCorruptLegacyRegistry()
  const inputCases = [
    { id: 'all-variants', spec: '{"variant":"all-variants"}', variants: VARIANT_NAMES },
    { id: 'default', spec: null, variants: VARIANT_NAMES },
    ...VARIANT_NAMES.map((variant) => ({
      id: `single-${variant}`,
      spec: JSON.stringify({ variant }),
      variants: [variant],
    })),
  ]

  for (const inputCase of inputCases) {
    const firstDir = path.join(workspace, `${inputCase.id}-first`)
    const secondDir = path.join(workspace, `${inputCase.id}-second`)
    const request = { topics: [TOPIC_NAME], outDir: firstDir }
    if (inputCase.spec !== null) request.customSpecRaw = inputCase.spec

    const first = generate(request, registry)
    const second = generate({ ...request, outDir: secondDir }, registry)

    assert.deepEqual(first.topics, [TOPIC_NAME])
    assert.equal(first.counts[TOPIC_NAME].variants, inputCase.variants.length)
    assert.equal(first.counts[TOPIC_NAME].files, inputCase.variants.length * 5)
    assert.deepEqual(second.counts, first.counts)
    assertSameTree(firstDir, secondDir)

    assert.deepEqual(fs.readdirSync(firstDir).sort(), ['.testdata-manifest.json', ...inputCase.variants].sort())
    const variantTopLevelEntries = [...new Set(VARIANT_FILE_NAMES.map((name) => name.split('/')[0]))].sort()
    for (const variant of inputCase.variants) {
      assert.deepEqual(fs.readdirSync(path.join(firstDir, variant)).sort(), variantTopLevelEntries)
      verifyVariant(first, firstDir, variant)
    }
  }
})

test('未知变体、坏 JSON 与非对象规格均显式报错并列出全部合法变体', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-errors')
  const registry = createCorruptLegacyRegistry()
  const cases = [
    { id: 'unknown', raw: '{"variant":"mystery"}', pattern: /未知变体/u },
    { id: 'bad-json', raw: '{"variant":', pattern: /不是合法 JSON/u },
    { id: 'non-object', raw: '["future-version"]', pattern: /JSON 对象/u },
    { id: 'non-string', raw: '{"variant":42}', pattern: /必须是字符串/u },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.id)
    let captured = null
    assert.throws(
      () => generate({ topics: [TOPIC_NAME], outDir, customSpecRaw: item.raw }, registry),
      (error) => {
        captured = error
        assert.ok(error instanceof TestDataError)
        assert.match(error.message, item.pattern)
        for (const variantName of ALL_VARIANTS) {
          assert.ok(error.message.includes(variantName), `错误消息应列出合法变体：${variantName}`)
        }
        return true
      },
    )
    assert.ok(captured)
    assert.equal(fs.existsSync(outDir), false)
  }
})

test('clean 依据清单彻底回收含全部变体子目录的输出目录', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-clean')
  const registry = createCorruptLegacyRegistry()
  const outDir = path.join(workspace, 'out')
  generate({ topics: [TOPIC_NAME], outDir }, registry)

  for (const variant of VARIANT_NAMES) {
    assert.ok(fs.existsSync(path.join(outDir, variant)))
  }
  assert.ok(fs.existsSync(path.join(outDir, '.testdata-manifest.json')))

  const result = clean({ outDir, root: REPO_ROOT })
  assert.equal(result.ok, true)
  assert.equal(result.batches, 1)
  assert.equal(fs.existsSync(outDir), false)
})
