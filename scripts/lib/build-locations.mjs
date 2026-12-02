// 构建产物位置的唯一裁定点：Rust 编译目录、发版包输出目录、发版暂存目录。
// 取值顺序：开发配置（dev/dev.local.json）> CARGO_TARGET_DIR 环境变量 > 仓库默认值。
// 所有构建脚本只从这里取位置，不再各自裸读环境变量。
import path from 'node:path'
import process from 'node:process'
import { readDevConfig, rootDir } from './dev-config.mjs'

export { rootDir }

export const CARGO_TARGET_DIR_ENV = 'CARGO_TARGET_DIR'
// fw-app.build.json 的 files.from 都按这个默认 Rust 编译目录书写，改道后按同一前缀映射。
export const DEFAULT_RUST_TARGET_REL = 'src-tauri/target'
export const DEFAULT_RUST_TARGET_DIR = path.join(rootDir, 'src-tauri', 'target')
export const DEFAULT_PACKAGE_OUT_DIR = path.join(rootDir, '.tmp', 'dist-v5-apps')

// 发版暂存目录只覆盖 release（发版）profile；dev profile 仍用 fw-app.build.json 里写的出口。
export const STAGE_OVERRIDE_PROFILE = 'release'

function envCargoTargetDir(env) {
  const raw = String(env?.[CARGO_TARGET_DIR_ENV] || '').trim()
  return raw ? path.resolve(rootDir, raw) : ''
}

export function resolveBuildLocations(env = process.env) {
  const dev = readDevConfig().outputs
  const explicitRustTargetDir = dev.rustTargetDir || envCargoTargetDir(env)
  return {
    rustTargetDir: explicitRustTargetDir || DEFAULT_RUST_TARGET_DIR,
    // 编译目录是否被人为指定过：cargo 会跟着改道，用默认值则 cargo 仍按各 crate 自己的 target。
    rustTargetDirIsExplicit: Boolean(explicitRustTargetDir),
    packageOutDir: dev.packageOutDir || DEFAULT_PACKAGE_OUT_DIR,
    packageStageDir: dev.packageStageDir,
  }
}

// 让 cargo / tauri 及其所有子进程落在同一个 Rust 编译目录。
export function applyCargoTargetEnv(env = process.env, locations = resolveBuildLocations(env)) {
  env[CARGO_TARGET_DIR_ENV] = locations.rustTargetDir
  return env
}

// 把 fw-app.build.json 里按默认 Rust 编译目录写的来源路径，映射到当前实际目录。
export function resolveBuildInputPath(appDir, fromRel, rustTargetDir) {
  const rel = String(fromRel || '').replaceAll('\\', '/')
  const prefix = `${DEFAULT_RUST_TARGET_REL}/`
  if (rel.startsWith(prefix)) return path.join(rustTargetDir, rel.slice(prefix.length))
  return path.join(appDir, rel)
}
