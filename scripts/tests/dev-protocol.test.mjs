import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')

// 旧协议目录名在测试内按片段拼接：退役后仓库源码中不允许再出现该目录的字面量引用。
const RETIRED_PROTOCOL_DIR = ['.fast-window', 'dev', 'protocol'].join('-')

const runManifestFile = 'eucli-run.json'
const appManifestFile = 'fw-app.json'
const localScriptRefs = ['scripts/package-app.mjs', 'scripts/bump-app-version.mjs']
const retiredReleaseResidue = [
  'scripts/release-app.mjs',
  'scripts/lib/v5-app-publishing.mjs',
  'scripts/lib/v5-download-store.mjs',
  'scripts/lib/github-release-assets.mjs',
  path.join(RETIRED_PROTOCOL_DIR, '.env'),
]
const forbiddenActionPrefixes = ['release', 'build', 'stage', 'sync-exe']
const forbiddenActionNames = ['dev', 'helloworld', 'version-patch', 'version-minor', 'version-major']

function readJson(relPath) {
  return JSON.parse(readFileSync(path.join(appDir, relPath), 'utf8'))
}

function actionCommand(definition) {
  return typeof definition === 'string' ? definition : String(definition?.command ?? '')
}

test('旧协议目录已退场，根目录发布清单齐备且均为合法 JSON', () => {
  assert.equal(existsSync(path.join(appDir, RETIRED_PROTOCOL_DIR)), false, '旧协议目录必须已删除')
  for (const rel of [appManifestFile, runManifestFile]) {
    assert.equal(existsSync(path.join(appDir, rel)), true, `缺少根目录清单: ${rel}`)
    const parsed = readJson(rel)
    assert.equal(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), true, `${rel} 必须是 JSON 对象`)
  }
})

test('eucli-run 声明发布契约动作且引用的本地脚本真实存在', () => {
  const actions = readJson(runManifestFile).actions
  for (const name of ['package', 'test', 'version-check', 'version-dry']) {
    assert.ok(Object.hasOwn(actions, name), `缺少动作: ${name}`)
  }

  const packageAction = actions.package
  assert.equal(typeof packageAction?.command, 'string', 'package 动作缺少命令')
  assert.deepEqual(Object.keys(packageAction.artifact ?? {}).sort(), ['name', 'path', 'sha256'])

  for (const scriptRel of localScriptRefs) {
    assert.equal(existsSync(path.join(appDir, scriptRel)), true, `动作引用的本地脚本不存在: ${scriptRel}`)
  }
  for (const definition of Object.values(actions)) {
    const match = /^node\s+(\.\/)?(\S+\.mjs)\b/.exec(actionCommand(definition).trim())
    if (!match) continue
    assert.equal(existsSync(path.join(appDir, match[2])), true, `动作引用的脚本不存在: ${match[2]}`)
  }
})

test('eucli-run 不携带发布、裸构建/启动与改源码升版动作，且无旧发布残留', () => {
  const actions = readJson(runManifestFile).actions
  for (const name of Object.keys(actions)) {
    assert.equal(
      forbiddenActionPrefixes.some(prefix => name.startsWith(prefix)),
      false,
      `动作清单不允许携带该动作: ${name}`,
    )
    assert.equal(forbiddenActionNames.includes(name), false, `动作清单不允许携带该动作: ${name}`)
  }
  for (const rel of retiredReleaseResidue) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `仓库内不允许残留旧发布内容: ${rel}`)
  }
})

test('版本一致性校验通过且输出当前版本号', () => {
  const child = spawnSync(process.execPath, ['scripts/bump-app-version.mjs', '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  const result = JSON.parse(child.stdout)
  assert.match(result.currentVersion, /^\d+\.\d+\.\d+$/)
})
