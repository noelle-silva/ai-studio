import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertBootstrapPayload,
  assertChatIndexPayload,
  assertChatPayload,
  assertChatsIndexPayload,
  assertGroupsIndexPayload,
  assertHealthPayload,
  assertMarkerPayload,
  assertPngAssets,
  assertProviderListPayload,
  assertRolePayload,
  isPngBuffer,
  parseJsonOutput,
} from './run.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MARKER = 'verified-ok'

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-studio-verify-testdata-unit-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('parseJsonOutput 解析单行与多行 JSON，空输出与坏 JSON 显式报错', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true}\n', '单行输出'), { ok: true })
  assert.deepEqual(parseJsonOutput('{\n  "ok": true\n}\n', '多行输出'), { ok: true })

  assert.throws(() => parseJsonOutput('', '空输出'), /为空/u)
  assert.throws(() => parseJsonOutput('not-json', '坏输出'), /不是合法 JSON/u)
})

test('assertHealthPayload 校验 status 与 version', () => {
  assert.deepEqual(assertHealthPayload({ status: 'ok', version: 1 }), { status: 'ok', version: 1 })
  assert.throws(() => assertHealthPayload({ status: 'bad', version: 1 }), /status 应为 ok/u)
  assert.throws(() => assertHealthPayload({ status: 'ok', version: 0 }), /version 非法/u)
  assert.throws(() => assertHealthPayload(null), /不是对象/u)
})

test('assertBootstrapPayload 校验 schemaVersion、updatedAt 与 providers', () => {
  assert.deepEqual(
    assertBootstrapPayload(
      { schemaVersion: 7, updatedAt: 100, providers: [{ id: 'p1' }], dataFile: 'x' },
      { dataVersion: 7, providerCount: 1 },
    ),
    { schemaVersion: 7, providerCount: 1, updatedAt: 100 },
  )

  assert.throws(
    () => assertBootstrapPayload({ schemaVersion: 6, updatedAt: 1, providers: [] }, { dataVersion: 7, providerCount: 0 }),
    /schemaVersion 应为 7/u,
  )
  assert.throws(
    () => assertBootstrapPayload({ schemaVersion: 7, updatedAt: 'x', providers: [] }, { dataVersion: 7, providerCount: 0 }),
    /updatedAt/u,
  )
  assert.throws(
    () => assertBootstrapPayload({ schemaVersion: 7, updatedAt: 1, providers: [] }, { dataVersion: 7, providerCount: 3 }),
    /providers 数量应为 3/u,
  )
})

test('assertProviderListPayload 校验供应商顺序与占位格式', () => {
  const providers = [
    { id: 'provider-b001-01', baseUrl: 'http://127.0.0.1:19001/v1', apiKey: 'td-placeholder-key-deadbeef-b001-01' },
    { id: 'provider-b001-02', baseUrl: 'http://127.0.0.1:19002/v1', apiKey: 'td-placeholder-key-deadbeef-b001-02' },
  ]
  assert.deepEqual(assertProviderListPayload(providers, ['provider-b001-01', 'provider-b001-02']), {
    providerCount: 2,
    ids: ['provider-b001-01', 'provider-b001-02'],
  })
  assert.throws(() => assertProviderListPayload([], ['provider-b001-01']), /供应商顺序不一致/u)
  assert.throws(
    () => assertProviderListPayload([{ id: 'x', baseUrl: 'http://127.0.0.1:1', apiKey: 'sk-real' }], ['x']),
    /apiKey 不是占位格式/u,
  )
})

test('assertChatsIndexPayload / assertGroupsIndexPayload 校验拆分索引', () => {
  const chatsIndex = {
    schemaVersion: 1,
    roleOrder: ['role-b001-01', 'role-b001-02'],
    roleFolders: { 'role-b001-01': '研发助手', 'role-b001-02': '文档编辑' },
  }
  assert.deepEqual(assertChatsIndexPayload(chatsIndex, { roleCount: 2 }).roleCount, 2)
  assert.throws(() => assertChatsIndexPayload(chatsIndex, { roleCount: 3 }), /roleOrder 数量应为 3/u)
  assert.throws(
    () => assertChatsIndexPayload({ ...chatsIndex, roleFolders: {} }, { roleCount: 2 }),
    /缺少角色文件夹/u,
  )

  assert.deepEqual(
    assertGroupsIndexPayload(
      { schemaVersion: 1, groupOrder: ['group-b001-01'], groupFolders: { 'group-b001-01': '评审组' } },
      1,
    ).groupCount,
    1,
  )
  assert.throws(() => assertGroupsIndexPayload({ schemaVersion: 2, groupOrder: [] }, 0), /schemaVersion 应为 1/u)
})

test('assertRolePayload / assertChatIndexPayload / assertChatPayload 校验角色与会话', () => {
  assert.deepEqual(
    assertRolePayload({ id: 'role-b001-01', name: '研发助手', modelRef: { providerId: 'p', modelId: 'm' } }, 'role-b001-01'),
    { id: 'role-b001-01', name: '研发助手', modelRef: { providerId: 'p', modelId: 'm' } },
  )
  assert.throws(() => assertRolePayload({ id: 'other' }, 'role-b001-01'), /角色 id 应为/u)

  assert.deepEqual(
    assertChatIndexPayload(
      { roleId: 'role-b001-01', chatIds: ['c1', 'c2'], activeChatId: 'c1', chatMetas: [] },
      'role-b001-01',
      2,
    ),
    { roleId: 'role-b001-01', chatCount: 2, activeChatId: 'c1' },
  )
  assert.throws(
    () => assertChatIndexPayload({ roleId: 'r', chatIds: [], activeChatId: '', chatMetas: [] }, 'r', 1),
    /chatIds 数量应为 1/u,
  )

  const chat = {
    id: 'c1',
    title: '方案讨论',
    messages: [
      { role: 'user', content: '请给出方案' },
      { role: 'assistant', content: '```ts\nconst ok = true\n```' },
    ],
  }
  assert.deepEqual(assertChatPayload(chat), { id: 'c1', title: '方案讨论', messageCount: 2 })
  assert.throws(
    () => assertChatPayload({ ...chat, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] }),
    /缺少富文本代码块/u,
  )
})

test('assertMarkerPayload 校验偏好标记与数据版本', () => {
  assert.deepEqual(
    assertMarkerPayload({ dataVersion: 7, settings: { e2eMarker: MARKER } }, 7, MARKER),
    { dataVersion: 7, marker: MARKER },
  )
  assert.throws(() => assertMarkerPayload({ dataVersion: 6, settings: {} }, 7, MARKER), /dataVersion 应为 7/u)
  assert.throws(() => assertMarkerPayload({ dataVersion: 7, settings: {} }, 7, MARKER), /e2eMarker 应为/u)
})

test('isPngBuffer 与 assertPngAssets 校验数量与 PNG 魔数', (t) => {
  const validPng = Buffer.concat([PNG_SIGNATURE, Buffer.from([0x00, 0x01, 0x02])])
  assert.equal(isPngBuffer(validPng), true)
  assert.equal(isPngBuffer(Buffer.from('not-a-png')), false)

  const dataDir = createTempDir(t)
  fs.mkdirSync(path.join(dataDir, 'chats', 'folder', 'chat', 'images'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'chats', 'folder', 'chat', 'images', 'ref-image.png'), validPng)
  fs.mkdirSync(path.join(dataDir, 'groups', 'g', 'chats', 'c', 'images'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'groups', 'g', 'chats', 'c', 'images', 'ref-image.png'), validPng)

  assert.deepEqual(assertPngAssets(dataDir, 2), {
    count: 2,
    fileNames: ['ref-image.png', 'ref-image.png'],
  })
  assert.throws(() => assertPngAssets(dataDir, 3), /PNG 素材数量应为 3/u)

  fs.writeFileSync(path.join(dataDir, 'groups', 'g', 'chats', 'c', 'images', 'ref-image.png'), Buffer.from('not-a-png'))
  assert.throws(() => assertPngAssets(dataDir, 2), /PNG 素材文件头非法/u)
})
