import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const EPHEMERAL_PKG_PREFIX = '000-ephemeral/pkg-'
const WAIT_TIMEOUT_SECONDS = '300'
const WAIT_MAX_ROUNDS = 6

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function spawnCf(args, cwd, stdio) {
  if (process.platform === 'win32') {
    return spawn(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
      { cwd, stdio, shell: false, windowsHide: true },
    )
  }
  return spawn('eucli-cf', args, { cwd, stdio, shell: false })
}

function tryParseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 调用 eucli-cf 并把 stdout 当作 JSON 回执解析；失败时优先上报回执里的 reason。
function cfJson(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawnCf(args, cwd, ['ignore', 'pipe', 'pipe'])
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => {
      const parsed = tryParseJson(stdout)
      if ((code ?? 1) !== 0) {
        reject(new Error(parsed?.reason || stderr.trim() || stdout.trim() || `eucli-cf ${args.join(' ')} 退出码 ${code}`))
        return
      }
      if (!parsed) {
        reject(new Error(`eucli-cf ${args.join(' ')} 输出不是合法 JSON: ${stdout.trim()}`))
        return
      }
      resolve(parsed)
    })
  })
}

function runCf(args, cwd, stdio) {
  return new Promise((resolve, reject) => {
    const child = spawnCf(args, cwd, stdio)
    child.on('error', reject)
    child.on('exit', code => resolve(code ?? 1))
  })
}

// 子命令的构建日志必须实时可见，但它的 stdout 是给 eucli-run 的协议回执，需要缓冲。
function runCfCaptured(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawnCf(args, cwd, ['ignore', 'pipe', 'inherit'])
    let stdout = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve({ code: code ?? 1, stdout }))
  })
}

async function waitJob(jobId, cwd) {
  let job = null
  for (let round = 0; round < WAIT_MAX_ROUNDS; round += 1) {
    job = await cfJson(['wait', jobId, '--timeout', WAIT_TIMEOUT_SECONDS], cwd)
    if (job.state !== 'running') break
  }
  if (job?.state !== 'succeeded') {
    const detail = job?.reason || (job?.result ? JSON.stringify(job.result) : '')
    throw new Error(`作业 ${jobId} 未成功: state=${job?.state}${detail ? ` (${detail})` : ''}`)
  }
  return job
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

// 开出临时分支并等到依赖就绪，返回其独立工作树；onSubmitted 在分支已落库后立即回调。
async function openBranch(branch, onSubmitted) {
  const opened = await cfJson(['branch', 'new', branch], repoRoot)
  if (onSubmitted) onSubmitted()
  const job = await waitJob(opened.id, repoRoot)
  if (job.result?.depsStatus === 'failed') {
    throw new Error(`临时分支 ${branch} 依赖准备失败`)
  }
  const worktree = String(job.result?.worktree || '')
  if (!worktree) throw new Error(`临时分支 ${branch} 未返回工作树路径`)
  return worktree
}

async function cmdPackage() {
  const branch = `000-ephemeral/pkg-${Date.now().toString(36)}-${process.pid}`
  let branchSubmitted = false
  try {
    const worktree = await openBranch(branch, () => { branchSubmitted = true })

    const run = await runCfCaptured(
      ['exec', '--branch', branch, '--', 'node', '.dev-tools/cf-adapter/index.mjs', 'package'],
      worktree,
    )
    if (run.code !== 0) throw new Error(`临时分支内打包失败（退出码 ${run.code}）`)
    const parsed = tryParseJson(run.stdout.trim())
    if (!parsed) throw new Error(`打包回执不是合法 JSON: ${run.stdout.trim()}`)
    if (!parsed.zipPath) throw new Error('打包回执缺少 zipPath')

    process.stdout.write(`${JSON.stringify({ ...parsed, branch })}\n`)
  } catch (error) {
    if (branchSubmitted) {
      await retireBranch(branch, repoRoot).catch(retireError => {
        process.stderr.write(`[cf-ephemeral] 退役 ${branch} 失败: ${retireError.message}\n`)
      })
    }
    throw error
  }
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(EPHEMERAL_PKG_PREFIX)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    const branches = Array.isArray(status.branches) ? status.branches : []
    for (const entry of branches) {
      const name = String(entry?.name || '')
      if (!name.startsWith(EPHEMERAL_PKG_PREFIX)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

async function cmdTest() {
  const branch = `000-ephemeral/test-${Date.now().toString(36)}-${process.pid}`
  const worktree = await openBranch(branch)
  let exitCode = 1
  try {
    exitCode = await runCf(
      ['exec', '--branch', branch, '--', 'npm', 'run', 'test'],
      worktree,
      ['ignore', 'inherit', 'inherit'],
    )
  } finally {
    await retireBranch(branch, repoRoot)
  }
  return exitCode
}

async function main() {
  const sub = process.argv[2]
  switch (sub) {
    case 'package':
      await cmdPackage()
      return 0
    case 'package-cleanup':
      await cmdPackageCleanup()
      return 0
    case 'test':
      return await cmdTest()
    default:
      throw new Error(`未知 ephemeral 子命令: ${sub || '(空)'}`)
  }
}

main()
  .then(code => {
    process.exitCode = code
  })
  .catch(error => {
    process.stderr.write(`[cf-ephemeral] ${error?.message || error}\n`)
    process.exitCode = 1
  })
