// 开发配置机制的通用测试：10 个 Tauri App 共用这一份，只有仓库名与装配出口不同。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const libDir = path.join(appDir, 'scripts', 'lib')

// 真实仓库里可能有一份本地开发配置在跑，所以读取行为都在只含读取库与 dev 目录的临时副本里隔离验证。
function withTempApp(localConfig, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-config-'))
  try {
    fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true })
    fs.mkdirSync(path.join(root, 'dev'), { recursive: true })
    for (const name of ['dev-config.mjs', 'build-locations.mjs']) {
      fs.copyFileSync(path.join(libDir, name), path.join(root, 'scripts', 'lib', name))
    }
    if (localConfig !== undefined) {
      fs.writeFileSync(path.join(root, 'dev', 'dev.local.json'), localConfig)
    }
    return fn(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function runIn(root, expression) {
  const lib = new URL(`file:///${path.join(root, 'scripts', 'lib', 'build-locations.mjs').replaceAll('\\', '/')}`).href
  return spawnSync(process.execPath, ['--input-type=module', '-e', `import * as lib from ${JSON.stringify(lib)}; console.log(${expression})`], {
    encoding: 'utf8',
  })
}

function outputIn(root, expression) {
  const child = runIn(root, expression)
  assert.equal(child.status, 0, child.stderr)
  return child.stdout.trim()
}

function locationsIn(root, env = {}) {
  return JSON.parse(outputIn(root, `JSON.stringify(lib.resolveBuildLocations(${JSON.stringify(env)}))`))
}

test('没有本地开发配置时三个位置都是仓库默认值', () => {
  withTempApp(undefined, root => {
    const raw = locationsIn(root)
    assert.deepEqual(raw, {
      rustTargetDir: path.join(root, 'src-tauri', 'target'),
      rustTargetDirIsExplicit: false,
      packageOutDir: path.join(root, '.tmp', 'dist-v5-apps'),
      packageStageDir: null,
    })
  })
})

test('本地开发配置生效：相对路径按仓库根目录展开，绝对路径原样保留', () => {
  const absoluteOut = path.join(os.tmpdir(), 'dev-config-out')
  withTempApp(JSON.stringify({
    outputs: {
      rustTargetDir: 'build-target',
      packageOutDir: absoluteOut,
      packageStageDir: 'build-stage',
    },
  }), root => {
    const raw = locationsIn(root)
    assert.deepEqual(raw, {
      rustTargetDir: path.join(root, 'build-target'),
      rustTargetDirIsExplicit: true,
      packageOutDir: absoluteOut,
      packageStageDir: path.join(root, 'build-stage'),
    })
    const env = JSON.parse(outputIn(root, `JSON.stringify(lib.applyCargoTargetEnv({}, lib.resolveBuildLocations({})))`))
    assert.equal(env.CARGO_TARGET_DIR, path.join(root, 'build-target'))
  })
})

test('相对路径可以写到仓库外面：示例就是这样避开分支互相覆盖的', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: '../build-output/demo/rust-target' } }), root => {
    assert.equal(locationsIn(root).rustTargetDir, path.resolve(root, '..', 'build-output', 'demo', 'rust-target'))
  })
})

test('只写一项时其余位置仍是默认值', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'build-target' } }), root => {
    const raw = locationsIn(root)
    assert.deepEqual(raw, {
      rustTargetDir: path.join(root, 'build-target'),
      rustTargetDirIsExplicit: true,
      packageOutDir: path.join(root, '.tmp', 'dist-v5-apps'),
      packageStageDir: null,
    })
  })
})

test('没有开发配置时环境里已有的 CARGO_TARGET_DIR 仍然照旧生效', () => {
  withTempApp(undefined, root => {
    const raw = locationsIn(root, { CARGO_TARGET_DIR: 'env-target' })
    assert.equal(raw.rustTargetDir, path.join(root, 'env-target'))
    assert.equal(raw.rustTargetDirIsExplicit, true)
  })
})

test('开发配置优先于环境变量', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'config-target' } }), root => {
    const raw = locationsIn(root, { CARGO_TARGET_DIR: 'env-target' })
    assert.equal(raw.rustTargetDir, path.join(root, 'config-target'))
  })
})

test('装配清单里按默认编译目录写的来源路径映射到实际编译目录', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'build-target' } }), root => {
    const mapped = outputIn(root, `lib.resolveBuildInputPath(${JSON.stringify(root)}, 'src-tauri/target/release/app.exe', ${JSON.stringify(path.join(root, 'build-target'))})`)
    assert.equal(mapped, path.join(root, 'build-target', 'release', 'app.exe'))
    const untouched = outputIn(root, `lib.resolveBuildInputPath(${JSON.stringify(root)}, 'assets', ${JSON.stringify(path.join(root, 'build-target'))})`)
    assert.equal(untouched, path.join(root, 'assets'))
  })
})

test('不在编译目录下的来源（vendor 等）保持原位', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'build-target' } }), root => {
    const mapped = outputIn(root, `lib.resolveBuildInputPath(${JSON.stringify(root)}, 'vendor/everything/windows-x64', ${JSON.stringify(path.join(root, 'build-target'))})`)
    assert.equal(mapped, path.join(root, 'vendor', 'everything', 'windows-x64'))
  })
})

test('文件不是合法 JSON 直接报错', () => {
  withTempApp('{ 这不是 JSON', root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不是合法 JSON/)
  })
})

test('出现不认识的配置项直接报错，不静默忽略', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'a', cacheDir: 'b' } }), root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不认识的配置项 outputs\.cacheDir/)
  })
  withTempApp(JSON.stringify({ rustTargetDir: 'a' }), root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不认识的配置项 rustTargetDir/)
  })
})

test('路径项写成空字符串直接报错', () => {
  withTempApp(JSON.stringify({ outputs: { packageOutDir: '  ' } }), root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不能是空字符串/)
  })
})

test('示例配置能通过校验，且给出的是仓库外面同级目录的相对路径', () => {
  const example = JSON.parse(fs.readFileSync(path.join(appDir, 'dev', 'dev.example.json'), 'utf8'))
  // 分支工作树的目录名与仓库标识不同，统一以应用清单的 id 作为稳定仓库标识。
  const repoName = JSON.parse(fs.readFileSync(path.join(appDir, 'fw-app.json'), 'utf8')).id
  for (const key of ['rustTargetDir', 'packageOutDir', 'packageStageDir']) {
    assert.equal(example.outputs[key], `../build-output/${repoName}/${{ rustTargetDir: 'rust-target', packageOutDir: 'dist', packageStageDir: 'stage' }[key]}`)
  }
  withTempApp(JSON.stringify(example), root => {
    const raw = locationsIn(root)
    assert.equal(raw.rustTargetDir, path.resolve(root, '..', 'build-output', repoName, 'rust-target'))
    assert.equal(raw.packageOutDir, path.resolve(root, '..', 'build-output', repoName, 'dist'))
    assert.equal(raw.packageStageDir, path.resolve(root, '..', 'build-output', repoName, 'stage'))
  })
})

test('本地开发配置不进 git，发版装配不引用它', () => {
  const check = spawnSync('git', ['check-ignore', '-q', '--', 'dev/dev.local.json'], { cwd: appDir })
  assert.equal(check.status, 0, 'dev/dev.local.json 必须被 .gitignore 忽略')

  const buildConfig = JSON.parse(fs.readFileSync(path.join(appDir, 'fw-app.build.json'), 'utf8'))
  for (const profile of Object.values(buildConfig.profiles)) {
    for (const file of profile.files) {
      assert.equal(String(file.from).startsWith('dev/'), false, `发版装配不允许引用开发配置: ${file.from}`)
    }
  }
  assert.equal(fs.existsSync(path.join(appDir, 'dev', 'README.md')), true)
  assert.equal(fs.existsSync(path.join(appDir, 'dev', 'dev.example.json')), true)
})

test('构建脚本里不再有裸读编译目录的地方', () => {
  const scriptsDir = path.join(appDir, 'scripts')
  const offenders = []
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'tests') continue
        walk(absolute)
        continue
      }
      if (!entry.name.endsWith('.mjs')) continue
      // 位置裁判自己就是唯一允许读这个变量名的模块。
      if (absolute === path.join(libDir, 'build-locations.mjs')) continue
      if (fs.readFileSync(absolute, 'utf8').includes('process.env.CARGO_TARGET_DIR')) offenders.push(path.relative(appDir, absolute))
    }
  }
  walk(scriptsDir)
  assert.deepEqual(offenders, [], `这些脚本应当改问位置裁判：${offenders.join(', ')}`)
})

test('所有构建入口都经过 tauri 包装入口', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'))
  // `pnpm tauri ...` 走的是 package.json 里的 tauri 脚本，本身已经经过包装入口；
  // 需要拦住的是绕过脚本直接调用 tauri 可执行文件。
  assert.equal(pkg.scripts.tauri, 'node scripts/tauri.mjs')
  for (const [name, command] of Object.entries(pkg.scripts)) {
    assert.equal(/pnpm\s+exec\s+tauri|node_modules[\\/]\.bin[\\/]tauri|(^|[\s&|])tauri\.cmd\b/.test(command), false, `脚本 ${name} 绕过了包装入口：${command}`)
  }
  assert.equal(fs.existsSync(path.join(appDir, 'scripts', 'tauri.mjs')), true)
})

test('Tauri 资源声明不指向编译目录', () => {
  // tauri.conf 的 bundle.resources 在编译期就会校验路径，而它相对 src-tauri/ 解析。
  // 一旦写成 target/...，编译目录改到别处时那个位置就没有东西，编译直接失败。
  // 发版包由装配清单拼装，不靠 Tauri 打安装包，所以这类声明没有存在的必要。
  const configs = fs.readdirSync(path.join(appDir, 'src-tauri'))
    .filter(name => /^tauri\.conf.*\.json$/.test(name))
  assert.notEqual(configs.length, 0, '没有找到 Tauri 配置')
  for (const name of configs) {
    const config = JSON.parse(fs.readFileSync(path.join(appDir, 'src-tauri', name), 'utf8'))
    const resources = config?.bundle?.resources
    if (!resources) continue
    for (const pattern of Object.keys(resources)) {
      const normalized = String(pattern).replaceAll('\\', '/')
      assert.equal(
        normalized === 'target' || normalized.startsWith('target/'),
        false,
        `${name} 的资源声明指向编译目录，编译目录改道后会编译失败：${pattern}`,
      )
    }
  }
})
