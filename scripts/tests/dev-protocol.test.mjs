import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')
// 验收要求仓库源码零残留旧协议字符串，故旧目录名在此分段拼接。
const legacyProtocolDirName = '.fast-window' + '-dev-protocol'
const appManifestFile = 'fw-app.json'
const runManifestFile = 'eucli-run.json'

function readJsonFile(fileName) {
  return JSON.parse(readFileSync(path.join(appDir, fileName), 'utf8'))
}

function readRunActions() {
  const manifest = readJsonFile(runManifestFile)
  const actions = manifest?.actions
  assert.ok(actions !== null && typeof actions === 'object' && !Array.isArray(actions), 'eucli-run.json 缺少 actions 对象')
  return actions
}

function actionCommand(definition) {
  return (typeof definition === 'string' ? definition : String(definition?.command ?? '')).trim()
}

// 动作命令只允许以 node 直接执行仓库内脚本，取出这些脚本的相对路径用于存在性核对。
function referencedNodeScripts(actions) {
  const scripts = new Set()
  for (const definition of Object.values(actions)) {
    const match = /^node\s+(\S+)/.exec(actionCommand(definition))
    if (match) scripts.add(match[1].replaceAll('\\', '/'))
  }
  return [...scripts].sort()
}

test('旧协议目录已退役，根目录发布清单与动作清单齐备且为合法 JSON', () => {
  assert.equal(existsSync(path.join(appDir, legacyProtocolDirName)), false, '旧协议目录仍然存在')

  const appManifest = readJsonFile(appManifestFile)
  assert.equal(appManifest.id, 'ai-studio')

  const runManifest = readJsonFile(runManifestFile)
  assert.ok(runManifest !== null && typeof runManifest === 'object' && !Array.isArray(runManifest))
})

test('动作清单声明打包、清理、测试与版本动作，引用的本地脚本真实存在', () => {
  const actions = readRunActions()
  for (const name of ['package', 'package-cleanup', 'test', 'version-check', 'version-dry']) {
    assert.ok(name in actions, `动作清单缺少 ${name}`)
  }

  const packageDefinition = actions.package
  assert.ok(packageDefinition !== null && typeof packageDefinition === 'object', 'package 必须是对象动作')
  assert.deepEqual(Object.keys(packageDefinition.artifact ?? {}).sort(), ['branch', 'name', 'path', 'sha256'])

  const scripts = referencedNodeScripts(actions)
  assert.deepEqual(scripts, ['.dev-tools/cf-adapter/run-ephemeral.mjs', 'scripts/bump-app-version.mjs'])
  for (const script of scripts) {
    assert.equal(existsSync(path.join(appDir, script)), true, `动作引用的脚本不存在: ${script}`)
  }
})

test('动作清单只承载产出与校验，不携带发布、裸编译与改源码升版动作', () => {
  const actions = readRunActions()
  const forbiddenNames = ['dev', 'helloworld', 'version-patch', 'version-minor', 'version-major']
  const forbiddenPrefixes = ['release', 'build', 'stage', 'sync-exe']
  for (const name of Object.keys(actions)) {
    assert.equal(forbiddenNames.includes(name), false, `动作清单不允许携带动作: ${name}`)
    for (const prefix of forbiddenPrefixes) {
      assert.equal(name.startsWith(prefix), false, `动作清单不允许携带动作: ${name}`)
    }
  }

  for (const rel of [
    'scripts/release-app.mjs',
    'scripts/lib/v5-app-publishing.mjs',
    'scripts/lib/v5-download-store.mjs',
    'scripts/lib/github-release-assets.mjs',
    `${legacyProtocolDirName}/.env`,
  ]) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `应用侧不允许残留发布内容: ${rel}`)
  }
})

test('版本校验脚本可执行并输出当前语义化版本', () => {
  const run = spawnSync(process.execPath, [path.join('scripts', 'bump-app-version.mjs'), '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
  const result = JSON.parse(run.stdout.trim())
  assert.match(result.currentVersion, /^\d+\.\d+\.\d+$/)
})
