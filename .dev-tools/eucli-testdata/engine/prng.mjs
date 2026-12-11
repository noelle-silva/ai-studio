import { TestDataError } from './errors.mjs'
import { assertSafeInteger, isNonEmptyString } from './validation.mjs'

const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

// FNV-1a 32 位哈希：把 (seed, batchIndex, topicName) 稳定折叠成 mulberry32 的种子。
function fnv1a32(text) {
  let hash = FNV_OFFSET_BASIS
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  return hash >>> 0
}

function mulberry32(seed) {
  let state = seed >>> 0
  return function nextUnit() {
    state = (state + 0x6d2b79f5) | 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

// 确定性伪随机源：相同 (seed, batchIndex, topicName) 必须产出逐位一致的序列。
// 本模块不引入任何非确定性随机源。
export function createTopicRNG(seed, batchIndex, topicName) {
  assertSafeInteger(seed, 'seed')
  assertSafeInteger(batchIndex, 'batchIndex')
  if (!isNonEmptyString(topicName)) {
    throw new TestDataError('topicName 必须是非空字符串')
  }

  const nextUnit = mulberry32(fnv1a32(JSON.stringify([seed, batchIndex, topicName])))

  return {
    next() {
      return nextUnit()
    },
    int(max) {
      assertSafeInteger(max, 'int(max) 的 max')
      if (max < 1) {
        throw new TestDataError('int(max) 的 max 必须大于等于 1')
      }
      return Math.min(max - 1, Math.floor(nextUnit() * max))
    },
    intRange(min, max) {
      assertSafeInteger(min, 'intRange 的 min')
      assertSafeInteger(max, 'intRange 的 max')
      if (min > max) {
        throw new TestDataError('intRange 要求 min 小于等于 max')
      }
      const span = max - min + 1
      if (!Number.isSafeInteger(span) || span < 1) {
        throw new TestDataError('intRange 的取值跨度超出安全整数范围')
      }
      return min + Math.min(span - 1, Math.floor(nextUnit() * span))
    },
    pick(array) {
      if (!Array.isArray(array) || array.length === 0) {
        throw new TestDataError('pick 需要非空数组')
      }
      return array[Math.min(array.length - 1, Math.floor(nextUnit() * array.length))]
    },
  }
}
