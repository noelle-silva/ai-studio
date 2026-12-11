import { mergeOverride } from '../engine/json-merge.mjs'
import { registerTopic } from '../engine/registry.mjs'
import {
  chatKey,
  chatMetaFromChat,
  groupChatIndexKey,
  groupChatKey,
  readChatsIndex,
  readGroupsIndex,
  readJsonObject,
  roleChatIndexKey,
  roleKey,
  writeJsonValue,
  META_KEY,
} from '../engine/split-storage.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { isNonEmptyString, isPlainObject } from '../engine/validation.mjs'

const TOP_LEVEL_KEYS = Object.freeze(['meta', 'roles', 'chats'])
const META_SECTION_KEYS = Object.freeze(['ui', 'settings', 'favorites'])
const PROTECTED_META_KEYS = Object.freeze(['schemaVersion', 'dataVersion', 'updatedAt'])
const ROLE_FIELDS = Object.freeze(['name', 'avatar', 'avatarImage', 'systemPrompt', 'temperature', 'modelRef'])
const CHAT_FIELDS = Object.freeze(['title'])

const SPEC_EXAMPLE = `{
  "meta": { "settings": { "demoMarker": "ready" } },
  "roles": { "role-b001-01": { "name": "自定义角色名" } },
  "chats": { "chat-b001-r01-c01": { "title": "自定义会话标题" } }
}`

function specError(message, cause) {
  return new TestDataError(`${message}\n示例：\n${SPEC_EXAMPLE}`, cause === undefined ? undefined : { cause })
}

function assertObjectFields(value, allowed, label) {
  for (const field of Object.keys(value)) {
    if (!allowed.includes(field)) {
      throw specError(`custom-inject 规格的 ${label}.${field} 不是合法字段；仅允许 ${allowed.join('、')}。`)
    }
  }
}

function validateMetaSection(meta) {
  if (!isPlainObject(meta)) {
    throw specError('custom-inject 规格的 meta 必须是对象。')
  }
  for (const key of Object.keys(meta)) {
    if (PROTECTED_META_KEYS.includes(key)) {
      throw specError(`custom-inject 不允许覆写 meta.${key}；契约版本与基准时间由引擎维护。`)
    }
    if (!META_SECTION_KEYS.includes(key)) {
      throw specError(`custom-inject 规格的 meta.${key} 不是合法字段；仅允许 ${META_SECTION_KEYS.join('、')}。`)
    }
    if (!isPlainObject(meta[key])) {
      throw specError(`custom-inject 规格的 meta.${key} 必须是对象。`)
    }
  }
}

function validateRoleOverrides(roleOverrides) {
  if (!isPlainObject(roleOverrides)) {
    throw specError('custom-inject 规格的 roles 必须是对象。')
  }
  for (const [roleId, override] of Object.entries(roleOverrides)) {
    if (!isPlainObject(override)) {
      throw specError(`custom-inject 规格的 roles.${roleId} 必须是对象。`)
    }
    assertObjectFields(override, ROLE_FIELDS, `roles.${roleId}`)
    if ('name' in override && !isNonEmptyString(override.name)) {
      throw specError(`custom-inject 规格的 roles.${roleId}.name 必须是非空字符串。`)
    }
    for (const field of ['avatar', 'avatarImage', 'systemPrompt']) {
      if (field in override && typeof override[field] !== 'string') {
        throw specError(`custom-inject 规格的 roles.${roleId}.${field} 必须是字符串。`)
      }
    }
    if ('temperature' in override) {
      if (typeof override.temperature !== 'number' || !Number.isFinite(override.temperature)) {
        throw specError(`custom-inject 规格的 roles.${roleId}.temperature 必须是有限数字。`)
      }
    }
    if ('modelRef' in override) {
      if (!isPlainObject(override.modelRef)) {
        throw specError(`custom-inject 规格的 roles.${roleId}.modelRef 必须是对象。`)
      }
      assertObjectFields(override.modelRef, ['providerId', 'modelId'], `roles.${roleId}.modelRef`)
      for (const field of ['providerId', 'modelId']) {
        if (field in override.modelRef && typeof override.modelRef[field] !== 'string') {
          throw specError(`custom-inject 规格的 roles.${roleId}.modelRef.${field} 必须是字符串。`)
        }
      }
    }
  }
}

function validateChatOverrides(chatOverrides) {
  if (!isPlainObject(chatOverrides)) {
    throw specError('custom-inject 规格的 chats 必须是对象。')
  }
  for (const [chatId, override] of Object.entries(chatOverrides)) {
    if (!isPlainObject(override)) {
      throw specError(`custom-inject 规格的 chats.${chatId} 必须是对象。`)
    }
    assertObjectFields(override, CHAT_FIELDS, `chats.${chatId}`)
    if ('title' in override && !isNonEmptyString(override.title)) {
      throw specError(`custom-inject 规格的 chats.${chatId}.title 必须是非空字符串。`)
    }
  }
}

function parseSpec(raw) {
  if (!isNonEmptyString(raw)) {
    throw specError('custom-inject 需要 JSON 规格：请通过 --custom-file 或 --custom-json 提供。')
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw specError(`custom-inject 规格不是合法 JSON：${detail}`, error)
  }
  if (!isPlainObject(parsed)) {
    throw specError('custom-inject 规格必须是 JSON 对象。')
  }

  const unknownKeys = Object.keys(parsed).filter((key) => !TOP_LEVEL_KEYS.includes(key))
  if (unknownKeys.length > 0) {
    throw specError(
      `custom-inject 规格含未知顶层键：${unknownKeys.join('、')}；仅允许 ${TOP_LEVEL_KEYS.join('、')}。`,
    )
  }

  const spec = {
    meta: parsed.meta === undefined ? {} : parsed.meta,
    roles: parsed.roles === undefined ? {} : parsed.roles,
    chats: parsed.chats === undefined ? {} : parsed.chats,
  }
  validateMetaSection(spec.meta)
  validateRoleOverrides(spec.roles)
  validateChatOverrides(spec.chats)

  const hasContent =
    Object.keys(spec.meta).length > 0
    || Object.keys(spec.roles).length > 0
    || Object.keys(spec.chats).length > 0
  if (!hasContent) {
    throw specError(`custom-inject 规格为空：${TOP_LEVEL_KEYS.join('、')} 至少需要一个非空对象。`)
  }
  return spec
}

// 写入前先完成全部目标定位与合并计划，任一校验失败都不会留下半成品。
function planMetaInjection(context, meta) {
  if (Object.keys(meta).length === 0) return null
  const existing = readJsonObject(context.outDir, META_KEY, '数据契约元信息')
  if (!existing) {
    throw new TestDataError('custom-inject 需要 base 主题已写入数据契约元信息')
  }
  return {
    keyCount: Object.keys(meta).length,
    value: {
      ...mergeOverride(existing, meta),
      updatedAt: Math.max(Number(existing.updatedAt || 0), context.baseTimeMs),
    },
  }
}

function findRoleEntry(chatsIndex, roleId) {
  const roleOrder = Array.isArray(chatsIndex.roleOrder) ? chatsIndex.roleOrder : []
  const roleFolders = isPlainObject(chatsIndex.roleFolders) ? chatsIndex.roleFolders : {}
  if (!roleOrder.includes(roleId)) return null
  const folder = String(roleFolders[roleId] || '')
  return folder ? { folder } : null
}

function planRoleInjections(context, roleOverrides, chatsIndex) {
  const writes = []
  for (const [roleId, override] of Object.entries(roleOverrides)) {
    const entry = findRoleEntry(chatsIndex, roleId)
    if (!entry) {
      throw new TestDataError(`custom-inject 未找到角色：${roleId}`)
    }
    const key = roleKey(entry.folder)
    const role = readJsonObject(context.outDir, key, `角色 ${roleId}`)
    if (!role) {
      throw new TestDataError(`custom-inject 读取角色失败：${roleId}（${entry.folder}）`)
    }
    writes.push({
      key,
      value: { ...mergeOverride(role, override), updatedAt: context.baseTimeMs },
    })
  }
  return writes
}

function collectRoleChatMatches(context, chatsIndex, chatId, found) {
  const roleOrder = Array.isArray(chatsIndex.roleOrder) ? chatsIndex.roleOrder : []
  const roleFolders = isPlainObject(chatsIndex.roleFolders) ? chatsIndex.roleFolders : {}
  for (const roleId of roleOrder) {
    const folder = String(roleFolders[roleId] || '')
    if (!folder) continue
    const indexKey = roleChatIndexKey(folder)
    const index = readJsonObject(context.outDir, indexKey, `角色聊天索引 ${roleId}`)
    if (!index) continue
    const chatIds = Array.isArray(index.chatIds) ? index.chatIds : []
    if (chatIds.includes(chatId)) found.push({ kind: 'role', indexKey, folder, chatId })
  }
}

function collectGroupChatMatches(context, groupsIndex, chatId, found) {
  const groupOrder = Array.isArray(groupsIndex.groupOrder) ? groupsIndex.groupOrder : []
  const groupFolders = isPlainObject(groupsIndex.groupFolders) ? groupsIndex.groupFolders : {}
  for (const groupId of groupOrder) {
    const folder = String(groupFolders[groupId] || '')
    if (!folder) continue
    const indexKey = groupChatIndexKey(folder)
    const index = readJsonObject(context.outDir, indexKey, `群聊会话索引 ${groupId}`)
    if (!index) continue
    const chatIds = Array.isArray(index.chatIds) ? index.chatIds : []
    if (chatIds.includes(chatId)) found.push({ kind: 'group', indexKey, folder, chatId })
  }
}

function locateChat(context, chatId, chatsIndex, groupsIndex) {
  const found = []
  collectRoleChatMatches(context, chatsIndex, chatId, found)
  collectGroupChatMatches(context, groupsIndex, chatId, found)
  if (found.length === 0) {
    throw new TestDataError(`custom-inject 未找到会话：${chatId}`)
  }
  if (found.length > 1) {
    throw new TestDataError(`custom-inject 会话 ID 在多个索引中重复：${chatId}`)
  }
  return found[0]
}

function planChatInjections(context, chatOverrides, chatsIndex, groupsIndex) {
  const writes = []
  for (const [chatId, override] of Object.entries(chatOverrides)) {
    const location = locateChat(context, chatId, chatsIndex, groupsIndex)
    const key = location.kind === 'role'
      ? chatKey(location.folder, chatId)
      : groupChatKey(location.folder, chatId)
    const chat = readJsonObject(context.outDir, key, `会话 ${chatId}`)
    if (!chat) {
      throw new TestDataError(`custom-inject 读取会话失败：${chatId}`)
    }
    writes.push({
      location,
      key,
      value: { ...mergeOverride(chat, override), updatedAt: context.baseTimeMs },
    })
  }
  return writes
}

function applyChatIndexUpdate(context, location, chat) {
  const index = readJsonObject(context.outDir, location.indexKey, '会话索引')
  const meta = chatMetaFromChat(chat, location.kind === 'role' ? '新聊天' : '群聊')
  const metas = Array.isArray(index.chatMetas) ? index.chatMetas : []
  writeJsonValue(context.outDir, location.indexKey, {
    ...index,
    chatMetas: metas.map((item) => (String(item?.id || '') === location.chatId ? meta : item)),
    chatUpdatedAt: {
      ...(isPlainObject(index.chatUpdatedAt) ? index.chatUpdatedAt : {}),
      [location.chatId]: meta.updatedAt,
    },
    updatedAt: context.baseTimeMs,
  })
}

// 定向注入：meta 深合并覆写；roles / chats 按真实角色与会话 ID 精确改写。
export const customInjectTopic = {
  name: 'custom-inject',
  category: 'custom',
  description: '参数化定向注入：覆写数据契约元信息、角色属性与会话标题',
  standaloneRaw: false,
  generate(context) {
    const spec = parseSpec(context.customSpecRaw)
    const chatsIndex = readChatsIndex(context.outDir)
    if (!isPlainObject(chatsIndex)) {
      throw new TestDataError('custom-inject 需要 base 主题已写入聊天索引')
    }
    const groupsIndex = readGroupsIndex(context.outDir)
    if (!isPlainObject(groupsIndex)) {
      throw new TestDataError('custom-inject 需要 base 主题已写入群组索引')
    }

    // 先完成全部定位与合并计划，再统一落盘，避免 append 半途失败留下半成品。
    const metaPlan = planMetaInjection(context, spec.meta)
    const roleWrites = planRoleInjections(context, spec.roles, chatsIndex)
    const chatWrites = planChatInjections(context, spec.chats, chatsIndex, groupsIndex)

    if (metaPlan) writeJsonValue(context.outDir, META_KEY, metaPlan.value)
    for (const write of roleWrites) writeJsonValue(context.outDir, write.key, write.value)
    for (const write of chatWrites) {
      writeJsonValue(context.outDir, write.key, write.value)
      applyChatIndexUpdate(context, write.location, write.value)
    }

    const appliedSections = []
    if (metaPlan) appliedSections.push('meta')
    if (roleWrites.length > 0) appliedSections.push('roles')
    if (chatWrites.length > 0) appliedSections.push('chats')

    return {
      counts: {
        metaKeys: metaPlan ? metaPlan.keyCount : 0,
        roles: roleWrites.length,
        chats: chatWrites.length,
      },
      notes: [`已定向注入：${appliedSections.join('、')}`],
    }
  },
}

registerTopic(customInjectTopic)
