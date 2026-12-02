// 开发配置（dev/dev.local.json）的读取与校验。
// 只给构建脚本读：不进程序产物、不进发版包、不进 git。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const DEV_CONFIG_DIR = 'dev'
export const DEV_CONFIG_FILE = 'dev.local.json'
export const devConfigPath = path.join(rootDir, DEV_CONFIG_DIR, DEV_CONFIG_FILE)

// 顶层只认 outputs 分组；以后加别的开发选项再开新分组，不会和这一组撞名。
const OUTPUTS_KEY = 'outputs'
const OUTPUT_KEYS = ['rustTargetDir', 'packageOutDir', 'packageStageDir']
const COMMENT_KEY = '$comment'

function fail(message) {
  throw new Error(`开发配置 ${devConfigPath}：${message}`)
}

function assertObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${field}必须是 JSON 对象`)
  return value
}

function assertKnownKeys(value, field, allowed) {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) fail(`出现不认识的配置项 ${field}${key}，受支持的项：${allowed.join('、')}`)
  }
}

// 路径定成绝对路径：相对路径按仓库根目录展开，绝对路径原样保留。
function resolveConfiguredDir(value, field) {
  if (typeof value !== 'string') fail(`${field} 必须是字符串路径`)
  const raw = value.trim()
  if (!raw) fail(`${field} 不能是空字符串；想用默认位置就把这一项删掉`)
  return path.resolve(rootDir, raw)
}

function normalizeOutputs(raw) {
  const outputs = assertObject(raw, `${OUTPUTS_KEY}.`)
  assertKnownKeys(outputs, `${OUTPUTS_KEY}.`, OUTPUT_KEYS)
  const resolved = { rustTargetDir: null, packageOutDir: null, packageStageDir: null }
  for (const key of OUTPUT_KEYS) {
    if (Object.hasOwn(outputs, key)) resolved[key] = resolveConfiguredDir(outputs[key], `${OUTPUTS_KEY}.${key}`)
  }
  return resolved
}

export function defaultDevConfig() {
  return { outputs: { rustTargetDir: null, packageOutDir: null, packageStageDir: null } }
}

export function normalizeDevConfig(raw) {
  const config = assertObject(raw, '内容')
  assertKnownKeys(config, '', [COMMENT_KEY, OUTPUTS_KEY])
  if (Object.hasOwn(config, COMMENT_KEY) && typeof config[COMMENT_KEY] !== 'string') {
    fail(`${COMMENT_KEY} 必须是字符串`)
  }
  return { outputs: Object.hasOwn(config, OUTPUTS_KEY) ? normalizeOutputs(config[OUTPUTS_KEY]) : defaultDevConfig().outputs }
}

export function readDevConfig() {
  if (!fs.existsSync(devConfigPath)) return defaultDevConfig()
  const text = fs.readFileSync(devConfigPath, 'utf8')
  let raw = null
  try {
    raw = JSON.parse(text)
  } catch (error) {
    fail(`不是合法 JSON：${error.message}`)
  }
  return normalizeDevConfig(raw)
}
