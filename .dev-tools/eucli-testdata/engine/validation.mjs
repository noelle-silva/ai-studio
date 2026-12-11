import { TestDataError } from './errors.mjs'

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new TestDataError(`${label} 必须是对象`)
  }
}

export function assertNonEmptyString(value, label) {
  if (!isNonEmptyString(value)) {
    throw new TestDataError(`${label} 必须是非空字符串`)
  }
}

export function assertPositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TestDataError(`${label} 必须是正整数`)
  }
}

export function assertSafeInteger(value, label) {
  if (!Number.isSafeInteger(value)) {
    throw new TestDataError(`${label} 必须是安全整数`)
  }
}
