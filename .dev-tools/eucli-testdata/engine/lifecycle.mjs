import fs from 'node:fs'
import path from 'node:path'
import { TestDataError } from './errors.mjs'
import {
  BATCH_MODES,
  createManifest,
  formatBatchPrefix,
  manifestPath,
  readManifest,
} from './manifest.mjs'
import { resolveRepoRoot, resolveSafeOutDir } from './paths.mjs'
import { assertPositiveInteger } from './validation.mjs'

function assertOutDir(outDir) {
  if (typeof outDir !== 'string' || outDir.trim() === '') {
    throw new TestDataError('输出目录不能为空')
  }
}

function assertMode(mode) {
  if (!BATCH_MODES.includes(mode)) {
    throw new TestDataError(`批次模式非法：${String(mode)}；合法模式：${BATCH_MODES.join('、')}`)
  }
}

function removeDirectoryEntries(outDir) {
  for (const entry of fs.readdirSync(outDir)) {
    fs.rmSync(path.join(outDir, entry), { recursive: true, force: true })
  }
}

// 为本次批次准备好输出目录，并给出批次序号。
// rollbackOnFailure 表示本次运行拥有目录全部内容：fresh 只接受不存在或空目录，
// reset 只接受空目录或本工具生成目录，因此失败时可以安全回滚整个目录。
export function prepareBatchDirectory(options) {
  const { mode, outDir, dataSchemaVersion, dataVersion } = options
  assertMode(mode)
  assertOutDir(outDir)
  assertPositiveInteger(dataSchemaVersion, 'dataSchemaVersion')
  assertPositiveInteger(dataVersion, 'dataVersion')

  const exists = fs.existsSync(outDir)
  if (exists && !fs.statSync(outDir).isDirectory()) {
    throw new TestDataError(`输出路径已存在且不是目录：${outDir}`)
  }
  const entries = exists ? fs.readdirSync(outDir) : []

  if (mode === 'append') {
    if (!exists) {
      throw new TestDataError(`--append 需要已存在的生成器目录：${outDir}`)
    }
    const manifest = readManifest(outDir)
    if (!manifest) {
      throw new TestDataError(`--append 要求目录中存在合法清单：${manifestPath(outDir)}`)
    }
    if (manifest.dataVersion !== dataVersion) {
      throw new TestDataError(
        `清单 dataVersion=${manifest.dataVersion} 与当前仓库 dataVersion=${dataVersion} 不一致，拒绝 --append`,
      )
    }
    if (manifest.dataSchemaVersion !== dataSchemaVersion) {
      throw new TestDataError(
        `清单 dataSchemaVersion=${manifest.dataSchemaVersion} 与当前仓库 ` +
          `dataSchemaVersion=${dataSchemaVersion} 不一致，拒绝 --append`,
      )
    }
    const batchIndex = manifest.batches.length + 1
    return {
      mode,
      manifest,
      batchIndex,
      batchPrefix: formatBatchPrefix(batchIndex),
      rollbackOnFailure: false,
    }
  }

  if (mode === 'fresh') {
    if (!exists) {
      fs.mkdirSync(outDir, { recursive: true })
    } else if (entries.length > 0) {
      throw new TestDataError(`输出目录非空：${outDir}；请使用 --reset 或 --append，或指定新的输出目录`)
    }
    return {
      mode,
      manifest: createManifest({ dataSchemaVersion, dataVersion }),
      batchIndex: 1,
      batchPrefix: formatBatchPrefix(1),
      rollbackOnFailure: true,
    }
  }

  // reset：只有空目录或带本工具合法清单的生成器目录才允许清空重建。
  if (!exists) {
    fs.mkdirSync(outDir, { recursive: true })
  } else if (entries.length > 0) {
    const manifest = readManifest(outDir)
    if (!manifest) {
      throw new TestDataError(`目录含普通文件但没有本工具合法清单，拒绝 --reset：${outDir}`)
    }
    removeDirectoryEntries(outDir)
  }

  return {
    mode,
    manifest: createManifest({ dataSchemaVersion, dataVersion }),
    batchIndex: 1,
    batchPrefix: formatBatchPrefix(1),
    rollbackOnFailure: true,
  }
}

// 清理动作先经过同一套安全守卫，只有带本工具合法清单的目录才允许递归删除。
export function clean(request = {}) {
  const repoRoot = resolveRepoRoot(request.root)
  const outDir = resolveSafeOutDir(request.outDir, repoRoot)

  if (!fs.existsSync(outDir)) {
    throw new TestDataError(`目标目录不存在：${outDir}`)
  }
  if (!fs.statSync(outDir).isDirectory()) {
    throw new TestDataError(`目标路径不是目录：${outDir}`)
  }
  const manifest = readManifest(outDir)
  if (!manifest) {
    throw new TestDataError(`目标目录缺少本工具清单，拒绝删除：${outDir}`)
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  return {
    ok: true,
    outDir,
    tool: manifest.tool,
    batches: manifest.batches.length,
  }
}
