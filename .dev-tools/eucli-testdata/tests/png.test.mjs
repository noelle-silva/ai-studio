import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { crc32, createPngBuffer, isPngBuffer, writePngFile } from '../engine/png.mjs'
import { createTempDir } from './test-helpers.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function parseChunks(buffer) {
  assert.ok(buffer.subarray(0, 8).equals(PNG_SIGNATURE), 'PNG 魔数不匹配')
  const chunks = []
  let offset = 8
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    const expectedCrc = buffer.readUInt32BE(offset + 8 + length)
    const actualCrc = crc32(buffer.subarray(offset + 4, offset + 8 + length))
    assert.equal(actualCrc, expectedCrc, `${type} 区块 CRC 不匹配`)
    chunks.push({ type, data })
    offset += 12 + length
  }
  assert.equal(offset, buffer.length, 'PNG 区块长度与文件长度不一致')
  return chunks
}

test('png.mjs 产出合法最小 PNG 且可被 zlib 校验', () => {
  const width = 3
  const height = 2
  const color = [12, 34, 56, 78]
  const buffer = createPngBuffer({ width, height, color })
  const chunks = parseChunks(buffer)

  assert.deepEqual(
    chunks.map((chunk) => chunk.type),
    ['IHDR', 'IDAT', 'IEND'],
  )

  const ihdr = chunks[0].data
  assert.equal(ihdr.length, 13)
  assert.equal(ihdr.readUInt32BE(0), width)
  assert.equal(ihdr.readUInt32BE(4), height)
  assert.equal(ihdr[8], 8)
  assert.equal(ihdr[9], 6)
  assert.equal(ihdr[10], 0)
  assert.equal(ihdr[11], 0)
  assert.equal(ihdr[12], 0)

  const raw = zlib.inflateSync(chunks[1].data)
  const rowBytes = 1 + width * 4
  assert.equal(raw.length, rowBytes * height)
  for (let row = 0; row < height; row += 1) {
    assert.equal(raw[row * rowBytes], 0, '扫描行过滤字节必须为 0')
    for (let column = 0; column < width; column += 1) {
      const offset = row * rowBytes + 1 + column * 4
      assert.deepEqual(
        [raw[offset], raw[offset + 1], raw[offset + 2], raw[offset + 3]],
        color,
      )
    }
  }

  assert.equal(chunks[2].data.length, 0)
})

test('writePngFile 写出的文件与内存缓冲一致', (t) => {
  const workspace = createTempDir(t, 'png')
  const filePath = path.join(workspace, 'images', 'demo.png')
  fs.mkdirSync(path.dirname(filePath))
  const buffer = writePngFile(filePath, { width: 2, height: 2, color: [255, 0, 0] })
  const written = fs.readFileSync(filePath)
  assert.ok(written.equals(buffer))
  assert.equal(isPngBuffer(written), true)
  parseChunks(written)
})

test('非法尺寸与颜色立即报错', () => {
  assert.throws(() => createPngBuffer({ width: 0 }), /宽度/u)
  assert.throws(() => createPngBuffer({ height: 5000 }), /高度/u)
  assert.throws(() => createPngBuffer({ color: [1, 2] }), /颜色/u)
  assert.throws(() => createPngBuffer({ color: [1, 2, 300] }), /通道/u)
  assert.throws(() => writePngFile('', {}), /路径/u)
})
