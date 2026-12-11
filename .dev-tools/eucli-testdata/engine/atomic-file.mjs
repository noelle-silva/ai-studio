import fs from 'node:fs'
import path from 'node:path'

let tempFileCounter = 0

// 同目录临时文件 + 原子重命名：任何时刻目标文件要么是旧内容，要么是完整新内容。
export function writeFileAtomic(filePath, payload, options = {}) {
  const mode = options.mode ?? 0o644
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${tempFileCounter}`,
  )
  tempFileCounter += 1
  try {
    fs.writeFileSync(tempPath, payload, { mode })
    fs.renameSync(tempPath, filePath)
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true })
    } catch {
      // 临时文件清理失败不能掩盖原始写入错误。
    }
    throw error
  }
}

// 与 Go 侧 json.MarshalIndent 的落盘格式保持一致：两空格缩进并以换行结尾。
export function writeJsonAtomic(filePath, value, options = {}) {
  const payload = `${JSON.stringify(value, null, 2)}\n`
  writeFileAtomic(filePath, payload, options)
}
