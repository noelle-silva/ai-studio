import { TestDataError } from '../engine/errors.mjs'
import { defaultRegistry } from '../engine/registry.mjs'
import {
  CHATS_INDEX_KEY,
  GROUPS_INDEX_KEY,
  META_KEY,
  MIGRATIONS_KEY,
  PROVIDERS_INDEX_KEY,
  SPLIT_SCHEMA_VERSION,
  readJsonObject,
  writeJsonValue,
} from '../engine/split-storage.mjs'
import { isPlainObject } from '../engine/validation.mjs'

function assertContractVersion(value, expected, label) {
  if (!Number.isSafeInteger(value)) {
    throw new TestDataError(`${label} 必须是整数`)
  }
  if (value !== expected) {
    throw new TestDataError(`${label} 为 ${value}，与当前仓库期望的 ${expected} 不一致，拒绝 --append`)
  }
}

function assertSplitIndex(index, label, orderField, foldersField) {
  if (!isPlainObject(index)) {
    throw new TestDataError(`${label} 必须是对象`)
  }
  assertContractVersion(index.schemaVersion, SPLIT_SCHEMA_VERSION, `${label} schemaVersion`)
  if (!Array.isArray(index[orderField])) {
    throw new TestDataError(`${label} ${orderField} 必须是数组`)
  }
  if (!isPlainObject(index[foldersField])) {
    throw new TestDataError(`${label} ${foldersField} 必须是对象`)
  }
}

// append 批次只核验既有基底，绝不覆盖任何已有文件内容。
function reuseExistingBase(context) {
  const meta = readJsonObject(context.outDir, META_KEY, '数据契约元信息')
  if (!meta) {
    throw new TestDataError(`--append 要求数据契约元信息存在：${META_KEY}`)
  }
  assertContractVersion(meta.schemaVersion, context.dataSchemaVersion, '数据契约元信息 schemaVersion')
  assertContractVersion(meta.dataVersion, context.dataVersion, '数据契约元信息 dataVersion')
  if (!Number.isSafeInteger(meta.updatedAt)) {
    throw new TestDataError('数据契约元信息 updatedAt 必须是整数毫秒')
  }

  const migrations = readJsonObject(context.outDir, MIGRATIONS_KEY, '数据迁移账本')
  if (!migrations) {
    throw new TestDataError(`--append 要求数据迁移账本存在：${MIGRATIONS_KEY}`)
  }
  assertContractVersion(migrations.schemaVersion, 1, '数据迁移账本 schemaVersion')
  if (!Array.isArray(migrations.applied)) {
    throw new TestDataError('数据迁移账本 applied 必须是数组')
  }

  assertSplitIndex(readJsonObject(context.outDir, CHATS_INDEX_KEY, '聊天索引'), '聊天索引', 'roleOrder', 'roleFolders')
  assertSplitIndex(readJsonObject(context.outDir, GROUPS_INDEX_KEY, '群组索引'), '群组索引', 'groupOrder', 'groupFolders')
  assertSplitIndex(
    readJsonObject(context.outDir, PROVIDERS_INDEX_KEY, '供应商索引'),
    '供应商索引',
    'providerOrder',
    'providerFolders',
  )

  return {
    counts: { meta: 0, migrations: 0, indexes: 0 },
    notes: ['复用已有基底文件，未覆盖任何内容'],
  }
}

function writeFreshBase(context) {
  writeJsonValue(context.outDir, META_KEY, {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    updatedAt: context.baseTimeMs,
    ui: {},
    settings: {},
    favorites: { folders: [], chatRefsByFolderId: {} },
  })
  // 迁移账本的真实结构以 backend-go/migration_runner.go 的 migrationState 为准。
  writeJsonValue(context.outDir, MIGRATIONS_KEY, {
    schemaVersion: 1,
    updatedAt: context.baseTimeMs,
    applied: [],
  })
  writeJsonValue(context.outDir, CHATS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt: context.baseTimeMs,
    roleOrder: [],
    roleFolders: {},
  })
  writeJsonValue(context.outDir, GROUPS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt: context.baseTimeMs,
    groupOrder: [],
    groupFolders: {},
  })
  writeJsonValue(context.outDir, PROVIDERS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt: context.baseTimeMs,
    providerOrder: [],
    providerFolders: {},
  })

  return {
    counts: { meta: 1, migrations: 1, indexes: 3 },
    notes: [],
  }
}

export const baseTopic = {
  name: 'base',
  category: 'base',
  description: '必备基底：数据契约元信息、迁移账本与空拆分索引',
  standaloneRaw: false,
  generate(context) {
    if (context.mode === 'append') return reuseExistingBase(context)
    return writeFreshBase(context)
  },
}

export function registerBaseTopic(registry) {
  if (!registry || typeof registry.registerTopic !== 'function') {
    throw new TestDataError('registerBaseTopic 需要有效的主题注册表')
  }
  registry.registerTopic(baseTopic)
  return registry
}

registerBaseTopic(defaultRegistry)
