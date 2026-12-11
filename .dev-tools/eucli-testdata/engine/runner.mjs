import fs from 'node:fs'
import { TestDataError } from './errors.mjs'
import { prepareBatchDirectory } from './lifecycle.mjs'
import { BATCH_MODES, manifestPath, writeManifest } from './manifest.mjs'
import { loadDataContractVersion, resolveRepoRoot, resolveSafeOutDir } from './paths.mjs'
import { createTopicRNG } from './prng.mjs'
import { defaultRegistry } from './registry.mjs'
import { assertSafeInteger, isPlainObject } from './validation.mjs'

export const DEFAULT_SEED = 20261211
export const DEFAULT_SCALE = 1
const BASE_TIME_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0)
const DAY_MS = 86400000

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeTopicResult(result, topicName) {
  if (result === undefined || result === null) {
    return { counts: {}, notes: [] }
  }
  if (!isPlainObject(result)) {
    throw new TestDataError(`主题「${topicName}」的 generate 必须返回对象或空值`)
  }

  const rawCounts = result.counts === undefined ? {} : result.counts
  if (!isPlainObject(rawCounts)) {
    throw new TestDataError(`主题「${topicName}」的 counts 必须是对象`)
  }
  const counts = {}
  for (const [metricName, value] of Object.entries(rawCounts)) {
    if (metricName.trim() === '') {
      throw new TestDataError(`主题「${topicName}」的 counts 含空计数名`)
    }
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TestDataError(`主题「${topicName}」的 counts.${metricName} 必须是非负安全整数`)
    }
    counts[metricName] = value
  }

  const rawNotes = result.notes === undefined ? [] : result.notes
  if (!Array.isArray(rawNotes) || rawNotes.some((note) => typeof note !== 'string')) {
    throw new TestDataError(`主题「${topicName}」的 notes 必须是字符串数组`)
  }
  return { counts, notes: [...rawNotes] }
}

function createBatchContext(options) {
  return {
    outDir: options.outDir,
    repoRoot: options.repoRoot,
    dataSchemaVersion: options.dataSchemaVersion,
    dataVersion: options.dataVersion,
    seed: options.seed,
    batchIndex: options.batchIndex,
    batchPrefix: options.batchPrefix,
    scale: options.scale,
    mode: options.mode,
    baseTimeMs: options.baseTimeMs,
    baseTimeISO: options.baseTimeISO,
    rng: createTopicRNG(options.seed, options.batchIndex, options.topic.name),
    customSpecRaw: options.customSpecRaw,
    state: options.state,
  }
}

export function generate(request = {}, registry = defaultRegistry) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new TestDataError('生成请求必须是对象')
  }
  if (!registry || typeof registry.resolvePlan !== 'function') {
    throw new TestDataError('generate 需要一个有效的主题注册表')
  }

  const mode = request.mode ?? 'fresh'
  if (!BATCH_MODES.includes(mode)) {
    throw new TestDataError(`批次模式非法：${String(mode)}；合法模式：${BATCH_MODES.join('、')}`)
  }
  const seed = request.seed ?? DEFAULT_SEED
  assertSafeInteger(seed, 'seed')
  const scale = request.scale ?? DEFAULT_SCALE
  assertSafeInteger(scale, 'scale')
  if (scale < 1) {
    throw new TestDataError('scale 必须是大于等于 1 的整数')
  }
  const customSpecRaw = request.customSpecRaw ?? null
  if (customSpecRaw !== null && typeof customSpecRaw !== 'string') {
    throw new TestDataError('customSpecRaw 必须是字符串或 null')
  }

  const repoRoot = resolveRepoRoot(request.root)
  const { schemaVersion: dataSchemaVersion, dataVersion } = loadDataContractVersion(repoRoot)
  const outDir = resolveSafeOutDir(request.outDir, repoRoot)
  const plan = registry.resolvePlan({ preset: request.preset, topics: request.topics })

  if (mode === 'append' && plan.topics.some((topic) => topic.standaloneRaw)) {
    throw new TestDataError(
      `standaloneRaw 主题（${plan.topicNames.join('、')}）不支持 --append，请改用独立的新输出目录`,
    )
  }

  const prepared = prepareBatchDirectory({ mode, outDir, dataSchemaVersion, dataVersion })
  const { batchIndex, batchPrefix } = prepared
  const baseTimeMs = BASE_TIME_EPOCH_MS + batchIndex * DAY_MS
  const baseTimeISO = new Date(baseTimeMs).toISOString()
  const state = {}
  if (plan.preset?.defaults) {
    state.presetDefaults = { ...plan.preset.defaults }
  }

  try {
    const counts = {}
    const notes = []
    for (const topic of plan.topics) {
      const context = createBatchContext({
        outDir,
        repoRoot,
        dataSchemaVersion,
        dataVersion,
        seed,
        batchIndex,
        batchPrefix,
        scale,
        mode,
        baseTimeMs,
        baseTimeISO,
        topic,
        customSpecRaw,
        state,
      })
      const topicResult = normalizeTopicResult(topic.generate(context), topic.name)
      counts[topic.name] = topicResult.counts
      for (const note of topicResult.notes) {
        notes.push(`[${topic.name}] ${note}`)
      }
    }

    prepared.manifest.batches.push({
      batchIndex,
      batchPrefix,
      mode,
      seed,
      preset: plan.preset ? plan.preset.name : null,
      topics: [...plan.topicNames],
      counts,
    })
    writeManifest(outDir, prepared.manifest)

    return {
      ok: true,
      mode,
      outDir,
      repoRoot,
      batchIndex,
      batchPrefix,
      seed,
      scale,
      preset: plan.preset ? plan.preset.name : null,
      topics: [...plan.topicNames],
      counts,
      notes,
      reused: mode === 'append',
      dataSchemaVersion,
      dataVersion,
      manifestPath: manifestPath(outDir),
    }
  } catch (error) {
    if (prepared.rollbackOnFailure) {
      try {
        fs.rmSync(outDir, { recursive: true, force: true })
      } catch (rollbackError) {
        throw new TestDataError(
          `生成失败，且回滚删除本次新建的输出目录失败：${outDir}；` +
            `原始错误：${errorMessage(error)}；回滚错误：${errorMessage(rollbackError)}`,
          { cause: rollbackError },
        )
      }
    }
    throw error
  }
}
