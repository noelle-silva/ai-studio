import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import { isNonEmptyString, isPlainObject } from './validation.mjs'

// 本仓 split storage 的真实键与磁盘路径以 backend-go/split_indexes.go、
// backend-go/main.go（storagePathForKey：键名 + ".json"）与
// src/domain/storageKeys.ts 为准。
export const SPLIT_SCHEMA_VERSION = 1
export const META_KEY = 'meta/index'
export const MIGRATIONS_KEY = '_migrations'
export const CHATS_INDEX_KEY = 'chats/index'
export const GROUPS_INDEX_KEY = 'groups/index'
export const PROVIDERS_INDEX_KEY = 'providers/index'
export const STICKERS_KEY = 'stickers/index'

const MAX_FOLDER_LENGTH = 60
const RESERVED_FOLDER_PATTERN = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u

export function roleKey(folder) {
  return `roles/${assertFolder(folder)}/role`
}

export function chatKey(folder, chatId) {
  return `chats/${assertFolder(folder)}/${assertSegment(chatId, '会话 ID')}/chat`
}

export function roleChatIndexKey(folder) {
  return `chats/${assertFolder(folder)}/index`
}

export function groupKey(folder) {
  return `groups/${assertFolder(folder)}/group`
}

export function groupChatKey(folder, chatId) {
  return `groups/${assertFolder(folder)}/chats/${assertSegment(chatId, '群聊会话 ID')}`
}

export function groupChatIndexKey(folder) {
  return `groups/${assertFolder(folder)}/chats/index`
}

export function providerKey(folder) {
  return `providers/${assertFolder(folder)}/provider`
}

export function roleChatImageRelPath(folder, chatId, fileName) {
  return `chats/${assertFolder(folder)}/${assertSegment(chatId, '会话 ID')}/images/${assertSegment(fileName, '图片文件名')}`
}

export function groupChatImageRelPath(folder, chatId, fileName) {
  return `groups/${assertFolder(folder)}/chats/${assertSegment(chatId, '群聊会话 ID')}/images/${assertSegment(fileName, '图片文件名')}`
}

function assertSegment(value, label) {
  if (!isNonEmptyString(value)) {
    throw new TestDataError(`${label} 必须是非空字符串`)
  }
  const segment = value.trim()
  if (segment === '.' || segment === '..' || segment.includes('\\') || segment.includes('/')) {
    throw new TestDataError(`${label} 含非法路径片段：${value}`)
  }
  return segment
}

function assertFolder(value) {
  return assertSegment(value, '文件夹名')
}

// 与 src/domain/storageKeys.ts 的 safeDirName 保持同一语义：
// 空白折叠、非法字符替换、Windows 保留名规避、长度裁剪。
export function safeDirName(input, fallback) {
  const raw = String(input || '')
    .replace(/\s+/gu, ' ')
    .trim()
  const base = raw || String(fallback || '未命名')
  let name = base.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
  name = name.replace(/[. ]+$/gu, '').trim()
  if (!name) name = String(fallback || '未命名')

  if (RESERVED_FOLDER_PATTERN.test(name.toUpperCase()) || name === '.' || name === '..') {
    name = `_${name}`
  }
  if (name.length > MAX_FOLDER_LENGTH) name = name.slice(0, MAX_FOLDER_LENGTH).trim()
  return name || String(fallback || '未命名')
}

function assertStorageKey(key) {
  if (!isNonEmptyString(key)) {
    throw new TestDataError('存储键不能为空')
  }
  if (key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
    throw new TestDataError(`存储键非法：${key}`)
  }
  for (const segment of key.split('/')) {
    if (segment.trim() === '' || segment === '.' || segment === '..') {
      throw new TestDataError(`存储键含非法路径片段：${key}`)
    }
  }
  return key
}

function resolveWithin(outDir, relativePath) {
  const base = path.resolve(outDir)
  const target = path.resolve(base, ...relativePath.split('/'))
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new TestDataError(`目标路径越出输出目录：${relativePath}`)
  }
  return target
}

export function storagePathForKey(outDir, key) {
  return resolveWithin(outDir, `${assertStorageKey(key)}.json`)
}

export function storagePathForRel(outDir, relPath) {
  return resolveWithin(outDir, assertStorageKey(relPath))
}

export function readJsonValue(outDir, key) {
  const filePath = storagePathForKey(outDir, key)
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new TestDataError(`读取存储键 ${key} 失败：${filePath}`, { cause: error })
  }
  try {
    return JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`存储键 ${key} 不是合法 JSON：${filePath}`, { cause: error })
  }
}

export function readJsonObject(outDir, key, label) {
  const value = readJsonValue(outDir, key)
  if (value === null) return null
  if (!isPlainObject(value)) {
    throw new TestDataError(`${label} 必须是对象：${key}`)
  }
  return value
}

export function writeJsonValue(outDir, key, value) {
  const filePath = storagePathForKey(outDir, key)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  writeJsonAtomic(filePath, value)
  return value
}

export function writeRelFileAtomic(outDir, relPath, payload) {
  const filePath = storagePathForRel(outDir, relPath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileAtomic(filePath, payload)
  return filePath
}

function normalizePreview(message) {
  const text = String(message?.content ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!text) {
    if (Array.isArray(message?.images) && message.images.length > 0) return '图片'
    if (Array.isArray(message?.attachments) && message.attachments.length > 0) return '文件'
    return ''
  }
  return text.length > 80 ? `${text.slice(0, 80).trim()}...` : text
}

// 与 src/domain/chatMeta.ts 的 chatMetaFromChat 保持同一语义。
export function chatMetaFromChat(chat, fallbackTitle = '新聊天') {
  if (!isPlainObject(chat)) return null
  const id = String(chat.id || '').trim()
  if (!id) return null
  const messages = Array.isArray(chat.messages) ? chat.messages.filter((item) => isPlainObject(item)) : []
  const last = messages.length > 0 ? messages[messages.length - 1] : null
  const createdAt = Number(chat.createdAt || 0)
  const updatedAt = Number(chat.updatedAt || 0) || createdAt
  return {
    id,
    title: String(chat.title || '').trim() || fallbackTitle,
    createdAt,
    updatedAt,
    lastMessagePreview: normalizePreview(last),
    messageCount: messages.length,
    hasPending: messages.some((item) => Boolean(item.pending || item.streaming || item.assistantRun)),
  }
}

export function chatMetasFromChats(chats, fallbackTitle) {
  const metas = []
  for (const chat of chats) {
    const meta = chatMetaFromChat(chat, fallbackTitle)
    if (meta) metas.push(meta)
  }
  return metas
}

export function buildRoleChatIndex({ roleId, folder, chats, updatedAt, activeChatId, fallbackTitle = '新聊天' }) {
  const chatMetas = chatMetasFromChats(chats, fallbackTitle)
  return {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    roleId,
    roleFolder: folder,
    activeChatId: String(activeChatId || chats[0]?.id || ''),
    chatIds: chats.map((chat) => String(chat.id)),
    chatUpdatedAt: Object.fromEntries(chatMetas.map((meta) => [meta.id, meta.updatedAt])),
    chatMetas,
    updatedAt,
  }
}

export function buildGroupChatIndex({ groupId, folder, chats, updatedAt, activeChatId, fallbackTitle = '群聊' }) {
  const chatMetas = chatMetasFromChats(chats, fallbackTitle)
  return {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    groupId,
    groupFolder: folder,
    activeChatId: String(activeChatId || chats[0]?.id || ''),
    chatIds: chats.map((chat) => String(chat.id)),
    chatUpdatedAt: Object.fromEntries(chatMetas.map((meta) => [meta.id, meta.updatedAt])),
    chatMetas,
    updatedAt,
  }
}

export function readChatsIndex(outDir) {
  return readJsonObject(outDir, CHATS_INDEX_KEY, '聊天索引')
}

export function readGroupsIndex(outDir) {
  return readJsonObject(outDir, GROUPS_INDEX_KEY, '群组索引')
}

export function readProvidersIndex(outDir) {
  return readJsonObject(outDir, PROVIDERS_INDEX_KEY, '供应商索引')
}

export function writeChatsIndex(outDir, { roleOrder, roleFolders, updatedAt }) {
  return writeJsonValue(outDir, CHATS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt,
    roleOrder,
    roleFolders,
  })
}

export function writeGroupsIndex(outDir, { groupOrder, groupFolders, updatedAt }) {
  return writeJsonValue(outDir, GROUPS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt,
    groupOrder,
    groupFolders,
  })
}

export function writeProvidersIndex(outDir, { providerOrder, providerFolders, updatedAt }) {
  return writeJsonValue(outDir, PROVIDERS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt,
    providerOrder,
    providerFolders,
  })
}
