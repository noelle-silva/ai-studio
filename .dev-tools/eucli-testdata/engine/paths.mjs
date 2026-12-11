import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TestDataError } from './errors.mjs'
import { isNonEmptyString } from './validation.mjs'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const CONTRACT_RELATIVE_PATH = path.join('backend-go', 'migration_runner.go')
const REPO_MARKERS = ['fw-app.json', CONTRACT_RELATIVE_PATH]

function realpathOf(targetPath) {
  return fs.realpathSync.native(targetPath)
}

// 解析真实路径：对已存在的部分逐级消解符号链接，不存在的新尾段原样保留。
function canonicalizePath(targetPath) {
  let current = path.resolve(targetPath)
  const missingSegments = []
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    missingSegments.unshift(path.basename(current))
    current = parent
  }
  const realBase = realpathOf(current)
  return missingSegments.length === 0 ? realBase : path.join(realBase, ...missingSegments)
}

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(left, right) {
  return normalizeForCompare(left) === normalizeForCompare(right)
}

function isWithin(parentPath, childPath) {
  const parent = normalizeForCompare(parentPath)
  const child = normalizeForCompare(childPath)
  if (parent === child) return true
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`
  return child.startsWith(prefix)
}

function hasRepoMarkers(directory) {
  return REPO_MARKERS.every((marker) => {
    const markerPath = path.join(directory, marker)
    return fs.existsSync(markerPath) && fs.statSync(markerPath).isFile()
  })
}

// 从起点向上定位同时包含 fw-app.json 与 backend-go/migration_runner.go 的仓库根。
export function findRepoRoot(start) {
  if (!isNonEmptyString(start)) {
    throw new TestDataError('仓库根起点必须是非空路径')
  }
  const startPath = path.resolve(start.trim())
  if (!fs.existsSync(startPath)) {
    throw new TestDataError(`仓库根起点不存在：${startPath}`)
  }
  if (!fs.statSync(startPath).isDirectory()) {
    throw new TestDataError(`仓库根起点不是目录：${startPath}`)
  }

  let current = realpathOf(startPath)
  for (;;) {
    if (hasRepoMarkers(current)) return current
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new TestDataError(
    `无法从 ${startPath} 向上定位仓库根：需要同时包含 fw-app.json 与 backend-go/migration_runner.go`,
  )
}

// 未显式给出 --root 时，以本模块所在目录向上定位仓库根。
export function resolveRepoRoot(rawRoot) {
  if (rawRoot === undefined || rawRoot === null) {
    return findRepoRoot(MODULE_DIR)
  }
  if (!isNonEmptyString(rawRoot)) {
    throw new TestDataError('--root 必须是非空路径')
  }
  return findRepoRoot(rawRoot.trim())
}

function parseGoIntegerConstant(source, name, filePath) {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(\\d+)\\b`, 'gu')
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) {
    throw new TestDataError(
      `数据契约文件 ${filePath} 中 ${name} 常量应恰好出现一次，实际出现 ${matches.length} 次`,
    )
  }
  const value = Number.parseInt(matches[0][1], 10)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TestDataError(`数据契约文件 ${filePath} 中 ${name} 常量不是正整数`)
  }
  return value
}

// 动态读取数据契约版本，版本数字随源码分支演进，绝不在这里硬编码。
export function loadDataContractVersion(repoRoot) {
  if (!isNonEmptyString(repoRoot)) {
    throw new TestDataError('仓库根必须是非空路径')
  }
  const contractPath = path.join(repoRoot.trim(), CONTRACT_RELATIVE_PATH)
  if (!fs.existsSync(contractPath)) {
    throw new TestDataError(`缺少数据契约文件：${contractPath}`)
  }
  const source = fs.readFileSync(contractPath, 'utf8')
  return {
    schemaVersion: parseGoIntegerConstant(source, 'aiStudioSchemaVersion', contractPath),
    dataVersion: parseGoIntegerConstant(source, 'aiStudioDataVersion', contractPath),
  }
}

// 输出目录安全守卫：先解析真实路径，再做全部保护判定。
// 校验未通过时调用方不得执行任何写盘或删盘操作。
export function resolveSafeOutDir(rawOutDir, repoRoot) {
  if (!isNonEmptyString(rawOutDir)) {
    throw new TestDataError('输出目录不能为空')
  }
  if (!isNonEmptyString(repoRoot)) {
    throw new TestDataError('仓库根必须是非空路径')
  }

  const outDir = canonicalizePath(rawOutDir.trim())
  const repoRootPath = canonicalizePath(repoRoot.trim())
  const filesystemRoot = path.parse(outDir).root

  if (samePath(outDir, filesystemRoot)) {
    throw new TestDataError(`输出目录不能是文件系统根目录：${outDir}`)
  }
  if (samePath(outDir, canonicalizePath(process.cwd()))) {
    throw new TestDataError(`输出目录不能是当前工作目录：${outDir}`)
  }
  if (samePath(outDir, canonicalizePath(os.homedir()))) {
    throw new TestDataError(`输出目录不能是当前用户主目录：${outDir}`)
  }
  if (samePath(outDir, repoRootPath)) {
    throw new TestDataError(`输出目录不能是仓库根目录：${outDir}`)
  }
  if (isWithin(repoRootPath, outDir)) {
    throw new TestDataError(`输出目录不能位于仓库根目录内：${outDir}`)
  }
  if (isWithin(outDir, repoRootPath)) {
    throw new TestDataError(`输出目录不能是仓库根目录的上级目录：${outDir}`)
  }
  if (fs.existsSync(outDir) && !fs.statSync(outDir).isDirectory()) {
    throw new TestDataError(`输出目录已存在且不是目录：${outDir}`)
  }
  return outDir
}
