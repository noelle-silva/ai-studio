import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import '../topics/custom-inject.mjs'
import '../topics/workspace-showcase.mjs'
import '../presets.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { generate } from '../engine/runner.mjs'
import { createTempDir, readJson } from './test-helpers.mjs'

const BATCH_TWO_BASE_TIME_MS = Date.UTC(2026, 0, 1) + 2 * 86400000

function readIndexes(outDir) {
  const chatsIndex = readJson(path.join(outDir, 'chats', 'index.json'))
  const groupsIndex = readJson(path.join(outDir, 'groups', 'index.json'))
  const roleId = chatsIndex.roleOrder[0]
  const roleFolder = chatsIndex.roleFolders[roleId]
  const roleChatIndex = readJson(path.join(outDir, 'chats', roleFolder, 'index.json'))
  const groupId = groupsIndex.groupOrder[0]
  const groupFolder = groupsIndex.groupFolders[groupId]
  const groupChatIndex = readJson(path.join(outDir, 'groups', groupFolder, 'chats', 'index.json'))
  return {
    chatsIndex,
    groupsIndex,
    roleId,
    roleFolder,
    chatId: roleChatIndex.chatIds[0],
    groupId,
    groupFolder,
    groupChatId: groupChatIndex.chatIds[0],
  }
}

test('custom-inject：meta 标记、角色属性与会话标题定向注入', (t) => {
  const workspace = createTempDir(t, 'custom-inject-merge')
  const outDir = path.join(workspace, 'out')
  generate({ outDir, preset: 'showcase' })
  const targets = readIndexes(outDir)

  const spec = {
    meta: {
      settings: { demoMarker: 'ready' },
      ui: { activeTargetKind: 'group', activeGroupId: targets.groupId },
    },
    roles: {
      [targets.roleId]: { name: '自定义角色名', temperature: 0.95 },
    },
    chats: {
      [targets.chatId]: { title: '自定义会话标题' },
      [targets.groupChatId]: { title: '自定义群聊标题' },
    },
  }
  const result = generate({
    outDir,
    mode: 'append',
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify(spec),
  })

  assert.deepEqual(result.counts['custom-inject'], { metaKeys: 2, roles: 1, chats: 2 })

  const meta = readJson(path.join(outDir, 'meta', 'index.json'))
  assert.equal(meta.settings.demoMarker, 'ready')
  assert.equal(meta.ui.activeTargetKind, 'group')
  assert.equal(meta.ui.activeGroupId, targets.groupId)
  assert.equal(meta.settings.streamEnabled, true)

  const role = readJson(path.join(outDir, 'roles', targets.roleFolder, 'role.json'))
  assert.equal(role.name, '自定义角色名')
  assert.equal(role.temperature, 0.95)
  assert.equal(role.updatedAt, BATCH_TWO_BASE_TIME_MS)

  const roleChat = readJson(path.join(outDir, 'chats', targets.roleFolder, targets.chatId, 'chat.json'))
  assert.equal(roleChat.title, '自定义会话标题')
  assert.equal(roleChat.updatedAt, BATCH_TWO_BASE_TIME_MS)
  const roleIndex = readJson(path.join(outDir, 'chats', targets.roleFolder, 'index.json'))
  const roleMeta = roleIndex.chatMetas.find((item) => item.id === targets.chatId)
  assert.equal(roleMeta.title, '自定义会话标题')
  assert.equal(roleIndex.chatUpdatedAt[targets.chatId], BATCH_TWO_BASE_TIME_MS)

  const groupChat = readJson(
    path.join(outDir, 'groups', targets.groupFolder, 'chats', `${targets.groupChatId}.json`),
  )
  assert.equal(groupChat.title, '自定义群聊标题')
  const groupIndex = readJson(path.join(outDir, 'groups', targets.groupFolder, 'chats', 'index.json'))
  const groupMeta = groupIndex.chatMetas.find((item) => item.id === targets.groupChatId)
  assert.equal(groupMeta.title, '自定义群聊标题')
})

test('custom-inject：空基线上只注入偏好标记', (t) => {
  const workspace = createTempDir(t, 'custom-inject-fresh')
  const outDir = path.join(workspace, 'out')
  const result = generate({
    outDir,
    topics: ['custom-inject'],
    customSpecRaw: '{"meta":{"settings":{"freshMarker":true}}}',
  })
  assert.deepEqual(result.topics, ['base', 'custom-inject'])
  assert.equal(readJson(path.join(outDir, 'meta', 'index.json')).settings.freshMarker, true)
})

test('custom-inject：规格与目标非法时显式报错且不写半成品', (t) => {
  const workspace = createTempDir(t, 'custom-inject-errors')
  const outDir = path.join(workspace, 'out')
  generate({ outDir, preset: 'showcase' })
  const targets = readIndexes(outDir)
  const metaBefore = fs.readFileSync(path.join(outDir, 'meta', 'index.json'))
  const roleBefore = fs.readFileSync(path.join(outDir, 'roles', targets.roleFolder, 'role.json'))
  const manifestBefore = fs.readFileSync(path.join(outDir, '.testdata-manifest.json'))

  const cases = [
    { name: 'empty-raw', raw: null, pattern: /custom-inject 需要/u },
    { name: 'bad-json', raw: '{bad', pattern: /不是合法 JSON/u },
    { name: 'non-object', raw: '[]', pattern: /必须是 JSON 对象/u },
    { name: 'empty-object', raw: '{}', pattern: /规格为空/u },
    { name: 'unknown-top', raw: '{"extra":{}}', pattern: /未知顶层键/u },
    {
      name: 'protected-meta',
      raw: JSON.stringify({ meta: { schemaVersion: 2 } }),
      pattern: /不允许覆写 meta\.schemaVersion/u,
    },
    {
      name: 'unknown-role',
      raw: JSON.stringify({ meta: { settings: { partial: true } }, roles: { 'missing-role': { name: 'x' } } }),
      pattern: /未找到角色/u,
    },
    {
      name: 'unknown-chat',
      raw: JSON.stringify({ chats: { 'missing-chat': { title: 'x' } } }),
      pattern: /未找到会话/u,
    },
    {
      name: 'bad-role-field',
      raw: JSON.stringify({ roles: { [targets.roleId]: { unknownField: 1 } } }),
      pattern: /不是合法字段/u,
    },
    {
      name: 'empty-title',
      raw: JSON.stringify({ chats: { [targets.chatId]: { title: '' } } }),
      pattern: /必须是非空字符串/u,
    },
  ]

  for (const item of cases) {
    assert.throws(
      () => generate({
        outDir,
        mode: 'append',
        topics: ['custom-inject'],
        customSpecRaw: item.raw,
      }),
      (error) => error instanceof TestDataError && item.pattern.test(error.message),
      `${item.name} 未按其语义显式报错`,
    )
    assert.ok(fs.readFileSync(path.join(outDir, 'meta', 'index.json')).equals(metaBefore))
    assert.ok(fs.readFileSync(path.join(outDir, 'roles', targets.roleFolder, 'role.json')).equals(roleBefore))
    assert.ok(fs.readFileSync(path.join(outDir, '.testdata-manifest.json')).equals(manifestBefore))
  }
})

test('custom-inject：fresh 失败自动回滚输出目录', (t) => {
  const workspace = createTempDir(t, 'custom-inject-rollback')
  const outDir = path.join(workspace, 'out')
  assert.throws(
    () => generate({ outDir, topics: ['custom-inject'], customSpecRaw: '{"roles":{"r":{"name":"x"}}}' }),
    /未找到角色/u,
  )
  assert.equal(fs.existsSync(outDir), false)
})
