import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  MANIFEST_FILE,
  createManifest,
  manifestPath,
  readManifest,
  validateManifest,
  writeManifest,
} from '../engine/manifest.mjs'
import { createTempDir } from './test-helpers.mjs'

function createValidManifest() {
  const manifest = createManifest({ dataSchemaVersion: 1, dataVersion: 7 })
  manifest.batches.push({
    batchIndex: 1,
    batchPrefix: 'b001',
    mode: 'fresh',
    seed: 20261211,
    preset: 'fresh-empty',
    topics: ['base'],
    counts: { base: { meta: 1, migrations: 1, indexes: 3 } },
  })
  return manifest
}

test('清单创建、校验、原子写入与读取回环', (t) => {
  const workspace = createTempDir(t, 'manifest')
  const outDir = path.join(workspace, 'out')
  fs.mkdirSync(outDir)

  assert.equal(readManifest(outDir), null)

  const manifest = createValidManifest()
  assert.equal(manifest.tool, 'ai-studio-testdata')
  assert.equal(validateManifest(manifest), true)
  assert.deepEqual(writeManifest(outDir, manifest), manifest)
  assert.deepEqual(readManifest(outDir), manifest)

  const entries = fs.readdirSync(outDir)
  assert.deepEqual(entries, [MANIFEST_FILE])
  assert.equal(entries.some((name) => name.includes('.tmp-')), false)
  assert.equal(manifestPath(outDir), path.join(outDir, MANIFEST_FILE))
})

test('清单结构非法时立即抛错', () => {
  const mutate = (fn) => {
    const manifest = createValidManifest()
    fn(manifest)
    return manifest
  }

  assert.throws(() => validateManifest(mutate((m) => { m.tool = 'other' })), /tool/u)
  assert.throws(() => validateManifest(mutate((m) => { m.schemaVersion = 2 })), /schemaVersion/u)
  assert.throws(() => validateManifest(mutate((m) => { m.dataSchemaVersion = 0 })), /正整数/u)
  assert.throws(() => validateManifest(mutate((m) => { m.dataVersion = '1' })), /正整数/u)
  assert.throws(() => validateManifest(mutate((m) => { m.batches = {} })), /数组/u)
  assert.throws(() => validateManifest(mutate((m) => { m.batches[0].batchIndex = 2 })), /batchIndex/u)
  assert.throws(() => validateManifest(mutate((m) => { m.batches[0].batchPrefix = 'b002' })), /batchPrefix/u)
  assert.throws(() => validateManifest(mutate((m) => { m.batches[0].mode = 'merge' })), /mode 非法/u)
  assert.throws(() => validateManifest(mutate((m) => { m.batches[0].seed = 1.5 })), /seed/u)
  assert.throws(() => validateManifest(mutate((m) => { m.batches[0].topics = [] })), /topics/u)
  assert.throws(
    () => validateManifest(mutate((m) => { m.batches[0].topics = ['base', 'base'] })),
    /重复主题/u,
  )
  assert.throws(
    () => validateManifest(mutate((m) => { m.batches[0].counts = { base: { meta: -1 } } })),
    /非负安全整数/u,
  )
  assert.throws(
    () => validateManifest(mutate((m) => { m.batches[0].counts = [] })),
    /counts 必须是对象/u,
  )
})

test('损坏 JSON 清单读取时明确报错', (t) => {
  const workspace = createTempDir(t, 'manifest-broken')
  fs.writeFileSync(path.join(workspace, MANIFEST_FILE), '{ not json')
  assert.throws(() => readManifest(workspace), /不是合法 JSON/u)
})
