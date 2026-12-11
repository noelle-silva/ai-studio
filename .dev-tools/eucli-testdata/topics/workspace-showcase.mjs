import { mergeMissingDefaults, unionStrings } from '../engine/json-merge.mjs'
import { createPngBuffer } from '../engine/png.mjs'
import { registerTopic } from '../engine/registry.mjs'
import {
  buildGroupChatIndex,
  buildRoleChatIndex,
  chatKey,
  groupChatImageRelPath,
  groupChatIndexKey,
  groupChatKey,
  groupKey,
  readChatsIndex,
  readGroupsIndex,
  readJsonObject,
  readProvidersIndex,
  providerKey,
  roleChatImageRelPath,
  roleChatIndexKey,
  roleKey,
  safeDirName,
  writeChatsIndex,
  writeGroupsIndex,
  writeJsonValue,
  writeProvidersIndex,
  writeRelFileAtomic,
  META_KEY,
} from '../engine/split-storage.mjs'
import { isPlainObject } from '../engine/validation.mjs'
import { TestDataError } from '../engine/errors.mjs'

// 展示态的三家供应商全部指向本机占位端口，apiKey 使用可读的占位格式，
// 绝不采用真实供应商密钥形态，避免任何密钥扫描误报。
const PROVIDER_BLUEPRINTS = Object.freeze([
  {
    name: '本地演示供应商',
    models: ['demo-chat-model', 'demo-reason-model'],
  },
  {
    name: '局域网演示供应商',
    models: ['demo-chat-model', 'demo-vision-model'],
  },
  {
    name: '离线占位供应商',
    models: ['demo-chat-model'],
  },
])

const ROLE_BLUEPRINTS = Object.freeze([
  {
    name: '研发助手',
    avatar: '🧑‍💻',
    temperature: 0.4,
    modelId: 'demo-chat-model',
    systemPrompt: '你是研发助手：先复述目标，再给出可执行步骤与代码块。',
    chatTitles: ['接口设计讨论', '排查构建失败'],
  },
  {
    name: '文档编辑',
    avatar: '📝',
    temperature: 0.7,
    modelId: 'demo-chat-model',
    systemPrompt: '你是文档编辑：保持事实准确，输出结构化的中文说明。',
    chatTitles: ['发布说明草稿', '术语统一检查'],
  },
  {
    name: '数据审阅',
    avatar: '📊',
    temperature: 0.2,
    modelId: 'demo-reason-model',
    systemPrompt: '你是数据审阅：逐项核对指标，指出风险并给出复核建议。',
    chatTitles: ['周报数据复核', '异常指标归因'],
  },
])

const GROUP_BLUEPRINTS = Object.freeze([
  {
    name: '联合评审组',
    avatar: '👥',
    mode: 'roundRobin',
    memberIndexes: [0, 1],
    chatTitle: '评审纪要',
    prompt: '按轮询顺序依次发表意见，最后汇总为一条可执行结论。',
  },
  {
    name: '产品讨论组',
    avatar: '🧩',
    mode: 'random',
    memberIndexes: [0, 1, 2],
    chatTitle: '需求盘点',
    prompt: '每轮随机选择成员发言，保留分歧点并标注负责人。',
  },
])

const USER_PROMPTS = Object.freeze([
  '请先复述当前目标，再给出落盘路径与验证方式。',
  '补充一下极端情况：空目录、重复运行与版本不一致分别怎么处理？',
  '把结论整理成清单，并附上一段可以直接运行的示例代码。',
  '最后核对一遍产物结构，指出需要人工复核的地方。',
])

const SHOWCASE_SETTINGS = Object.freeze({
  streamEnabled: true,
  transparentChatBg: false,
  chatBgOpacity: 35,
  chatBgBlur: 6,
  topbarOpacity: 100,
  topbarBlur: 0,
  composerOpacity: 86,
  composerBlur: 10,
  branchTree: { dir: 'lr', view: 'float', followSelected: true, modalHotkey: '' },
  renderSafetyPolicy: 'original',
  userMessageCollapseEnabled: false,
  userMessageCollapseLines: 8,
})

function padded(value) {
  return String(value).padStart(2, '0')
}

function placeholderKey(context, ordinal) {
  const hash = (context.rng.int(0x100000000) >>> 0).toString(16).padStart(8, '0')
  return `td-placeholder-key-${hash}-${context.batchPrefix}-${padded(ordinal)}`
}

function buildProviderPlan(context) {
  return PROVIDER_BLUEPRINTS.map((blueprint, index) => {
    const suffix = padded(index + 1)
    const id = `provider-${context.batchPrefix}-${suffix}`
    return {
      id,
      name: `${blueprint.name}-${context.batchPrefix}-${suffix}`,
      folder: safeDirName(`${blueprint.name}-${context.batchPrefix}-${suffix}`, '供应商'),
      payload: {
        id,
        name: `${blueprint.name}-${context.batchPrefix}-${suffix}`,
        baseUrl: `http://127.0.0.1:${19001 + index}/v1`,
        apiKey: placeholderKey(context, index + 1),
        modelsCache: { items: [...blueprint.models], fetchedAt: context.baseTimeMs },
      },
    }
  })
}

function buildRolePlan(context, providers) {
  return ROLE_BLUEPRINTS.map((blueprint, index) => {
    const suffix = padded(index + 1)
    const id = `role-${context.batchPrefix}-${suffix}`
    const name = `${blueprint.name}-${context.batchPrefix}-${suffix}`
    const provider = providers[index % providers.length]
    return {
      id,
      name,
      folder: safeDirName(name, '角色'),
      payload: {
        id,
        name,
        avatar: blueprint.avatar,
        avatarImage: '',
        systemPrompt: blueprint.systemPrompt,
        temperature: blueprint.temperature,
        modelRef: { providerId: provider.id, modelId: blueprint.modelId },
        createdAt: context.baseTimeMs,
        updatedAt: context.baseTimeMs,
      },
      chatTitles: blueprint.chatTitles,
      providerId: provider.id,
      modelId: blueprint.modelId,
    }
  })
}

function buildGroupPlan(context, roles) {
  return GROUP_BLUEPRINTS.map((blueprint, index) => {
    const suffix = padded(index + 1)
    const id = `group-${context.batchPrefix}-${suffix}`
    const name = `${blueprint.name}-${context.batchPrefix}-${suffix}`
    const members = blueprint.memberIndexes.map((position) => roles[position])
    const weights = Object.fromEntries(members.map((role, position) => [role.id, position + 1]))
    return {
      id,
      name,
      folder: safeDirName(name, '群组'),
      payload: {
        id,
        name,
        avatar: blueprint.avatar,
        avatarImage: '',
        prompt: blueprint.prompt,
        mode: blueprint.mode,
        memberRoleIds: members.map((role) => role.id),
        roundRobinOrder: members.map((role) => role.id),
        random: { weightsByRoleId: weights, minCount: 1, maxCount: Math.min(2, members.length) },
        createdAt: context.baseTimeMs,
        updatedAt: context.baseTimeMs,
      },
      chatTitle: blueprint.chatTitle,
      members,
    }
  })
}

function buildMessages(context, options) {
  const { ordinal, chatTitle, roleName, providerId, modelId, imageRelPath } = options
  const baseMs = context.baseTimeMs + ordinal * 60_000
  const ids = [1, 2, 3, 4].map((step) => `msg-${context.batchPrefix}-${padded(ordinal)}-${padded(step)}`)
  const prompts = [
    `${roleName}：${USER_PROMPTS[0]}`,
    USER_PROMPTS[1],
    USER_PROMPTS[2],
    USER_PROMPTS[3],
  ]
  const answers = [
    [
      `### ${chatTitle}处理要点`,
      '',
      `- 角色：${roleName}`,
      `- 批次：${context.batchPrefix}`,
      '- 顺序：先核验真实契约，再写入展示数据',
      '',
      '```ts',
      `const plan = { role: '${roleName}', batch: '${context.batchPrefix}', ok: true }`,
      'console.log(plan)',
      '```',
    ].join('\n'),
    [
      '### 契约核对',
      '',
      '1. `meta/index` 的 `schemaVersion` 与 `dataVersion` 来自 Go 源码常量；',
      '2. 空目录允许 `fresh`，重复运行只允许 `append`；',
      '3. 版本不一致立即拒绝，不静默回退。',
      '',
      '```json',
      `{ "batch": "${context.batchPrefix}", "append": true }`,
      '```',
    ].join('\n'),
  ]

  const messages = []
  let previousId = ''
  for (let index = 0; index < prompts.length; index += 1) {
    const id = ids[index]
    const isUser = index % 2 === 0
    const createdAt = baseMs + index * 1000
    const message = {
      id,
      role: isUser ? 'user' : 'assistant',
      speakerRoleId: '',
      content: isUser ? prompts[index] : answers[(index - 1) / 2],
      images: isUser && index === 2 && imageRelPath ? [imageRelPath] : [],
      attachments: [],
      branchId: 'main',
      parentMid: previousId,
      pending: false,
      streaming: false,
      createdAt,
    }
    if (!isUser) message.modelRef = { providerId, modelId }
    messages.push(message)
    previousId = id
  }

  const updatedAt = baseMs + (prompts.length - 1) * 1000
  return {
    id: options.chatId,
    title: chatTitle,
    createdAt: baseMs,
    updatedAt,
    branching: {
      schemaVersion: 1,
      activeBranchId: 'main',
      branches: [
        {
          id: 'main',
          name: '主线',
          headMid: previousId,
          createdAt: baseMs,
          updatedAt,
          forkFromMid: '',
        },
      ],
    },
    messages,
  }
}

function writeImage(outDir, relPath, color) {
  writeRelFileAtomic(outDir, relPath, createPngBuffer({ width: 1, height: 1, color }))
}

function nextPngColor(context) {
  return [context.rng.int(256), context.rng.int(256), context.rng.int(256), 255]
}

function requireIndex(index, label) {
  if (!isPlainObject(index)) {
    throw new TestDataError(`${label}不存在或不合法，请先运行 base 主题`)
  }
  return index
}

// 展示态主题：占位供应商、多角色、多轮富文本/代码块会话、群聊与 1×1 PNG 参考图。
export const workspaceShowcaseTopic = {
  name: 'workspace-showcase',
  category: 'curated',
  description: '多供应商、多角色与多轮会话展示态，含群聊与 PNG 参考图资产',
  standaloneRaw: false,
  generate(context) {
    const existingChats = requireIndex(readChatsIndex(context.outDir), '聊天索引')
    const existingGroups = requireIndex(readGroupsIndex(context.outDir), '群组索引')
    const existingProviders = requireIndex(readProvidersIndex(context.outDir), '供应商索引')
    const meta = requireIndex(readJsonObject(context.outDir, META_KEY, '数据契约元信息'), '数据契约元信息')

    const providers = buildProviderPlan(context)
    const roles = buildRolePlan(context, providers)
    const groups = buildGroupPlan(context, roles)

    writeProvidersIndex(context.outDir, {
      providerOrder: unionStrings(existingProviders.providerOrder, providers.map((provider) => provider.id)),
      providerFolders: {
        ...existingProviders.providerFolders,
        ...Object.fromEntries(providers.map((provider) => [provider.id, provider.folder])),
      },
      updatedAt: context.baseTimeMs,
    })
    for (const provider of providers) {
      writeJsonValue(context.outDir, providerKey(provider.folder), provider.payload)
    }

    writeChatsIndex(context.outDir, {
      roleOrder: unionStrings(existingChats.roleOrder, roles.map((role) => role.id)),
      roleFolders: {
        ...existingChats.roleFolders,
        ...Object.fromEntries(roles.map((role) => [role.id, role.folder])),
      },
      updatedAt: context.baseTimeMs,
    })

    let roleChatCount = 0
    let imageCount = 0
    let ordinal = 0
    roles.forEach((role, roleIndex) => {
      writeJsonValue(context.outDir, roleKey(role.folder), role.payload)
      const chats = []
      role.chatTitles.forEach((title, chatIndex) => {
        ordinal += 1
        const chatId = `chat-${context.batchPrefix}-r${padded(roleIndex + 1)}-c${padded(chatIndex + 1)}`
        const imageRelPath = chatIndex === 0
          ? roleChatImageRelPath(role.folder, chatId, 'ref-image.png')
          : ''
        if (imageRelPath) {
          writeImage(context.outDir, imageRelPath, nextPngColor(context))
          imageCount += 1
        }
        const chat = buildMessages(context, {
          ordinal,
          chatId,
          chatTitle: title,
          roleName: role.name,
          providerId: role.providerId,
          modelId: role.modelId,
          imageRelPath,
        })
        writeJsonValue(context.outDir, chatKey(role.folder, chatId), chat)
        chats.push(chat)
        roleChatCount += 1
      })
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
    })

    writeGroupsIndex(context.outDir, {
      groupOrder: unionStrings(existingGroups.groupOrder, groups.map((group) => group.id)),
      groupFolders: {
        ...existingGroups.groupFolders,
        ...Object.fromEntries(groups.map((group) => [group.id, group.folder])),
      },
      updatedAt: context.baseTimeMs,
    })

    let groupChatCount = 0
    groups.forEach((group, groupIndex) => {
      writeJsonValue(context.outDir, groupKey(group.folder), group.payload)
      const chatId = `groupchat-${context.batchPrefix}-${padded(groupIndex + 1)}-01`
      const imageRelPath = groupChatImageRelPath(group.folder, chatId, 'ref-image.png')
      writeImage(context.outDir, imageRelPath, nextPngColor(context))
      imageCount += 1
      ordinal += 1
      const chat = buildMessages(context, {
        ordinal,
        chatId,
        chatTitle: group.chatTitle,
        roleName: group.members.map((role) => role.name).join('、'),
        providerId: group.members[0].providerId,
        modelId: group.members[0].modelId,
        imageRelPath,
      })
      writeJsonValue(context.outDir, groupChatKey(group.folder, chatId), chat)
      writeJsonValue(
        context.outDir,
        groupChatIndexKey(group.folder),
        buildGroupChatIndex({
          groupId: group.id,
          folder: group.folder,
          chats: [chat],
          updatedAt: context.baseTimeMs,
          activeChatId: chatId,
        }),
      )
      groupChatCount += 1
    })

    writeJsonValue(context.outDir, META_KEY, {
      ...meta,
      ui: mergeMissingDefaults(meta.ui, {
        activeTargetKind: 'role',
        activeRoleId: roles[0].id,
        activeGroupId: '',
      }),
      settings: mergeMissingDefaults(meta.settings, SHOWCASE_SETTINGS),
      favorites: mergeMissingDefaults(meta.favorites, { folders: [], chatRefsByFolderId: {} }),
      updatedAt: Math.max(Number(meta.updatedAt || 0), context.baseTimeMs),
    })

    return {
      counts: {
        providers: providers.length,
        roles: roles.length,
        roleChats: roleChatCount,
        groups: groups.length,
        groupChats: groupChatCount,
        chats: roleChatCount + groupChatCount,
        images: imageCount,
      },
      notes: ['展示态包含本地占位供应商与 1×1 PNG 参考图资产'],
    }
  },
}

registerTopic(workspaceShowcaseTopic)
