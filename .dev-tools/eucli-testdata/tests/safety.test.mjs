import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { clean } from '../engine/lifecycle.mjs'
import { MANIFEST_FILE, readManifest } from '../engine/manifest.mjs'
import { createRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import '../topics/corrupt-and-legacy.mjs'
import '../topics/workspace-showcase.mjs'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

function writeManifestFile(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
}

function createBrokenRegistry() {
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic({
    name: 'broken',
    category: 'custom',
    description: '用于验证回滚的失败主题',
    standaloneRaw: false,
    generate() {
      throw new Error('主题内部失败')
    },
  })
  return registry
}

test('非生成器目录拒绝 fresh / reset / append / clean 且原文件完好', (t) => {
  const workspace = createTempDir(t, 'plain-dir')
  const dir = path.join(workspace, 'plain')
  const keepPath = path.join(dir, 'keep.txt')
  fs.mkdirSync(dir)
  fs.writeFileSync(keepPath, 'keep')

  assert.throws(() => generate({ outDir: dir }), /非空/u)
  assert.throws(() => generate({ outDir: dir, mode: 'reset' }), /没有本工具合法清单/u)
  assert.throws(() => generate({ outDir: dir, mode: 'append' }), /合法清单/u)
  assert.throws(() => clean({ outDir: dir, root: REPO_ROOT }), /缺少本工具清单/u)

  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
  assert.deepEqual(fs.readdirSync(dir), ['keep.txt'])
})

test('外来 tool 清单拒绝 clean 与 reset 且文件完好', (t) => {
  const workspace = createTempDir(t, 'foreign-manifest')
  const dir = path.join(workspace, 'foreign')
  const keepPath = path.join(dir, 'keep.txt')
  writeManifestFile(dir, {
    tool: 'other-tool',
    schemaVersion: 1,
    dataSchemaVersion: 1,
    dataVersion: 7,
    batches: [],
  })
  fs.writeFileSync(keepPath, 'keep')

  assert.throws(() => clean({ outDir: dir, root: REPO_ROOT }), /tool/u)
  assert.throws(() => generate({ outDir: dir, mode: 'reset' }), /tool/u)
  assert.throws(() => generate({ outDir: dir }), /非空/u)

  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
  assert.equal(fs.existsSync(path.join(dir, MANIFEST_FILE)), true)
})

test('损坏清单拒绝 clean 与 reset 且文件完好', (t) => {
  const workspace = createTempDir(t, 'broken-manifest')
  const dir = path.join(workspace, 'broken')
  const keepPath = path.join(dir, 'keep.txt')
  fs.mkdirSync(dir)
  fs.writeFileSync(keepPath, 'keep')
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), '{ broken json')

  assert.throws(() => clean({ outDir: dir, root: REPO_ROOT }), /不是合法 JSON/u)
  assert.throws(() => generate({ outDir: dir, mode: 'reset' }), /不是合法 JSON/u)
  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
})

test('数据契约版本不匹配拒绝 append', (t) => {
  const workspace = createTempDir(t, 'version-mismatch')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })

  const manifestPath = path.join(outDir, MANIFEST_FILE)
  const original = readJson(manifestPath)
  const chatsBytes = fs.readFileSync(path.join(outDir, 'chats', 'index.json'))

  const wrongDataVersion = { ...original, dataVersion: original.dataVersion + 1 }
  fs.writeFileSync(manifestPath, `${JSON.stringify(wrongDataVersion, null, 2)}\n`)
  assert.throws(() => generate({ outDir, mode: 'append' }), /dataVersion/u)
  assert.ok(fs.readFileSync(path.join(outDir, 'chats', 'index.json')).equals(chatsBytes))
  assert.equal(readManifest(outDir).batches.length, 1)

  const wrongSchemaVersion = {
    ...original,
    dataSchemaVersion: original.dataSchemaVersion + 1,
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(wrongSchemaVersion, null, 2)}\n`)
  assert.throws(() => generate({ outDir, mode: 'append' }), /dataSchemaVersion/u)
  assert.equal(readManifest(outDir).batches.length, 1)
})

test('缺少必备基底文件时 append 拒绝且不写清单', (t) => {
  const workspace = createTempDir(t, 'missing-base')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })
  fs.rmSync(path.join(outDir, 'chats', 'index.json'))

  assert.throws(() => generate({ outDir, mode: 'append' }), /聊天索引/u)
  assert.equal(readManifest(outDir).batches.length, 1)
})

test('standaloneRaw 主题拒绝混跑与 append', (t) => {
  const workspace = createTempDir(t, 'standalone')

  const mixedDir = path.join(workspace, 'mixed')
  assert.throws(
    () => generate({ outDir: mixedDir, topics: ['corrupt-and-legacy', 'workspace-showcase'] }),
    /禁止与常规主题/u,
  )
  assert.equal(fs.existsSync(mixedDir), false)

  const appendDir = path.join(workspace, 'append-only')
  generate({ outDir: appendDir })
  assert.throws(
    () => generate({ outDir: appendDir, mode: 'append', topics: ['corrupt-and-legacy'] }),
    /不支持 --append/u,
  )

  const standaloneDir = path.join(workspace, 'standalone-ok')
  const standalone = generate({ outDir: standaloneDir, topics: ['corrupt-and-legacy'] })
  assert.deepEqual(standalone.topics, ['corrupt-and-legacy'])
  assert.deepEqual(standalone.counts['corrupt-and-legacy'], { variants: 3, files: 15 })
  assert.equal(fs.existsSync(path.join(standaloneDir, 'meta', 'index.json')), false)

  assert.throws(
    () => generate({ outDir: standaloneDir, mode: 'append', topics: ['corrupt-and-legacy'] }),
    /不支持 --append/u,
  )
})

test('fresh / reset 新建目录后主题失败会自动回滚', (t) => {
  const workspace = createTempDir(t, 'rollback')
  const registry = createBrokenRegistry()

  const outDir = path.join(workspace, 'rollback-out')
  assert.throws(
    () => generate({ outDir, topics: ['broken'] }, registry),
    /主题内部失败/u,
  )
  assert.equal(fs.existsSync(outDir), false)

  const newResetDir = path.join(workspace, 'rollback-reset-new')
  assert.throws(
    () => generate({ outDir: newResetDir, mode: 'reset', topics: ['broken'] }, registry),
    /主题内部失败/u,
  )
  assert.equal(fs.existsSync(newResetDir), false)

  const emptyResetDir = path.join(workspace, 'rollback-reset-empty')
  fs.mkdirSync(emptyResetDir)
  assert.throws(
    () => generate({ outDir: emptyResetDir, mode: 'reset', topics: ['broken'] }, registry),
    /主题内部失败/u,
  )
  assert.equal(fs.existsSync(emptyResetDir), false)
})

test('clean 拒绝不存在的目录', (t) => {
  const workspace = createTempDir(t, 'clean-missing')
  assert.throws(
    () => clean({ outDir: path.join(workspace, 'missing'), root: REPO_ROOT }),
    /目标目录不存在/u,
  )
})
