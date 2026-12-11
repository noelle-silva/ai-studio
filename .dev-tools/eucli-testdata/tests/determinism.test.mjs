import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createTopicRNG } from '../engine/prng.mjs'
import { createRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import '../topics/bulk-conversations.mjs'
import '../topics/workspace-showcase.mjs'
import '../presets.mjs'
import { assertSameTree, createTempDir } from './test-helpers.mjs'

function sampleSequence(rng, length) {
  const values = []
  for (let index = 0; index < length; index += 1) {
    values.push(rng.next())
  }
  return values
}

test('相同 (seed, batchIndex, topicName) 产出逐位一致的随机序列', () => {
  const first = createTopicRNG(20261211, 3, 'demo-topic')
  const second = createTopicRNG(20261211, 3, 'demo-topic')
  assert.deepEqual(sampleSequence(first, 32), sampleSequence(second, 32))

  const otherSeed = createTopicRNG(20261212, 3, 'demo-topic')
  const otherBatch = createTopicRNG(20261211, 4, 'demo-topic')
  const otherTopic = createTopicRNG(20261211, 3, 'other-topic')
  const baseline = createTopicRNG(20261211, 3, 'demo-topic')
  assert.notDeepEqual(sampleSequence(otherSeed, 8), sampleSequence(baseline, 8))
  assert.notDeepEqual(sampleSequence(otherBatch, 8), sampleSequence(createTopicRNG(20261211, 3, 'demo-topic'), 8))
  assert.notDeepEqual(sampleSequence(otherTopic, 8), sampleSequence(createTopicRNG(20261211, 3, 'demo-topic'), 8))
})

test('随机源各方法遵守取值界限', () => {
  const rng = createTopicRNG(7, 1, 'bounds')
  for (let index = 0; index < 200; index += 1) {
    const unit = rng.next()
    assert.ok(unit >= 0 && unit < 1)

    const bounded = rng.int(10)
    assert.ok(Number.isInteger(bounded) && bounded >= 0 && bounded < 10)

    const ranged = rng.intRange(-3, 3)
    assert.ok(Number.isInteger(ranged) && ranged >= -3 && ranged <= 3)

    const picked = rng.pick(['a', 'b', 'c'])
    assert.ok(['a', 'b', 'c'].includes(picked))
  }
  assert.throws(() => rng.int(0), /大于等于 1/u)
  assert.throws(() => rng.intRange(2, 1), /min 小于等于 max/u)
  assert.throws(() => rng.pick([]), /非空数组/u)
})

test('相同种子与参数在两个目录生成的产物逐字节一致', (t) => {
  const workspace = createTempDir(t, 'deterministic')
  const outA = path.join(workspace, 'a')
  const outB = path.join(workspace, 'b')
  generate({ outDir: outA, preset: 'showcase', seed: 20261211 })
  generate({ outDir: outB, preset: 'showcase', seed: 20261211 })
  assertSameTree(outA, outB)

  const stressA = path.join(workspace, 'stress-a')
  const stressB = path.join(workspace, 'stress-b')
  generate({ outDir: stressA, preset: 'stress-chats', seed: 7, scale: 2 })
  generate({ outDir: stressB, preset: 'stress-chats', seed: 7, scale: 2 })
  assertSameTree(stressA, stressB)
})

test('不同种子会改变展示态产物字节', (t) => {
  const workspace = createTempDir(t, 'seed-diff')
  const outA = path.join(workspace, 'a')
  const outB = path.join(workspace, 'b')
  generate({ outDir: outA, preset: 'showcase', seed: 42 })
  generate({ outDir: outB, preset: 'showcase', seed: 43 })

  const providerIndexA = JSON.parse(fs.readFileSync(path.join(outA, 'providers', 'index.json'), 'utf8'))
  const providerIndexB = JSON.parse(fs.readFileSync(path.join(outB, 'providers', 'index.json'), 'utf8'))
  const folderA = providerIndexA.providerFolders[providerIndexA.providerOrder[0]]
  const folderB = providerIndexB.providerFolders[providerIndexB.providerOrder[0]]
  const providerA = JSON.parse(fs.readFileSync(path.join(outA, 'providers', folderA, 'provider.json'), 'utf8'))
  const providerB = JSON.parse(fs.readFileSync(path.join(outB, 'providers', folderB, 'provider.json'), 'utf8'))
  assert.notEqual(providerA.apiKey, providerB.apiKey)
})

test('主题可消费确定性随机源，同种子一致、异种子不同', (t) => {
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic({
    name: 'random-sample',
    category: 'synthetic',
    description: '写入确定性随机样本的测试主题',
    standaloneRaw: false,
    generate(context) {
      const values = []
      for (let index = 0; index < 16; index += 1) {
        values.push(context.rng.int(1_000_000))
      }
      fs.writeFileSync(path.join(context.outDir, 'random-sample.txt'), `${values.join(',')}\n`)
      return { counts: { samples: values.length } }
    },
  })

  const workspace = createTempDir(t, 'rng-topic')
  const outA = path.join(workspace, 'a')
  const outB = path.join(workspace, 'b')
  const outC = path.join(workspace, 'c')
  const first = generate({ outDir: outA, seed: 42, topics: ['random-sample'] }, registry)
  const second = generate({ outDir: outB, seed: 42, topics: ['random-sample'] }, registry)
  const third = generate({ outDir: outC, seed: 43, topics: ['random-sample'] }, registry)

  assertSameTree(outA, outB)
  assert.deepEqual(first.counts['random-sample'], { samples: 16 })
  assert.deepEqual(second.counts['random-sample'], { samples: 16 })

  const sampleA = fs.readFileSync(path.join(outA, 'random-sample.txt'), 'utf8')
  const sampleC = fs.readFileSync(path.join(outC, 'random-sample.txt'), 'utf8')
  assert.notEqual(sampleA, sampleC)
  assert.equal(third.batchIndex, 1)
})
