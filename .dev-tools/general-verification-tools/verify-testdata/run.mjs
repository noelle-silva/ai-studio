#!/usr/bin/env node
// verify-testdata：ai-studio 测试数据生成器端到端验收原子。
//
// 场景 A：在 eucli-inst 命名租约内用 eucli-testdata 灌入 showcase 预设，
// 再以 --append --topics custom-inject 追加偏好标记；通过 eucli-inst up 拉起
// launch/eucli-inst.toml 的 dev-web 轻量托管实例（真实编译的 backend-go 侧车），
// 读取开发桥接端点并经真实 WebSocket RPC 核验供应商、角色、会话包、群聊、
// 偏好标记与 PNG 参考图素材，最后断言 down 的 protectReport.clean 与租约释放。
//
// 场景 B：用冻结异常样本对真实侧车做反证：future-version 启动必须显式失败，
// corrupt-meta 必须显式报错且不静默覆盖原损坏字节；最后验证 eucli-testdata
// clean 的安全回收与非生成器目录拒绝。
//
// 协议对齐 backend-go/main.go：
//   - ready 帧 { type: "ready", ipc: { url: "ws://127.0.0.1:<port>" } }；
//   - 请求帧 { id, type: "request", method, params }；
//   - 响应帧 { id, type: "response", ok, result?, error? }；
//   - 鉴权令牌是启动时注入的 FW_APP_SESSION_TOKEN。
//
// 全程零源码工作区污染：侧车编译到系统临时目录，全部租约在 finally 中回收。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-testdata/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')
const INST_MANIFEST = path.join(REPO_ROOT, 'launch', 'eucli-inst.toml')

const IS_WINDOWS = process.platform === 'win32'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const E2E_MARKER = 'verified-ok'
const SHOWCASE_IMAGES = 5
const SHOWCASE_ROLES = 3
const SHOWCASE_CHATS = 8
const SHOWCASE_GROUPS = 2

const BACKEND_BUILD_TIMEOUT_MS = 180000
const INST_UP_TIMEOUT_MS = 240000
const INST_DOWN_TIMEOUT_MS = 60000
const INST_COMMAND_TIMEOUT_MS = 60000
const SIDECAR_EXIT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5000
const RPC_CONNECT_TIMEOUT_MS = 10000
const RPC_REQUEST_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 250
const TESTDATA_TIMEOUT_MS = 120000

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function pollUntil(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastObservation = null
  while (Date.now() <= deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
      lastObservation = value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(POLL_INTERVAL_MS)
  }
  throw new Error(
    `等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`,
  )
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return IS_WINDOWS ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function parseOptionalJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: TESTDATA_TIMEOUT_MS })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

function runInst(args, label, options = {}) {
  const result = runProcess('eucli-inst', args, { timeoutMs: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS })
  const payload = parseOptionalJson(result.stdout)
  if (result.status !== 0 && !options.allowFailure) {
    const detail = isPlainObject(payload?.error)
      ? `${payload.error.code || 'UNKNOWN'} ${payload.error.message || ''}`.trim()
      : compactOutput(result.stderr || result.stdout)
    throw new Error(`${label}失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
  return {
    status: result.status,
    payload,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function expectInstSuccess(args, label, options = {}) {
  const run = runInst(args, label, options)
  assert(run.payload?.ok === true, `${label}未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return run.payload.data
}

function readJsonFile(filePath, label) {
  assert(fs.existsSync(filePath), `${label}不存在：${filePath}`)
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new Error(`读取${label}失败（${filePath}）：${errorText(error)}`)
  }
}

// ---------------------------------------------------------------------------
// 可独立测试的断言与解析
// ---------------------------------------------------------------------------

export function assertHealthPayload(result) {
  assert(isPlainObject(result), 'aiChat.healthCheck 结果不是对象')
  assert(result.status === 'ok', `aiChat.healthCheck status 应为 ok，实际 ${String(result.status)}`)
  const version = Number(result.version)
  assert(Number.isSafeInteger(version) && version > 0, `aiChat.healthCheck version 非法：${String(result.version)}`)
  return { status: result.status, version }
}

// backend-go/main.go 的 studio.bootstrap 返回值：
// schemaVersion 字段实际承载 aiStudioDataVersion，providers 来自 providers/index。
export function assertBootstrapPayload(result, expected) {
  assert(isPlainObject(result), 'studio.bootstrap 结果不是对象')
  assert(
    result.schemaVersion === expected.dataVersion,
    `studio.bootstrap schemaVersion 应为 ${expected.dataVersion}，实际 ${String(result.schemaVersion)}`,
  )
  assert(Number.isSafeInteger(result.updatedAt), `studio.bootstrap updatedAt 不是整数：${String(result.updatedAt)}`)
  assert(Array.isArray(result.providers), 'studio.bootstrap providers 不是数组')
  assert(
    result.providers.length === expected.providerCount,
    `studio.bootstrap providers 数量应为 ${expected.providerCount}，实际 ${result.providers.length}`,
  )
  return {
    schemaVersion: result.schemaVersion,
    providerCount: result.providers.length,
    updatedAt: result.updatedAt,
  }
}

export function assertProviderListPayload(result, expectedProviderIds) {
  assert(Array.isArray(result), 'studio.provider.list 结果不是数组')
  const ids = result.map((provider) => String(provider?.id || ''))
  assert(
    JSON.stringify(ids) === JSON.stringify(expectedProviderIds),
    `studio.provider.list 供应商顺序不一致：${ids.join('、') || '(空)'}`,
  )
  for (const provider of result) {
    assert(String(provider?.baseUrl || '').startsWith('http://127.0.0.1:'), `供应商 baseUrl 不是本地占位地址：${provider?.baseUrl}`)
    assert(String(provider?.apiKey || '').startsWith('td-placeholder-key-'), `供应商 apiKey 不是占位格式：${provider?.apiKey}`)
  }
  return { providerCount: result.length, ids }
}

export function assertChatsIndexPayload(result, expected) {
  assert(isPlainObject(result), 'chats/index 不是对象')
  assert(result.schemaVersion === 1, `chats/index schemaVersion 应为 1，实际 ${String(result.schemaVersion)}`)
  assert(Array.isArray(result.roleOrder), 'chats/index roleOrder 不是数组')
  assert(
    result.roleOrder.length === expected.roleCount,
    `chats/index roleOrder 数量应为 ${expected.roleCount}，实际 ${result.roleOrder.length}`,
  )
  assert(isPlainObject(result.roleFolders), 'chats/index roleFolders 不是对象')
  for (const roleId of result.roleOrder) {
    assert(String(result.roleFolders[roleId] || '').trim() !== '', `chats/index 缺少角色文件夹：${roleId}`)
  }
  return { roleCount: result.roleOrder.length, roleOrder: result.roleOrder }
}

export function assertRolePayload(result, expectedId) {
  assert(isPlainObject(result), '角色文件不是对象')
  assert(result.id === expectedId, `角色 id 应为 ${expectedId}，实际 ${String(result.id)}`)
  assert(String(result.name || '').trim() !== '', '角色 name 不能为空')
  assert(isPlainObject(result.modelRef), '角色 modelRef 不是对象')
  return { id: result.id, name: result.name, modelRef: result.modelRef }
}

export function assertChatIndexPayload(result, expectedRoleId, expectedChatCount) {
  assert(isPlainObject(result), '角色聊天索引不是对象')
  assert(result.roleId === expectedRoleId, `角色聊天索引 roleId 应为 ${expectedRoleId}，实际 ${String(result.roleId)}`)
  assert(Array.isArray(result.chatIds), '角色聊天索引 chatIds 不是数组')
  assert(
    result.chatIds.length === expectedChatCount,
    `角色聊天索引 chatIds 数量应为 ${expectedChatCount}，实际 ${result.chatIds.length}`,
  )
  assert(result.chatIds.includes(result.activeChatId), 'activeChatId 不在 chatIds 中')
  assert(Array.isArray(result.chatMetas), '角色聊天索引 chatMetas 不是数组')
  return { roleId: result.roleId, chatCount: result.chatIds.length, activeChatId: result.activeChatId }
}

export function assertChatPayload(result) {
  assert(isPlainObject(result), '会话文件不是对象')
  assert(String(result.id || '').trim() !== '', '会话 id 不能为空')
  assert(String(result.title || '').trim() !== '', '会话 title 不能为空')
  assert(Array.isArray(result.messages), '会话 messages 不是数组')
  assert(result.messages.length >= 2, `会话 messages 至少应有 2 条，实际 ${result.messages.length}`)
  const assistantTexts = result.messages
    .filter((message) => message?.role === 'assistant')
    .map((message) => String(message?.content || ''))
  assert(assistantTexts.length > 0, '会话缺少 assistant 消息')
  assert(assistantTexts.some((text) => text.includes('```')), '会话缺少富文本代码块')
  return { id: result.id, title: result.title, messageCount: result.messages.length }
}

export function assertGroupsIndexPayload(result, expectedGroupCount) {
  assert(isPlainObject(result), 'groups/index 不是对象')
  assert(result.schemaVersion === 1, `groups/index schemaVersion 应为 1，实际 ${String(result.schemaVersion)}`)
  assert(Array.isArray(result.groupOrder), 'groups/index groupOrder 不是数组')
  assert(
    result.groupOrder.length === expectedGroupCount,
    `groups/index groupOrder 数量应为 ${expectedGroupCount}，实际 ${result.groupOrder.length}`,
  )
  assert(isPlainObject(result.groupFolders), 'groups/index groupFolders 不是对象')
  return { groupCount: result.groupOrder.length, groupOrder: result.groupOrder }
}

export function assertMarkerPayload(meta, expectedDataVersion, marker) {
  assert(isPlainObject(meta), 'meta/index 不是对象')
  assert(
    meta.dataVersion === expectedDataVersion,
    `meta/index dataVersion 应为 ${expectedDataVersion}，实际 ${String(meta.dataVersion)}`,
  )
  assert(isPlainObject(meta.settings), 'meta/index settings 不是对象')
  assert(meta.settings.e2eMarker === marker, `meta/index settings.e2eMarker 应为 ${marker}，实际 ${String(meta.settings.e2eMarker)}`)
  return { dataVersion: meta.dataVersion, marker: meta.settings.e2eMarker }
}

export function isPngBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length > PNG_SIGNATURE.length
    && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

export function listPngAssets(dataDir) {
  const files = []
  const walk = (currentDir) => {
    for (const name of fs.readdirSync(currentDir).sort()) {
      const absolutePath = path.join(currentDir, name)
      if (fs.statSync(absolutePath).isDirectory()) {
        walk(absolutePath)
      } else if (name.toLowerCase().endsWith('.png')) {
        files.push(absolutePath)
      }
    }
  }
  walk(dataDir)
  return files
}

export function assertPngAssets(dataDir, expectedCount) {
  const files = listPngAssets(dataDir)
  assert(files.length === expectedCount, `PNG 素材数量应为 ${expectedCount}，实际 ${files.length}`)
  for (const filePath of files) {
    assert(isPngBuffer(fs.readFileSync(filePath)), `PNG 素材文件头非法：${filePath}`)
  }
  return { count: files.length, fileNames: files.map((filePath) => path.basename(filePath)) }
}

// ---------------------------------------------------------------------------
// 侧车真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // 连接尚未建立时 close 可能失败，这里无需处理。
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 已关闭的连接再次 close 可能失败，这里无需处理。
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const code = frame.error?.code || 'UNKNOWN'
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${code} ${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：命名租约 + dev-web 托管 + 真实本地侧车 IPC
// ---------------------------------------------------------------------------

function acquireLease(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'lease',
      'acquire',
      '--repo',
      REPO_ROOT,
      '--manifest',
      INST_MANIFEST,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '租约申请',
  )
  assert(typeof data?.leaseId === 'string' && data.leaseId !== '', '租约申请结果缺少 leaseId')
  assert(typeof data?.dirs?.data === 'string' && data.dirs.data !== '', '租约申请结果缺少 dirs.data')
  assert(Number.isInteger(data?.ports?.web), '租约申请结果缺少 ports.web')
  return data
}

function releaseLease(leaseName) {
  const data = expectInstSuccess(['lease', 'release', leaseName, '--json'], '租约释放')
  assert(typeof data?.leaseId === 'string', '租约释放结果缺少 leaseId')
  return data
}

function startInstance(leaseName, backendExe) {
  const data = expectInstSuccess(
    ['up', '--repo', REPO_ROOT, '--manifest', INST_MANIFEST, '--name', leaseName, '--var', `backend_exe=${backendExe}`, '--json'],
    '实例启动',
    { timeoutMs: INST_UP_TIMEOUT_MS },
  )
  assert(data?.state === 'running', `实例启动后 state 应为 running，实际 ${String(data?.state)}`)
  assert(Number.isInteger(data?.ports?.web), '实例启动结果缺少 ports.web')
  const processes = Array.isArray(data.processes) ? data.processes : []
  const devWeb = processes.find((item) => item?.name === 'dev-web')
  assert(devWeb !== undefined, '实例启动结果缺少 dev-web 进程记录')
  assert(devWeb.ready === true, 'dev-web 进程未就绪')
  assert(devWeb.running === true, 'dev-web 进程未运行')
  return data
}

function stopInstance(leaseName) {
  const run = runInst(['down', leaseName, '--json'], '实例停止', {
    allowFailure: true,
    timeoutMs: INST_DOWN_TIMEOUT_MS,
  })
  const data = run.payload?.data
  const report = data?.protectReport
  assert(
    run.status === 0,
    `实例停止失败（退出码 ${run.status ?? 'null'}）：${compactOutput(run.stderr || run.stdout)}`,
  )
  assert(run.payload?.ok === true, `实例停止未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  assert(isPlainObject(report), '实例停止结果缺少 protectReport')
  assert(report.clean === true, `实例停止后 protectReport.clean 不为 true：${compactOutput(JSON.stringify(report))}`)
  return {
    clean: report.clean,
    gitChanged: report.git?.changed === true,
    directoryCount: Array.isArray(report.directories) ? report.directories.length : 0,
  }
}

function assertLeaseAbsent(leaseName, leaseId) {
  const data = expectInstSuccess(['ls', '--json'], '租约列表查询')
  const leases = Array.isArray(data) ? data : []
  const stillActive = leases.some(
    (lease) => String(lease?.leaseId || '') === leaseId || String(lease?.name || '') === leaseName,
  )
  assert(!stillActive, `本次租约仍残留在活跃列表中：${leaseName}（${leaseId}）`)
  return { activeLeases: leases.length }
}

function generateManagedFixtures(dataDir) {
  const preset = runTestdata(
    ['generate', '--out', dataDir, '--preset', 'showcase', '--json'],
    'showcase 批次生成',
  )
  assert(preset.ok === true, 'showcase 批次未返回 ok: true')
  assert(Array.isArray(preset.topics), 'showcase 批次缺少 topics')
  assert(preset.topics.includes('workspace-showcase'), 'showcase 未展开 workspace-showcase 主题')
  assert(preset.counts?.['workspace-showcase']?.providers === 3, 'showcase 供应商数量不为 3')
  assert(preset.counts?.['workspace-showcase']?.chats === SHOWCASE_CHATS, `showcase 会话数量不为 ${SHOWCASE_CHATS}`)

  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--topics',
      'custom-inject',
      '--custom-json',
      JSON.stringify({ meta: { settings: { e2eMarker: E2E_MARKER } } }),
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')
  return { preset, append }
}

async function waitForDevEndpoint(port, expectedDataDir) {
  const endpointUrl = `http://127.0.0.1:${port}/__ai_studio_dev_endpoint`
  return pollUntil(
    'dev-web 开发桥接端点',
    async () => {
      let response
      try {
        response = await fetch(endpointUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return undefined
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(cacheControl.toLowerCase().includes('no-store'), `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`)
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(samePath(dataDir, expectedDataDir), `开发桥接端点 dataDir 与租约目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    DEV_ENDPOINT_TIMEOUT_MS,
  )
}

function readExpectedFixtures(dataDir) {
  const chatsIndex = readJsonFile(path.join(dataDir, 'chats', 'index.json'), '聊天索引')
  const groupsIndex = readJsonFile(path.join(dataDir, 'groups', 'index.json'), '群组索引')
  const providersIndex = readJsonFile(path.join(dataDir, 'providers', 'index.json'), '供应商索引')
  const meta = readJsonFile(path.join(dataDir, 'meta', 'index.json'), '数据契约元信息')

  const roleId = chatsIndex.roleOrder[0]
  const roleFolder = chatsIndex.roleFolders[roleId]
  const roleChatIndex = readJsonFile(path.join(dataDir, 'chats', roleFolder, 'index.json'), '角色聊天索引')
  const chatId = roleChatIndex.chatIds[0]

  const groupId = groupsIndex.groupOrder[0]
  const groupFolder = groupsIndex.groupFolders[groupId]
  const groupChatIndex = readJsonFile(
    path.join(dataDir, 'groups', groupFolder, 'chats', 'index.json'),
    '群聊会话索引',
  )

  return {
    chatsIndex,
    groupsIndex,
    providersIndex,
    meta,
    roleId,
    roleFolder,
    roleChatIndex,
    chatId,
    groupId,
    groupFolder,
    groupChatIndex,
    groupChatId: groupChatIndex.chatIds[0],
  }
}

async function verifySidecarRpc(endpoint, dataDir, generated) {
  const expected = readExpectedFixtures(dataDir)
  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const health = await requestOk(rpc, 'aiChat.healthCheck', {}, 'aiChat.healthCheck')
    recordCheck('healthCheck', assertHealthPayload(health))

    const bootstrap = await requestOk(rpc, 'studio.bootstrap', {}, 'studio.bootstrap')
    recordCheck(
      'studio.bootstrap',
      assertBootstrapPayload(bootstrap, {
        dataVersion: generated.dataVersion,
        providerCount: expected.providersIndex.providerOrder.length,
      }),
    )

    const providerList = await requestOk(rpc, 'studio.provider.list', {}, 'studio.provider.list')
    recordCheck('studio.provider.list', assertProviderListPayload(providerList, expected.providersIndex.providerOrder))

    const conversations = await requestOk(rpc, 'studio.conversation.list', {}, 'studio.conversation.list')
    assert(Array.isArray(conversations), 'studio.conversation.list 结果不是数组')
    recordCheck('studio.conversation.list', { count: conversations.length })

    const chatsIndex = await requestOk(
      rpc,
      'aiChat.storageGet',
      { key: 'chats/index' },
      'aiChat.storageGet(chats/index)',
    )
    recordCheck('chats-index', assertChatsIndexPayload(chatsIndex, { roleCount: SHOWCASE_ROLES }))

    const role = await requestOk(
      rpc,
      'aiChat.storageGet',
      { key: `roles/${expected.roleFolder}/role` },
      'aiChat.storageGet(roles/<folder>/role)',
    )
    recordCheck('role', assertRolePayload(role, expected.roleId))

    const roleChatIndex = await requestOk(
      rpc,
      'aiChat.storageGet',
      { key: `chats/${expected.roleFolder}/index` },
      'aiChat.storageGet(chats/<folder>/index)',
    )
    recordCheck(
      'role-chat-index',
      assertChatIndexPayload(roleChatIndex, expected.roleId, expected.roleChatIndex.chatIds.length),
    )

    const chat = await requestOk(
      rpc,
      'aiChat.storageGet',
      { key: `chats/${expected.roleFolder}/${expected.chatId}/chat` },
      'aiChat.storageGet(chats/<folder>/<chat>/chat)',
    )
    recordCheck('chat', assertChatPayload(chat))

    const groupsIndex = await requestOk(
      rpc,
      'aiChat.storageGet',
      { key: 'groups/index' },
      'aiChat.storageGet(groups/index)',
    )
    recordCheck('groups-index', assertGroupsIndexPayload(groupsIndex, SHOWCASE_GROUPS))

    const group = await requestOk(
      rpc,
      'aiChat.storageGet',
      { key: `groups/${expected.groupFolder}/group` },
      'aiChat.storageGet(groups/<folder>/group)',
    )
    assert(isPlainObject(group) && group.id === expected.groupId, '群组 RPC 读取结果与生成数据不一致')
    recordCheck('group', { id: group.id, memberCount: group.memberRoleIds?.length || 0 })

    const groupChat = await requestOk(
      rpc,
      'aiChat.storageGet',
      { key: `groups/${expected.groupFolder}/chats/${expected.groupChatId}` },
      'aiChat.storageGet(groups/<folder>/chats/<chat>)',
    )
    recordCheck('group-chat', assertChatPayload(groupChat))

    const meta = await requestOk(rpc, 'aiChat.storageGet', { key: 'meta/index' }, 'aiChat.storageGet(meta/index)')
    recordCheck('meta-marker', assertMarkerPayload(meta, generated.dataVersion, E2E_MARKER))
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const leaseName = `verify-testdata-${process.pid}-${Date.now().toString(36)}`
  let lease = null
  let running = false
  try {
    lease = acquireLease(leaseName, backendExe)
    recordCheck('lease-acquire', { leaseId: lease.leaseId, leaseName })

    const fixtures = generateManagedFixtures(lease.dirs.data)
    recordCheck('generate-fixtures', {
      presetTopics: fixtures.preset.topics,
      appendTopics: fixtures.append.topics,
    })

    const up = startInstance(leaseName, backendExe)
    running = true
    assert(up.leaseId === lease.leaseId, `up 复用的租约与申请不一致：${up.leaseId} ≠ ${lease.leaseId}`)
    recordCheck('instance-up', { leaseId: up.leaseId, webPort: up.ports.web })

    const endpoint = await waitForDevEndpoint(up.ports.web, lease.dirs.data)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint, lease.dirs.data, fixtures.preset)

    const pngAssets = assertPngAssets(lease.dirs.data, SHOWCASE_IMAGES)
    recordCheck('png-assets', pngAssets)

    const protect = stopInstance(leaseName)
    running = false
    recordCheck('protect-clean', protect)

    const released = releaseLease(leaseName)
    assert(released.leaseId === lease.leaseId, '租约释放返回的 leaseId 与申请不一致')
    lease = null
    recordCheck('lease-release', { leaseId: released.leaseId })

    const remaining = assertLeaseAbsent(leaseName, released.leaseId)
    recordCheck('lease-list', remaining)
  } finally {
    if (lease) {
      if (running) {
        try {
          stopInstance(leaseName)
        } catch (error) {
          warn(`清理时停止实例失败：${errorText(error)}`)
        }
      }
      try {
        releaseLease(leaseName)
      } catch (error) {
        warn(`清理时释放租约失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证与 clean 安全回收
// ---------------------------------------------------------------------------

function sidecarEnvironment(dataDir, token) {
  return {
    ...process.env,
    FW_APP_SESSION_TOKEN: token,
    FW_APP_DATA_DIR: dataDir,
  }
}

function assertStartupRejected(backendExe, dataDir, label, expectedPatterns) {
  const token = crypto.randomBytes(32).toString('hex')
  const result = spawnSync(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, token),
    encoding: 'utf8',
    windowsHide: true,
    timeout: SIDECAR_EXIT_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`${label}侧车无法执行：${errorText(result.error)}`)
  const stderr = String(result.stderr || '')
  assert(result.status !== 0 && result.status !== null, `${label}侧车应显式失败，实际退出码 ${result.status ?? 'null'}`)
  for (const pattern of expectedPatterns) {
    assert(pattern.test(stderr), `${label}侧车 stderr 未命中 ${pattern}：${compactOutput(stderr)}`)
  }
  return { status: result.status, errorLine: compactOutput(stderr, 300) }
}

function runLegacyScenario(backendExe, tempRoot) {
  const outDir = path.join(tempRoot, 'legacy')
  const generated = runTestdata(
    ['generate', '--out', outDir, '--topics', 'corrupt-and-legacy', '--json'],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  for (const variant of ['future-version', 'corrupt-meta', 'invalid-schema']) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: generated.counts?.['corrupt-and-legacy']?.variants,
  })

  const future = assertStartupRejected(
    backendExe,
    path.join(outDir, 'future-version'),
    'future-version',
    [/存储数据版本过高/u, /999/u],
  )
  recordCheck('future-version-rejected', future)

  const corruptMetaDir = path.join(outDir, 'corrupt-meta')
  const metaPath = path.join(corruptMetaDir, 'meta', 'index.json')
  const originalBytes = fs.readFileSync(metaPath)
  const corrupt = assertStartupRejected(
    backendExe,
    corruptMetaDir,
    'corrupt-meta',
    [/unexpected end of JSON input|JSON/iu],
  )
  assert(fs.readFileSync(metaPath).equals(originalBytes), 'corrupt-meta 的损坏字节被侧车静默覆盖')
  recordCheck('corrupt-meta-rejected', corrupt)

  const invalid = assertStartupRejected(
    backendExe,
    path.join(outDir, 'invalid-schema'),
    'invalid-schema',
    [/存储索引损坏/u],
  )
  recordCheck('invalid-schema-rejected', invalid)

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })

  const plainDir = path.join(tempRoot, 'plain')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(keepPath, 'keep')
  const rejected = runProcess(process.execPath, [TESTDATA_CLI, 'clean', '--out', plainDir, '--json'], {
    timeoutMs: TESTDATA_TIMEOUT_MS,
  })
  assert(rejected.status === 1, `非生成器目录 clean 应以退出码 1 拒绝，实际 ${rejected.status ?? 'null'}`)
  const rejectedPayload = parseOptionalJson(rejected.stderr)
  assert(rejectedPayload?.ok === false, '非生成器目录 clean 未返回 ok: false')
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', '非生成器目录 clean 破坏了普通文件')
  recordCheck('non-generator-rejected', { status: rejected.status, error: compactOutput(rejectedPayload?.error, 160) })
}

// ---------------------------------------------------------------------------
// 源码零污染与入口
// ---------------------------------------------------------------------------

function readGitStatus() {
  const result = runProcess('git', ['status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30000 })
  if (result.status !== 0) {
    throw new Error(`git status 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr)}`)
  }
  return String(result.stdout || '')
}

async function main() {
  const startedAt = Date.now()
  let tempRoot = ''
  const beforeStatus = readGitStatus()

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-studio-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const exeName = IS_WINDOWS ? 'ai-studio-backend.exe' : 'ai-studio-backend'
    const backendExe = path.join(tempRoot, exeName)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
      timeout: BACKEND_BUILD_TIMEOUT_MS,
      env: process.env,
    })
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    runLegacyScenario(backendExe, tempRoot)

    const afterStatus = readGitStatus()
    assert(
      afterStatus === beforeStatus,
      `源码工作区 git status 前后不一致：\n变更前：\n${compactOutput(beforeStatus)}\n变更后：\n${compactOutput(afterStatus)}`,
    )
    recordCheck('git-status-unchanged', { entries: beforeStatus === '' ? 0 : beforeStatus.split('\n').length })

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
