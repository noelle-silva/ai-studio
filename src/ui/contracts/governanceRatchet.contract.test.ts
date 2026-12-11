import { describe, expect, it } from 'vitest'
import {
  collectCalls,
  formatLocations,
  loadContractSourceFiles,
  type ContractSourceFile,
  type ContractSourceLocation,
} from '../../testing/sourceContractScan'

// 界面渲染层治理棘轮（只允许下降）。
//
// 背景：ESLint 的 no-restricted-syntax 会按文件清单放行历史存量，若只靠配置，
// 历史白名单文件内部仍可能继续偷增 useEffect / 原生定时器调用。本契约用 AST
// 扫描全仓非测试源码，把当前精确调用总数钉死，任何增量都会失败。
//
// 基线生成方式（2026-12-11）：
//   1. loadContractSourceFiles() 读取 src/ 下全部非测试源码；
//   2. collectCalls 基于 TypeScript AST 收集 CallExpression，注释与字符串不会误命中；
//   3. useEffect 计数 = 方法名为 useEffect 的调用（含 React.useEffect 命名空间写法）；
//   4. 定时器计数 = 方法名为 setTimeout / setInterval / requestAnimationFrame /
//      requestIdleCallback 的调用。
//
// 更新流程（禁止放宽）：清理一处历史调用后，只能把基线调小；不允许为了让新代码
// 通过而调大基线。新代码请用渲染期派生计算、key 重置、事件回调、useSyncExternalStore
// 或受控底层调度封装替代。
const USE_EFFECT_BASELINE = 44
const IMPERATIVE_TIMER_BASELINE = 47

const IMPERATIVE_TIMER_NAMES = new Set([
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'requestIdleCallback',
])

// 受控 Tauri 适配层：唯一允许导入 @tauri-apps/* 的两个既有文件。
const CONTROLLED_TAURI_FILES = new Set([
  'src/studio/aiChatAppHost.ts',
  'src/studio/App.tsx',
])

// 静态导入 / 再导出 / 动态导入三条路径都覆盖；扫描器已排除测试文件与 src/testing。
const TAURI_IMPORT_PATTERN =
  /(?:^|\n)\s*(?:import|export)\b[^\n]*?['"]@tauri-apps\/|\bimport\s*\(\s*['"]@tauri-apps\//g

function collectTauriImportHits(files: readonly ContractSourceFile[]): ContractSourceLocation[] {
  const hits: ContractSourceLocation[] = []
  for (const file of files) {
    const lines = file.text.split(/\r?\n/)
    for (const match of file.text.matchAll(TAURI_IMPORT_PATTERN)) {
      const matchIndex = match.index ?? 0
      // 静态导入的匹配从行首的换行符开始，定位时推进到下一行行首。
      const index = file.text[matchIndex] === '\n' ? matchIndex + 1 : matchIndex
      const position = file.text.slice(0, index)
      const line = position.split(/\r?\n/).length
      const lineStart = position.lastIndexOf('\n') + 1
      hits.push({
        relPath: file.relPath,
        line,
        column: index - lineStart + 1,
        snippet: (lines[line - 1] || '').trim(),
      })
    }
  }
  return hits.sort((a, b) => a.relPath.localeCompare(b.relPath) || a.line - b.line || a.column - b.column)
}

describe('契约·界面渲染层治理棘轮', () => {
  const files = loadContractSourceFiles()

  it('扫描器本身能读到生产源码（防止路径失效后静默通过）', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  it('useEffect 调用总数不得高于基线', () => {
    const hits = collectCalls(files, (call) => call.name === 'useEffect')
    const detail = hits.length ? `\n当前 useEffect 调用（共 ${hits.length} 次）：\n${formatLocations(hits)}` : ''
    expect(
      hits.length,
      `useEffect 调用总数超过基线 ${USE_EFFECT_BASELINE}（当前 ${hits.length}）。\n` +
        '不得调大基线；请改用渲染期派生计算、key 重置、事件回调或 ' +
        'useSyncExternalStore / 受控底层封装。' +
        detail,
    ).toBeLessThanOrEqual(USE_EFFECT_BASELINE)
  })

  it('原生命令式定时器调用总数不得高于基线', () => {
    const hits = collectCalls(files, (call) => IMPERATIVE_TIMER_NAMES.has(call.name))
    const detail = hits.length ? `\n当前定时器调用（共 ${hits.length} 次）：\n${formatLocations(hits)}` : ''
    expect(
      hits.length,
      `原生命令式定时器调用总数超过基线 ${IMPERATIVE_TIMER_BASELINE}（当前 ${hits.length}）。\n` +
        '不得调大基线；请改用事件驱动、状态流转或受控底层调度封装。' +
        detail,
    ).toBeLessThanOrEqual(IMPERATIVE_TIMER_BASELINE)
  })

  it('受控适配层之外不得导入 @tauri-apps/*', () => {
    const hits = collectTauriImportHits(files).filter((hit) => !CONTROLLED_TAURI_FILES.has(hit.relPath))
    const detail = hits.length ? `\n当前越权导入（共 ${hits.length} 处）：\n${formatLocations(hits)}` : ''
    expect(
      hits.length,
      '受控适配层之外出现 @tauri-apps/* 导入。只有 src/studio/aiChatAppHost.ts、' +
        'src/studio/App.tsx 允许导入；请通过 host/capabilities ' +
        '抽象接口调用系统能力。' +
        detail,
    ).toBe(0)
  })
})
