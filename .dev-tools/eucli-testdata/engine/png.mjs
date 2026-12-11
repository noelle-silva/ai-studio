import fs from 'node:fs'
import zlib from 'node:zlib'
import { TestDataError } from './errors.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_DIMENSION = 4096
const COLOR_TYPE_RGBA = 6
const BIT_DEPTH = 8

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const lengthBuffer = Buffer.alloc(4)
  lengthBuffer.writeUInt32BE(data.length, 0)
  const crcBuffer = Buffer.alloc(4)
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([lengthBuffer, typeBuffer, data, crcBuffer])
}

function normalizeColor(color) {
  if (!Array.isArray(color) || (color.length !== 3 && color.length !== 4)) {
    throw new TestDataError('PNG 颜色必须是 3 或 4 通道数组')
  }
  const channels = color.map((channel, index) => {
    if (!Number.isInteger(channel) || channel < 0 || channel > 255) {
      throw new TestDataError(`PNG 颜色第 ${index} 个通道必须是 0-255 的整数`)
    }
    return channel
  })
  if (channels.length === 3) channels.push(255)
  return channels
}

function normalizeDimension(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_DIMENSION) {
    throw new TestDataError(`${label} 必须是 1-${MAX_DIMENSION} 的整数`)
  }
  return value
}

// 现场构造 8 位 RGBA 最小 PNG 二进制：签名 + IHDR + IDAT + IEND。
export function createPngBuffer(options = {}) {
  const width = normalizeDimension(options.width ?? 1, 'PNG 宽度')
  const height = normalizeDimension(options.height ?? 1, 'PNG 高度')
  const color = normalizeColor(options.color ?? [255, 255, 255, 255])

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = BIT_DEPTH
  ihdr[9] = COLOR_TYPE_RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowBytes = 1 + width * 4
  const rawPixels = Buffer.alloc(rowBytes * height)
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * rowBytes
    rawPixels[rowOffset] = 0
    for (let column = 0; column < width; column += 1) {
      const pixelOffset = rowOffset + 1 + column * 4
      rawPixels[pixelOffset] = color[0]
      rawPixels[pixelOffset + 1] = color[1]
      rawPixels[pixelOffset + 2] = color[2]
      rawPixels[pixelOffset + 3] = color[3]
    }
  }

  const idat = zlib.deflateSync(rawPixels, { level: 9 })
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

export function writePngFile(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TestDataError('PNG 文件路径不能为空')
  }
  const buffer = createPngBuffer(options)
  fs.writeFileSync(filePath, buffer)
  return buffer
}

export function isPngBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length > PNG_SIGNATURE.length
    && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}
