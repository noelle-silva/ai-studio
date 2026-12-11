import { isPlainObject } from './validation.mjs'

function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue)
  if (isPlainObject(value)) {
    const cloned = {}
    for (const [key, item] of Object.entries(value)) cloned[key] = cloneJsonValue(item)
    return cloned
  }
  return value
}

// 覆写合并：对象逐键深合并，数组与标量整体替换。
export function mergeOverride(base, override) {
  if (isPlainObject(base) && isPlainObject(override)) {
    const merged = cloneJsonValue(base)
    for (const [key, value] of Object.entries(override)) {
      merged[key] = key in merged ? mergeOverride(merged[key], value) : cloneJsonValue(value)
    }
    return merged
  }
  return cloneJsonValue(override)
}

// 缺省合并：只补齐 base 中不存在（或值为 null）的键，已有值一律保留。
export function mergeMissingDefaults(base, defaults) {
  if (!isPlainObject(base) || !isPlainObject(defaults)) return cloneJsonValue(base)
  const merged = cloneJsonValue(base)
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in merged) || merged[key] === null || merged[key] === undefined) {
      merged[key] = cloneJsonValue(value)
    } else if (isPlainObject(merged[key]) && isPlainObject(value)) {
      merged[key] = mergeMissingDefaults(merged[key], value)
    }
  }
  return merged
}

export function unionStrings(base, additions) {
  const merged = []
  for (const item of [...base, ...additions]) {
    if (!merged.includes(item)) merged.push(item)
  }
  return merged
}
