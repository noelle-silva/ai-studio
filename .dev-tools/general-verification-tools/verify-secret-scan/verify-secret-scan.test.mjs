import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  REPO_ROOT,
  assertRepoRoot,
  buildScanArgs,
  parseArgs,
  resolveGitleaksBin,
} from './run.mjs'

function createTempDir(t, prefix = 'ai-studio-verify-secret-scan-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('parseArgs 解析默认值与显式参数，帮助开关独立于扫描参数', () => {
  assert.deepEqual(parseArgs([]), { help: false, root: '', gitleaksBin: '', mode: 'all' })
  assert.deepEqual(
    parseArgs(['--root', 'fixture-repo', '--gitleaks-bin', 'custom-gitleaks', '--mode', 'git']),
    { help: false, root: 'fixture-repo', gitleaksBin: 'custom-gitleaks', mode: 'git' },
  )

  assert.equal(parseArgs(['--help']).help, true)
  assert.equal(parseArgs(['-h']).help, true)

  assert.throws(() => parseArgs(['--root']), /参数 --root 缺少取值/u)
  assert.throws(() => parseArgs(['--mode', '--root']), /参数 --mode 缺少取值/u)
  assert.throws(() => parseArgs(['--unknown']), /未知参数：--unknown/u)
})

test('parseArgs 对未知 --mode 显式报错并列出可选范围', () => {
  assert.throws(
    () => parseArgs(['--mode', 'working-tree']),
    /未知扫描模式：working-tree（可选：all、dir、staged、git）/u,
  )
})

test('resolveGitleaksBin 按 CLI 参数 > GITLEAKS_BIN > PATH 三级优先级定位', () => {
  const cli = resolveGitleaksBin({
    cliValue: 'cli-gitleaks',
    env: { GITLEAKS_BIN: 'env-gitleaks', PATH: '/tools' },
    platform: 'linux',
    fileExists: () => true,
  })
  assert.deepEqual(cli, { bin: 'cli-gitleaks', source: 'cli' })

  const env = resolveGitleaksBin({
    env: { GITLEAKS_BIN: 'env-gitleaks', PATH: '/tools' },
    platform: 'linux',
    fileExists: () => true,
  })
  assert.deepEqual(env, { bin: 'env-gitleaks', source: 'env' })

  const pathBin = path.posix.join('/tools', 'gitleaks')
  const fromPath = resolveGitleaksBin({
    env: { PATH: ['/empty', '/tools'].join(':') },
    platform: 'linux',
    fileExists: (candidate) => candidate === pathBin,
  })
  assert.deepEqual(fromPath, { bin: pathBin, source: 'path' })
})

test('resolveGitleaksBin 在三级来源均缺失时给出可操作的定位提示', () => {
  assert.throws(
    () => resolveGitleaksBin({ env: { PATH: '' }, platform: 'linux', fileExists: () => false }),
    /无法定位 gitleaks[\s\S]*--gitleaks-bin[\s\S]*GITLEAKS_BIN[\s\S]*PATH/u,
  )
})

test('buildScanArgs 为三大扫描模式构造强制脱敏命令参数', () => {
  const context = {
    configPath: path.join('fixture-repo', '.gitleaks.toml'),
    root: 'fixture-repo',
  }

  assert.deepEqual(
    buildScanArgs('dir', context),
    ['dir', '--config', context.configPath, '--no-banner', '--redact', context.root],
  )
  assert.deepEqual(
    buildScanArgs('staged', context),
    ['git', '--config', context.configPath, '--no-banner', '--redact', '--staged', context.root],
  )
  assert.deepEqual(
    buildScanArgs('git', context),
    ['git', '--config', context.configPath, '--no-banner', '--redact', '--log-opts=--all', context.root],
  )
  assert.throws(() => buildScanArgs('all', context), /未知扫描模式：all/u)
})

test('assertRepoRoot 显式拒绝缺少 .gitleaks.toml 或 fw-app.json 的目录', (t) => {
  assert.doesNotThrow(() => assertRepoRoot(REPO_ROOT))

  const missingAll = createTempDir(t)
  assert.throws(
    () => assertRepoRoot(missingAll),
    /仓库根缺少必需文件（fw-app\.json、\.gitleaks\.toml）/u,
  )

  const missingConfig = createTempDir(t)
  fs.writeFileSync(path.join(missingConfig, 'fw-app.json'), '{}\n')
  assert.throws(() => assertRepoRoot(missingConfig), /仓库根缺少必需文件（\.gitleaks\.toml）/u)

  const complete = createTempDir(t)
  fs.writeFileSync(path.join(complete, 'fw-app.json'), '{}\n')
  fs.writeFileSync(path.join(complete, '.gitleaks.toml'), '[extend]\nuseDefault = true\n')
  assert.doesNotThrow(() => assertRepoRoot(complete))

  assert.throws(() => assertRepoRoot(path.join(complete, 'missing')), /仓库根不存在或不是目录/u)
})

test('负向反证：真实 gitleaks 拦下合成陷阱凭据且 --redact 不泄露明文', () => {
  // 高置信度合成凭据只在运行期分段拼接，绝不作为连续字面量写入源码。
  const trapCredential = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('')
  const trapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-studio-verify-secret-scan-trap-'))

  try {
    fs.writeFileSync(path.join(trapDir, 'trap.txt'), `github_token = "${trapCredential}"\n`)

    const { bin } = resolveGitleaksBin()
    const result = spawnSync(bin, buildScanArgs('dir', {
      configPath: path.join(REPO_ROOT, '.gitleaks.toml'),
      root: trapDir,
    }), {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
    })

    assert.equal(result.error, undefined, `gitleaks 无法执行：${result.error?.message || '未知原因'}`)
    assert.notEqual(result.status, 0, '真实 gitleaks 未拦下合成陷阱凭据')

    const output = `${result.stdout || ''}\n${result.stderr || ''}`
    assert.ok(!output.includes(trapCredential), 'gitleaks 输出泄露了陷阱凭据明文（--redact 未生效）')
  } finally {
    fs.rmSync(trapDir, { recursive: true, force: true })
  }
})
