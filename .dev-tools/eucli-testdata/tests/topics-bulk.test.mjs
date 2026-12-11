import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import '../topics/bulk-conversations.mjs'
import { generate } from '../engine/runner.mjs'
import { assertSameTree, createTempDir, readJson } from './test-helpers.mjs'

test('bulk-conversations：scale 线性放缩并准确汇报计数', (t) => {
  const workspace = createTempDir(t, 'bulk-scale')
  const outOne = path.join(workspace, 'one')
  const outTwo = path.join(workspace, 'two')

  const one = generate({ outDir: outOne, topics: ['bulk-conversations'], seed: 7, scale: 1 })
  const two = generate({ outDir: outTwo, topics: ['bulk-conversations'], seed: 7, scale: 2 })

  assert.deepEqual(one.counts['bulk-conversations'], { roles: 4, chats: 8, messages: 32 })
  assert.deepEqual(two.counts['bulk-conversations'], { roles: 8, chats: 16, messages: 64 })

  const chatsIndex = readJson(path.join(outOne, 'chats', 'index.json'))
  assert.equal(chatsIndex.roleOrder.length, 4)
  const firstRoleId = chatsIndex.roleOrder[0]
  const roleFolder = chatsIndex.roleFolders[firstRoleId]
  const role = readJson(path.join(outOne, 'roles', roleFolder, 'role.json'))
  assert.equal(role.id, firstRoleId)
  assert.equal(role.modelRef.providerId, '')
  assert.equal(role.modelRef.modelId, '')
  assert.ok(role.temperature >= 0.1 && role.temperature <= 0.9)

  const roleChatIndex = readJson(path.join(outOne, 'chats', roleFolder, 'index.json'))
  assert.equal(roleChatIndex.chatIds.length, 2)
  for (const chatId of roleChatIndex.chatIds) {
    const chat = readJson(path.join(outOne, 'chats', roleFolder, chatId, 'chat.json'))
    assert.equal(chat.messages.length, 4)
    assert.equal(chat.branching.branches[0].headMid, chat.messages[3].id)
    assert.equal(chat.branching.branches[0].id, 'main')
  }
})

test('bulk-conversations：相同输入两个目录逐字节一致', (t) => {
  const workspace = createTempDir(t, 'bulk-bytes')
  const outA = path.join(workspace, 'a')
  const outB = path.join(workspace, 'b')
  generate({ outDir: outA, topics: ['bulk-conversations'], seed: 20261211, scale: 2 })
  generate({ outDir: outB, topics: ['bulk-conversations'], seed: 20261211, scale: 2 })

  assertSameTree(outA, outB)
})

test('bulk-conversations：append 批次隔离且旧角色索引保留', (t) => {
  const workspace = createTempDir(t, 'bulk-append')
  const outDir = path.join(workspace, 'out')
  generate({ outDir, topics: ['bulk-conversations'], seed: 20261211, scale: 1 })

  const before = readJson(path.join(outDir, 'chats', 'index.json'))
  const firstRoleId = before.roleOrder[0]
  const firstRoleFolder = before.roleFolders[firstRoleId]
  const roleBytesBefore = fs.readFileSync(path.join(outDir, 'roles', firstRoleFolder, 'role.json'))

  const second = generate({ outDir, topics: ['bulk-conversations'], mode: 'append', seed: 20261211, scale: 1 })
  assert.deepEqual(second.counts['bulk-conversations'], { roles: 4, chats: 8, messages: 32 })

  const after = readJson(path.join(outDir, 'chats', 'index.json'))
  assert.equal(after.roleOrder.length, 8)
  for (const roleId of before.roleOrder) {
    assert.ok(after.roleOrder.includes(roleId))
    assert.equal(after.roleFolders[roleId], before.roleFolders[roleId])
  }
  assert.ok(after.roleOrder.some((roleId) => roleId.includes('b002')))
  assert.ok(fs.readFileSync(path.join(outDir, 'roles', firstRoleFolder, 'role.json')).equals(roleBytesBefore))

  const meta = readJson(path.join(outDir, 'meta', 'index.json'))
  assert.equal(meta.ui.activeRoleId, firstRoleId)
})
