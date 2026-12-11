import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import '../topics/workspace-showcase.mjs'
import '../presets.mjs'
import { generate } from '../engine/runner.mjs'
import { isPngBuffer } from '../engine/png.mjs'
import { createTempDir, readJson } from './test-helpers.mjs'

const PNG_FILE_NAME = 'ref-image.png'
const PLACEHOLDER_KEY_PATTERN = /^td-placeholder-key-[0-9a-f]{8}-b\d{3}-\d{2}$/u

function listFilesRecursive(rootDir) {
  const files = []
  const walk = (currentDir) => {
    for (const name of fs.readdirSync(currentDir)) {
      const absolutePath = path.join(currentDir, name)
      if (fs.statSync(absolutePath).isDirectory()) {
        walk(absolutePath)
      } else {
        files.push(absolutePath)
      }
    }
  }
  walk(rootDir)
  return files
}

test('showcase：供应商、角色、会话包、群聊与 PNG 参考图全部符合真实契约', (t) => {
  const workspace = createTempDir(t, 'showcase')
  const outDir = path.join(workspace, 'out')
  const result = generate({ outDir, preset: 'showcase' })

  assert.deepEqual(result.counts['workspace-showcase'], {
    providers: 3,
    roles: 3,
    roleChats: 6,
    groups: 2,
    groupChats: 2,
    chats: 8,
    images: 5,
  })

  const meta = readJson(path.join(outDir, 'meta', 'index.json'))
  assert.equal(meta.schemaVersion, result.dataSchemaVersion)
  assert.equal(meta.dataVersion, result.dataVersion)
  assert.equal(meta.ui.activeTargetKind, 'role')

  const providersIndex = readJson(path.join(outDir, 'providers', 'index.json'))
  assert.equal(providersIndex.providerOrder.length, 3)
  for (const providerId of providersIndex.providerOrder) {
    const folder = providersIndex.providerFolders[providerId]
    assert.ok(folder, `供应商 ${providerId} 缺少文件夹`)
    const provider = readJson(path.join(outDir, 'providers', folder, 'provider.json'))
    assert.equal(provider.id, providerId)
    assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u)
    assert.match(provider.apiKey, PLACEHOLDER_KEY_PATTERN)
    assert.ok(Array.isArray(provider.modelsCache.items))
  }

  const chatsIndex = readJson(path.join(outDir, 'chats', 'index.json'))
  assert.equal(chatsIndex.roleOrder.length, 3)
  assert.equal(meta.ui.activeRoleId, chatsIndex.roleOrder[0])

  const firstRoleId = chatsIndex.roleOrder[0]
  const roleFolder = chatsIndex.roleFolders[firstRoleId]
  const role = readJson(path.join(outDir, 'roles', roleFolder, 'role.json'))
  assert.equal(role.id, firstRoleId)
  assert.ok(providersIndex.providerOrder.includes(role.modelRef.providerId))

  const roleChatIndex = readJson(path.join(outDir, 'chats', roleFolder, 'index.json'))
  assert.equal(roleChatIndex.roleId, firstRoleId)
  assert.equal(roleChatIndex.roleFolder, roleFolder)
  assert.equal(roleChatIndex.chatIds.length, 2)
  assert.equal(roleChatIndex.chatMetas.length, 2)
  assert.ok(roleChatIndex.chatIds.includes(roleChatIndex.activeChatId))

  const firstChatId = roleChatIndex.chatIds[0]
  const chat = readJson(path.join(outDir, 'chats', roleFolder, firstChatId, 'chat.json'))
  assert.equal(chat.id, firstChatId)
  assert.equal(chat.messages.length, 4)
  assert.deepEqual(
    chat.messages.map((message) => message.role),
    ['user', 'assistant', 'user', 'assistant'],
  )
  assert.ok(chat.messages[1].content.includes('```ts'))
  assert.ok(chat.messages[3].content.includes('```json'))
  assert.equal(chat.branching.activeBranchId, 'main')
  assert.equal(chat.branching.branches[0].headMid, chat.messages[chat.messages.length - 1].id)
  for (let index = 0; index < chat.messages.length; index += 1) {
    const expectedParent = index === 0 ? '' : chat.messages[index - 1].id
    assert.equal(chat.messages[index].parentMid, expectedParent)
    assert.equal(chat.messages[index].branchId, 'main')
  }

  const imageRelPath = chat.messages[2].images[0]
  assert.ok(imageRelPath, '多轮会话缺少参考图片引用')
  const imagePath = path.join(outDir, ...imageRelPath.split('/'))
  assert.ok(fs.existsSync(imagePath), `参考图片不存在：${imageRelPath}`)
  assert.equal(isPngBuffer(fs.readFileSync(imagePath)), true)

  const groupsIndex = readJson(path.join(outDir, 'groups', 'index.json'))
  assert.equal(groupsIndex.groupOrder.length, 2)
  for (const groupId of groupsIndex.groupOrder) {
    const folder = groupsIndex.groupFolders[groupId]
    const group = readJson(path.join(outDir, 'groups', folder, 'group.json'))
    assert.equal(group.id, groupId)
    assert.ok(group.memberRoleIds.length >= 2)

    const groupChatIndex = readJson(path.join(outDir, 'groups', folder, 'chats', 'index.json'))
    assert.equal(groupChatIndex.groupId, groupId)
    assert.equal(groupChatIndex.chatIds.length, 1)
    const groupChatId = groupChatIndex.chatIds[0]
    const groupChat = readJson(path.join(outDir, 'groups', folder, 'chats', `${groupChatId}.json`))
    assert.equal(groupChat.id, groupChatId)
    assert.equal(groupChat.messages.length, 4)
    const groupImageRelPath = groupChat.messages[2].images[0]
    assert.ok(fs.existsSync(path.join(outDir, ...groupImageRelPath.split('/'))))
  }

  const pngFiles = listFilesRecursive(outDir).filter((filePath) => filePath.endsWith('.png'))
  assert.equal(pngFiles.length, 5)
  for (const pngPath of pngFiles) {
    assert.equal(path.basename(pngPath), PNG_FILE_NAME)
    assert.equal(isPngBuffer(fs.readFileSync(pngPath)), true, `PNG 魔数无效：${pngPath}`)
  }
})

test('showcase：append 批次与既有批次共存且不覆写旧文件', (t) => {
  const workspace = createTempDir(t, 'showcase-append')
  const outDir = path.join(workspace, 'out')
  generate({ outDir, preset: 'showcase' })

  const chatsIndexBefore = readJson(path.join(outDir, 'chats', 'index.json'))
  const roleIdBefore = chatsIndexBefore.roleOrder[0]
  const roleFolderBefore = chatsIndexBefore.roleFolders[roleIdBefore]
  const roleBytesBefore = fs.readFileSync(path.join(outDir, 'roles', roleFolderBefore, 'role.json'))
  const chatIndexPathBefore = path.join(outDir, 'chats', roleFolderBefore, 'index.json')
  const chatIndexBytesBefore = fs.readFileSync(chatIndexPathBefore)

  const second = generate({ outDir, preset: 'showcase', mode: 'append' })
  assert.equal(second.batchIndex, 2)
  assert.equal(second.counts['workspace-showcase'].roles, 3)

  const chatsIndexAfter = readJson(path.join(outDir, 'chats', 'index.json'))
  assert.equal(chatsIndexAfter.roleOrder.length, 6)
  assert.deepEqual(chatsIndexAfter.roleOrder.slice(0, 3), chatsIndexBefore.roleOrder)
  assert.ok(chatsIndexAfter.roleOrder.slice(3).every((roleId) => roleId.includes('b002')))
  assert.equal(readJson(path.join(outDir, 'providers', 'index.json')).providerOrder.length, 6)
  assert.equal(readJson(path.join(outDir, 'groups', 'index.json')).groupOrder.length, 4)

  const metaAfter = readJson(path.join(outDir, 'meta', 'index.json'))
  assert.equal(metaAfter.ui.activeRoleId, roleIdBefore)

  assert.ok(fs.readFileSync(path.join(outDir, 'roles', roleFolderBefore, 'role.json')).equals(roleBytesBefore))
  assert.ok(fs.readFileSync(chatIndexPathBefore).equals(chatIndexBytesBefore))
  const firstChatIndexBefore = readJson(chatIndexPathBefore)
  assert.ok(fs.existsSync(path.join(outDir, 'chats', roleFolderBefore, firstChatIndexBefore.chatIds[0], 'chat.json')))
})
