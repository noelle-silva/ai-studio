import { mergeMissingDefaults, unionStrings } from '../engine/json-merge.mjs'
import { registerTopic } from '../engine/registry.mjs'
import {
  buildRoleChatIndex,
  chatKey,
  readChatsIndex,
  readJsonObject,
  readProvidersIndex,
  roleChatIndexKey,
  roleKey,
  safeDirName,
  writeChatsIndex,
  writeJsonValue,
  META_KEY,
} from '../engine/split-storage.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { isPlainObject } from '../engine/validation.mjs'

const ROLE_NAME_POOL = Object.freeze(['批量研发', '批量运营', '批量审阅', '批量测试', '批量设计', '批量支持'])
const SYSTEM_PROMPT_POOL = Object.freeze([
  '你是批量会话样本角色：回答保持简洁，先给结论再给依据。',
  '你是批量会话样本角色：逐条列出事实，避免不确定的推断。',
  '你是批量会话样本角色：把复杂问题拆成可执行的小步骤。',
])
const QUESTION_POOL = Object.freeze([
  '请总结这一轮的关键结论，并标注仍然待确认的项。',
  '把上面的讨论整理成三条行动项，按优先级排序。',
  '指出最容易被忽略的风险，并给出验证命令。',
  '用一段代码示例说明批次隔离的实现方式。',
])
const ANSWER_POOL = Object.freeze([
  '结论：批次隔离依赖批次前缀与确定性时间，不存在跨批次键名冲突。',
  '行动项：先核验契约版本，再写入索引，最后校验产物清单。',
  '风险：同名文件夹与同一会话 ID 重复；验证方式是逐字节对比两次运行。',
  '实现：每个主题的伪随机源由 (seed, batchIndex, topicName) 派生，互不干扰。',
])

function padded(value) {
  return String(value).padStart(2, '0')
}

function buildMessages(context, options) {
  const { roleOrdinal, chatOrdinal, roleName, chatTitle } = options
  const baseMs = context.baseTimeMs + roleOrdinal * 3_600_000 + chatOrdinal * 60_000
  const messages = []
  let previousId = ''
  for (let step = 0; step < 4; step += 1) {
    const id = `bulk-msg-${context.batchPrefix}-${padded(roleOrdinal)}-${padded(chatOrdinal)}-${padded(step + 1)}`
    const isUser = step % 2 === 0
    const text = isUser ? QUESTION_POOL[(step / 2) % QUESTION_POOL.length] : ANSWER_POOL[((step - 1) / 2) % ANSWER_POOL.length]
    messages.push({
      id,
      role: isUser ? 'user' : 'assistant',
      speakerRoleId: '',
      content: isUser ? `${roleName}：${text}` : text,
      images: [],
      attachments: [],
      branchId: 'main',
      parentMid: previousId,
      pending: false,
      streaming: false,
      createdAt: baseMs + step * 1000,
      ...(isUser
        ? {}
        : { modelRef: { providerId: options.providerId, modelId: options.modelId } }),
    })
    previousId = id
  }
  const updatedAt = baseMs + 3000
  return {
    id: options.chatId,
    title: chatTitle,
    createdAt: baseMs,
    updatedAt,
    branching: {
      schemaVersion: 1,
      activeBranchId: 'main',
      branches: [
        { id: 'main', name: '主线', headMid: previousId, createdAt: baseMs, updatedAt, forkFromMid: '' },
      ],
    },
    messages,
  }
}

// 大规模会话主题：角色与多轮会话数量随 --scale 线性放缩。
export const bulkConversationsTopic = {
  name: 'bulk-conversations',
  category: 'synthetic',
  description: '确定性大规模角色与多轮会话集合，按 --scale 线性放缩',
  standaloneRaw: false,
  generate(context) {
    const chatsIndex = readChatsIndex(context.outDir)
    if (!isPlainObject(chatsIndex)) {
      throw new TestDataError('bulk-conversations 需要 base 主题已写入聊天索引')
    }
    const providersIndex = readProvidersIndex(context.outDir)
    if (!isPlainObject(providersIndex)) {
      throw new TestDataError('bulk-conversations 需要 base 主题已写入供应商索引')
    }
    const meta = readJsonObject(context.outDir, META_KEY, '数据契约元信息')
    if (!isPlainObject(meta)) {
      throw new TestDataError('bulk-conversations 需要 base 主题已写入数据契约元信息')
    }

    const providerOrder = Array.isArray(providersIndex.providerOrder) ? providersIndex.providerOrder : []
    const providerId = String(providerOrder[0] || '')
    const modelId = providerId ? 'demo-chat-model' : ''

    const scale = Math.max(1, context.scale)
    const roleCount = scale * 4
    const rolePlan = []
    for (let roleIndex = 1; roleIndex <= roleCount; roleIndex += 1) {
      const suffix = padded(roleIndex)
      const name = `${ROLE_NAME_POOL[(roleIndex - 1) % ROLE_NAME_POOL.length]}-${context.batchPrefix}-${suffix}`
      rolePlan.push({
        id: `bulk-role-${context.batchPrefix}-${suffix}`,
        name,
        folder: safeDirName(name, '角色'),
        systemPrompt: SYSTEM_PROMPT_POOL[context.rng.int(SYSTEM_PROMPT_POOL.length)],
        temperature: context.rng.intRange(1, 9) / 10,
      })
    }

    writeChatsIndex(context.outDir, {
      roleOrder: unionStrings(chatsIndex.roleOrder, rolePlan.map((role) => role.id)),
      roleFolders: {
        ...chatsIndex.roleFolders,
        ...Object.fromEntries(rolePlan.map((role) => [role.id, role.folder])),
      },
      updatedAt: context.baseTimeMs,
    })

    let chatCount = 0
    let messageCount = 0
    for (const [roleOffset, role] of rolePlan.entries()) {
      const roleOrdinal = roleOffset + 1
      writeJsonValue(context.outDir, roleKey(role.folder), {
        id: role.id,
        name: role.name,
        avatar: '🧪',
        avatarImage: '',
        systemPrompt: role.systemPrompt,
        temperature: role.temperature,
        modelRef: { providerId, modelId },
        createdAt: context.baseTimeMs,
        updatedAt: context.baseTimeMs,
      })

      const chats = []
      for (let chatIndex = 1; chatIndex <= 2; chatIndex += 1) {
        const chatId = `bulk-chat-${context.batchPrefix}-${padded(roleOrdinal)}-${padded(chatIndex)}`
        const chat = buildMessages(context, {
          roleOrdinal,
          chatOrdinal: chatIndex,
          chatId,
          chatTitle: `批量会话-${context.batchPrefix}-${padded(roleOrdinal)}-${padded(chatIndex)}`,
          roleName: role.name,
          providerId,
          modelId,
        })
        writeJsonValue(context.outDir, chatKey(role.folder, chatId), chat)
        chats.push(chat)
        chatCount += 1
        messageCount += chat.messages.length
      }
      writeJsonValue(
        context.outDir,
        roleChatIndexKey(role.folder),
        buildRoleChatIndex({
          roleId: role.id,
          folder: role.folder,
          chats,
          updatedAt: context.baseTimeMs,
          activeChatId: chats[0]?.id,
        }),
      )
    }

    writeJsonValue(context.outDir, META_KEY, {
      ...meta,
      ui: mergeMissingDefaults(meta.ui, {
        activeTargetKind: 'role',
        activeRoleId: rolePlan[0].id,
        activeGroupId: '',
      }),
      updatedAt: Math.max(Number(meta.updatedAt || 0), context.baseTimeMs),
    })

    return {
      counts: { roles: roleCount, chats: chatCount, messages: messageCount },
      notes: [`按 scale=${scale} 生成确定性批量角色与多轮会话`],
    }
  },
}

registerTopic(bulkConversationsTopic)
