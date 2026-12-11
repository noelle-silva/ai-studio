import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { readManifest } from '../engine/manifest.mjs'
import { generate } from '../engine/runner.mjs'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

const BATCH_ONE_BASE_TIME_MS = Date.UTC(2026, 0, 1) + 86400000

const BASE_FILE_NAMES = Object.freeze([
  'meta/index.json',
  '_migrations.json',
  'chats/index.json',
  'groups/index.json',
  'providers/index.json',
])

test('fresh → append → reset → clean 全生命周期', (t) => {
  const workspace = createTempDir(t, 'lifecycle')
  const outDir = path.join(workspace, 'out')
  const metaPath = path.join(outDir, 'meta', 'index.json')
  const migrationsPath = path.join(outDir, '_migrations.json')

  // fresh：在不存在目录中铺设必备基底。
  const fresh = generate({ outDir })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.mode, 'fresh')
  assert.equal(fresh.batchIndex, 1)
  assert.equal(fresh.batchPrefix, 'b001')
  assert.equal(fresh.preset, 'fresh-empty')
  assert.deepEqual(fresh.topics, ['base'])
  assert.equal(fresh.reused, false)
  assert.deepEqual(fresh.counts, { base: { meta: 1, migrations: 1, indexes: 3 } })
  for (const fileName of BASE_FILE_NAMES) {
    assert.ok(fs.existsSync(path.join(outDir, ...fileName.split('/'))), `缺少基底文件：${fileName}`)
  }

  assert.deepEqual(readJson(metaPath), {
    schemaVersion: fresh.dataSchemaVersion,
    dataVersion: fresh.dataVersion,
    updatedAt: BATCH_ONE_BASE_TIME_MS,
    ui: {},
    settings: {},
    favorites: { folders: [], chatRefsByFolderId: {} },
  })
  assert.deepEqual(readJson(migrationsPath), {
    schemaVersion: 1,
    updatedAt: BATCH_ONE_BASE_TIME_MS,
    applied: [],
  })
  assert.deepEqual(readJson(path.join(outDir, 'chats', 'index.json')), {
    schemaVersion: 1,
    updatedAt: BATCH_ONE_BASE_TIME_MS,
    roleOrder: [],
    roleFolders: {},
  })

  const freshManifest = readManifest(outDir)
  assert.equal(freshManifest.tool, 'ai-studio-testdata')
  assert.equal(freshManifest.batches.length, 1)
  assert.equal(freshManifest.batches[0].mode, 'fresh')
  assert.deepEqual(freshManifest.batches[0].topics, ['base'])

  // append：批次顺延，且绝不复写既有清单之外的任何基底文件。
  const bytesBeforeAppend = Object.fromEntries(
    BASE_FILE_NAMES.map((fileName) => [fileName, fs.readFileSync(path.join(outDir, ...fileName.split('/')))]),
  )
  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.ok, true)
  assert.equal(append.mode, 'append')
  assert.equal(append.batchIndex, 2)
  assert.equal(append.batchPrefix, 'b002')
  assert.equal(append.reused, true)
  assert.deepEqual(append.counts, { base: { meta: 0, migrations: 0, indexes: 0 } })
  assert.equal(append.notes.length, 1)
  assert.match(append.notes[0], /复用已有基底文件/u)

  for (const fileName of BASE_FILE_NAMES) {
    assert.ok(fs.readFileSync(path.join(outDir, ...fileName.split('/'))).equals(bytesBeforeAppend[fileName]))
  }

  const appendedManifest = readManifest(outDir)
  assert.equal(appendedManifest.batches.length, 2)
  assert.deepEqual(appendedManifest.batches.map((batch) => batch.batchIndex), [1, 2])
  assert.deepEqual(appendedManifest.batches.map((batch) => batch.batchPrefix), ['b001', 'b002'])

  // reset：清空重建，批次回到 1。
  const reset = generate({ outDir, mode: 'reset' })
  assert.equal(reset.ok, true)
  assert.equal(reset.mode, 'reset')
  assert.equal(reset.batchIndex, 1)
  assert.equal(reset.batchPrefix, 'b001')
  assert.equal(readJson(metaPath).updatedAt, BATCH_ONE_BASE_TIME_MS)

  const resetManifest = readManifest(outDir)
  assert.equal(resetManifest.batches.length, 1)
  assert.equal(resetManifest.batches[0].mode, 'reset')
  assert.equal(resetManifest.batches[0].batchIndex, 1)

  // clean：仅凭本工具合法清单递归删除。
  const cleaned = clean({ outDir, root: REPO_ROOT })
  assert.deepEqual(cleaned, {
    ok: true,
    outDir: path.resolve(outDir),
    tool: 'ai-studio-testdata',
    batches: 1,
  })
  assert.equal(fs.existsSync(outDir), false)
})

test('fresh 接受已存在的空目录', (t) => {
  const workspace = createTempDir(t, 'empty-fresh')
  const outDir = path.join(workspace, 'empty')
  fs.mkdirSync(outDir)
  const result = generate({ outDir })
  assert.equal(result.batchIndex, 1)
  assert.equal(fs.existsSync(path.join(outDir, '.testdata-manifest.json')), true)
})

test('append 的基准时间随批次序号推进且保持确定性', (t) => {
  const workspace = createTempDir(t, 'batch-time')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })
  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.batchIndex, 2)
  assert.equal(
    Number(readJson(path.join(outDir, '.testdata-manifest.json')).batches[1].batchIndex),
    2,
  )
  // append 不复写 meta/index，基准时间只在 fresh/reset 产物中体现。
  assert.equal(readJson(path.join(outDir, 'meta', 'index.json')).updatedAt, BATCH_ONE_BASE_TIME_MS)
})
