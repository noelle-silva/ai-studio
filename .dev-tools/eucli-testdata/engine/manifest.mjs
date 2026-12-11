import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import {
  assertNonEmptyString,
  assertPositiveInteger,
  isNonEmptyString,
  isPlainObject,
} from './validation.mjs'

export const MANIFEST_FILE = '.testdata-manifest.json'
export const MANIFEST_TOOL = 'ai-studio-testdata'
export const MANIFEST_SCHEMA_VERSION = 1
export const BATCH_MODES = Object.freeze(['fresh', 'reset', 'append'])

export function manifestPath(outDir) {
  if (!isNonEmptyString(outDir)) {
    throw new TestDataError('输出目录不能为空')
  }
  return path.join(outDir, MANIFEST_FILE)
}

export function formatBatchPrefix(batchIndex) {
  assertPositiveInteger(batchIndex, 'batchIndex')
  return `b${String(batchIndex).padStart(3, '0')}`
}

// 新建清单只包含工具标识、清单格式版本与当前仓库的数据契约版本。
export function createManifest({ dataSchemaVersion, dataVersion }) {
  assertPositiveInteger(dataSchemaVersion, 'dataSchemaVersion')
  assertPositiveInteger(dataVersion, 'dataVersion')
  return {
    tool: MANIFEST_TOOL,
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    dataSchemaVersion,
    dataVersion,
    batches: [],
  }
}

function validateCounts(counts, label) {
  if (!isPlainObject(counts)) {
    throw new TestDataError(`${label} 必须是对象`)
  }
  for (const [topicName, metrics] of Object.entries(counts)) {
    assertNonEmptyString(topicName, `${label} 的主题名`)
    if (!isPlainObject(metrics)) {
      throw new TestDataError(`${label}.${topicName} 必须是对象`)
    }
    for (const [metricName, value] of Object.entries(metrics)) {
      assertNonEmptyString(metricName, `${label}.${topicName} 的计数名`)
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TestDataError(`${label}.${topicName}.${metricName} 必须是非负安全整数`)
      }
    }
  }
}

function validateBatch(batch, position) {
  const label = `batches[${position}]`
  if (!isPlainObject(batch)) {
    throw new TestDataError(`${label} 必须是对象`)
  }
  assertPositiveInteger(batch.batchIndex, `${label}.batchIndex`)
  if (batch.batchIndex !== position + 1) {
    throw new TestDataError(`${label}.batchIndex 必须等于 ${position + 1}，实际为 ${batch.batchIndex}`)
  }
  if (batch.batchPrefix !== formatBatchPrefix(batch.batchIndex)) {
    throw new TestDataError(
      `${label}.batchPrefix 必须是 ${formatBatchPrefix(batch.batchIndex)}，实际为 ${batch.batchPrefix}`,
    )
  }
  if (!BATCH_MODES.includes(batch.mode)) {
    throw new TestDataError(`${label}.mode 非法：${batch.mode}`)
  }
  if (!Number.isSafeInteger(batch.seed)) {
    throw new TestDataError(`${label}.seed 必须是安全整数`)
  }
  if (batch.preset !== null) {
    assertNonEmptyString(batch.preset, `${label}.preset`)
  }
  if (!Array.isArray(batch.topics) || batch.topics.length === 0) {
    throw new TestDataError(`${label}.topics 必须是非空字符串数组`)
  }
  const seenTopics = new Set()
  for (const topicName of batch.topics) {
    assertNonEmptyString(topicName, `${label}.topics 的主题名`)
    if (seenTopics.has(topicName)) {
      throw new TestDataError(`${label}.topics 包含重复主题：${topicName}`)
    }
    seenTopics.add(topicName)
  }
  validateCounts(batch.counts, `${label}.counts`)
}

// 清单结构校验：任何字段不合法都立即抛错，绝不带着损坏清单继续运行。
export function validateManifest(manifest) {
  if (!isPlainObject(manifest)) {
    throw new TestDataError('清单必须是对象')
  }
  if (manifest.tool !== MANIFEST_TOOL) {
    throw new TestDataError(`清单 tool 必须是 "${MANIFEST_TOOL}"，实际为 ${String(manifest.tool)}`)
  }
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new TestDataError(
      `清单 schemaVersion 必须是 ${MANIFEST_SCHEMA_VERSION}，实际为 ${String(manifest.schemaVersion)}`,
    )
  }
  assertPositiveInteger(manifest.dataSchemaVersion, '清单 dataSchemaVersion')
  assertPositiveInteger(manifest.dataVersion, '清单 dataVersion')
  if (!Array.isArray(manifest.batches)) {
    throw new TestDataError('清单 batches 必须是数组')
  }
  manifest.batches.forEach(validateBatch)
  return true
}

export function readManifest(outDir) {
  const filePath = manifestPath(outDir)
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new TestDataError(`读取清单失败：${filePath}`, { cause: error })
  }

  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`清单不是合法 JSON：${filePath}`, { cause: error })
  }
  validateManifest(parsed)
  return parsed
}

export function writeManifest(outDir, manifest) {
  validateManifest(manifest)
  writeJsonAtomic(manifestPath(outDir), manifest)
  return manifest
}
