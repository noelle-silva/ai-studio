import fs from 'node:fs'
import path from 'node:path'
import { registerTopic } from '../engine/registry.mjs'
import {
  CHATS_INDEX_KEY,
  GROUPS_INDEX_KEY,
  META_KEY,
  MIGRATIONS_KEY,
  PROVIDERS_INDEX_KEY,
  SPLIT_SCHEMA_VERSION,
  writeJsonValue,
  writeRelFileAtomic,
} from '../engine/split-storage.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { isPlainObject } from '../engine/validation.mjs'

// 本主题的快照结构刻意冻结：绝不读取当前时钟，也绝不随当前 schema 演进重写；
// 仅契约版本数字来自真实源码，异常值 999 / 99 是本主题的固定反证输入。
const FROZEN_TIMESTAMP_MS = 1704067200000
const FUTURE_DATA_VERSION = 999
const INVALID_SCHEMA_VERSION = 99
const ALL_VARIANTS_SELECTOR = 'all-variants'
const VARIANT_NAMES = Object.freeze(['future-version', 'corrupt-meta', 'invalid-schema'])
const LEGAL_VARIANTS = Object.freeze([...VARIANT_NAMES, ALL_VARIANTS_SELECTOR])
const LEGAL_VARIANTS_TEXT = LEGAL_VARIANTS.join('、')

function legalMeta(context, overrides = {}) {
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    updatedAt: FROZEN_TIMESTAMP_MS,
    ui: {},
    settings: {},
    favorites: { folders: [], chatRefsByFolderId: {} },
    ...overrides,
  }
}

function legalMigrations(context) {
  return {
    schemaVersion: 1,
    updatedAt: FROZEN_TIMESTAMP_MS,
    applied: [],
  }
}

function writeLegalSkeleton(context, outDir) {
  writeJsonValue(outDir, META_KEY, legalMeta(context))
  writeJsonValue(outDir, MIGRATIONS_KEY, legalMigrations(context))
  writeJsonValue(outDir, CHATS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt: FROZEN_TIMESTAMP_MS,
    roleOrder: [],
    roleFolders: {},
  })
  writeJsonValue(outDir, GROUPS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt: FROZEN_TIMESTAMP_MS,
    groupOrder: [],
    groupFolders: {},
  })
  writeJsonValue(outDir, PROVIDERS_INDEX_KEY, {
    schemaVersion: SPLIT_SCHEMA_VERSION,
    updatedAt: FROZEN_TIMESTAMP_MS,
    providerOrder: [],
    providerFolders: {},
  })
  return 5
}

function variantError(reason) {
  return new TestDataError(`corrupt-and-legacy ${reason}；合法变体：${LEGAL_VARIANTS_TEXT}`)
}

// 变体选择：缺省或 variant 为空时生成全部隔离变体；
// 未知变体与非法规格立即抛错，绝不静默回退。
function selectVariants(customSpecRaw) {
  if (customSpecRaw === null || customSpecRaw === undefined) {
    return [...VARIANT_NAMES]
  }

  let spec
  try {
    spec = JSON.parse(customSpecRaw)
  } catch (error) {
    throw new TestDataError(
      `corrupt-and-legacy 的 customSpecRaw 不是合法 JSON；合法变体：${LEGAL_VARIANTS_TEXT}`,
      { cause: error },
    )
  }
  if (!isPlainObject(spec)) {
    throw variantError('的 customSpecRaw 必须是形如 {"variant":"future-version"} 的 JSON 对象')
  }

  const rawVariant = spec.variant
  if (rawVariant === undefined || rawVariant === null) {
    return [...VARIANT_NAMES]
  }
  if (typeof rawVariant !== 'string') {
    throw variantError('的 customSpecRaw.variant 必须是字符串')
  }

  const variant = rawVariant.trim()
  if (variant === '' || variant === ALL_VARIANTS_SELECTOR) {
    return [...VARIANT_NAMES]
  }
  if (!VARIANT_NAMES.includes(variant)) {
    throw variantError(`的未知变体「${rawVariant}」`)
  }
  return [variant]
}

// 未来版本：元信息与迁移账本均为合法 JSON，只是 dataVersion 高于程序支持。
function writeFutureVersion(context, outDir) {
  writeLegalSkeleton(context, outDir)
  writeJsonValue(outDir, META_KEY, legalMeta(context, { dataVersion: FUTURE_DATA_VERSION }))
  return 5
}

// 损坏主索引：meta/index 在写入途中被截断，JSON 结构不完整。
function writeCorruptMeta(context, outDir) {
  writeLegalSkeleton(context, outDir)
  const truncated = `{
  "schemaVersion": ${context.dataSchemaVersion},
  "dataVersion": ${context.dataVersion},
  "updatedAt": ${FROZEN_TIMESTAMP_MS},
  "ui": {
`
  writeRelFileAtomic(outDir, `${META_KEY}.json`, truncated)
  return 5
}

// 非法 schema：meta/index 的 schemaVersion 与程序支持版本不一致。
function writeInvalidSchema(context, outDir) {
  writeLegalSkeleton(context, outDir)
  writeJsonValue(outDir, META_KEY, legalMeta(context, { schemaVersion: INVALID_SCHEMA_VERSION }))
  return 5
}

function writeVariant(context, variantName) {
  const variantDir = path.join(context.outDir, variantName)
  fs.mkdirSync(variantDir, { recursive: true })
  if (variantName === 'future-version') return writeFutureVersion(context, variantDir)
  if (variantName === 'corrupt-meta') return writeCorruptMeta(context, variantDir)
  if (variantName === 'invalid-schema') return writeInvalidSchema(context, variantDir)
  throw variantError(`的内部变体映射缺失：${variantName}`)
}

export const corruptAndLegacyTopic = {
  name: 'corrupt-and-legacy',
  category: 'legacy',
  description: '冻结高版本、损坏主索引与非法 schema 的隔离反证快照',
  standaloneRaw: true,
  generate(context) {
    const variants = selectVariants(context.customSpecRaw)
    let files = 0
    for (const variantName of variants) {
      files += writeVariant(context, variantName)
    }
    return {
      counts: { variants: variants.length, files },
      notes: [`已生成冻结变体：${variants.join('、')}`],
    }
  },
}

registerTopic(corruptAndLegacyTopic)
