import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { Arbitrary } from 'fast-check'
import {
  chatMetaIds,
  chatMetasSortedByUpdatedAt,
  normalizeChatMeta,
  normalizeChatMetas,
  removeChatMeta,
  upsertChatMeta,
} from './chatMeta'
import { normalizeBranchId, normalizeBranchName, normalizeChatBranching, rebuildLinearBranchingMessages } from './branching'
import { collectFavoriteFolderSubtreeIds, favoriteChatRefKey, normalizeFavoriteFolder, normalizeFavorites } from './favorites'
import { moveListItemById } from './listOrdering'
import { escapeFence, limitHistory, normalizeAiGeneratedChatTitle } from './textProcessing'
import { safeDirName } from './storageKeys'
import { clamp, clampTemp, isHttpBaseUrl, trimSlash } from '../core/utils'
import { sseFeed } from '../core/sse'

// 属性测试的唯一事实源：默认固定种子 + 固定 100 次运行，任何失败都能原样复现。
// 需要新种子时通过 PROPERTY_SEED 覆盖，非法值立即失败，不做静默回落。
const DEFAULT_SEED = 20261210
const NUM_RUNS = 100
const MAX_TIME_MS = 2147483647

function readPropertySeed(): number {
  const raw = String(process.env.PROPERTY_SEED ?? '').trim()
  if (!raw) return DEFAULT_SEED
  const seed = Number(raw)
  if (!Number.isSafeInteger(seed)) {
    throw new Error(`PROPERTY_SEED 必须是安全整数，收到：${raw}`)
  }
  return seed
}

const PROPERTY_SEED = readPropertySeed()
const PROPERTY_OPTIONS = { seed: PROPERTY_SEED, numRuns: NUM_RUNS } as const

// ---------------------------------------------------------------------------
// 通用工具：确定性洗牌（只由生成器给出的种子驱动，不读时钟）
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function shuffledWithSeed<T>(values: readonly T[], seed: number): T[] {
  const random = mulberry32(seed)
  const result = values.slice()
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1))
    const current = result[index]
    result[index] = result[swapIndex]
    result[swapIndex] = current
  }
  return result
}

const arbitraryTextArb: Arbitrary<string> = fc.oneof(
  fc.string({ maxLength: 120 }),
  fc.string({ unit: 'binary', maxLength: 120 }),
)

// ---------------------------------------------------------------------------
// 1. chatMeta：元数据归一化、排序全序与 upsert / remove 闭合
// ---------------------------------------------------------------------------

type ChatMeta = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  lastMessagePreview: string
  messageCount: number
  hasPending: boolean
}

const chatMetaIdArb = fc.stringMatching(/^[a-z0-9]{1,12}$/)

const chatMetaArb: Arbitrary<ChatMeta> = fc.record({
  id: chatMetaIdArb,
  title: fc.string({ maxLength: 40 }),
  createdAt: fc.nat({ max: MAX_TIME_MS }),
  updatedAt: fc.nat({ max: MAX_TIME_MS }),
  lastMessagePreview: fc.string({ maxLength: 120 }),
  messageCount: fc.nat({ max: 10000 }),
  hasPending: fc.boolean(),
})

const uniqueChatMetasArb = fc.uniqueArray(chatMetaArb, { selector: (meta) => meta.id, maxLength: 15 })

// 唯一时间戳：保证排序键互不相同，置换不变性才有确定的先后语义。
const tieFreeChatMetasArb: Arbitrary<ChatMeta[]> = uniqueChatMetasArb.chain((metas) =>
  fc
    .uniqueArray(fc.integer({ min: 1, max: MAX_TIME_MS }), { minLength: metas.length, maxLength: metas.length })
    .map((timestamps) => metas.map((meta, index) => ({ ...meta, updatedAt: timestamps[index] }))),
)

const dirtyMetaFieldArb = fc.oneof(
  fc.string({ maxLength: 30 }),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
)

const dirtyChatMetaRawArb = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.string({ maxLength: 30 }),
  fc.integer(),
  fc.boolean(),
  fc.record({
    id: fc.oneof(chatMetaIdArb, fc.string({ maxLength: 20 })),
    title: dirtyMetaFieldArb,
    createdAt: fc.oneof(fc.nat({ max: MAX_TIME_MS }), dirtyMetaFieldArb),
    updatedAt: fc.oneof(fc.nat({ max: MAX_TIME_MS }), dirtyMetaFieldArb),
    lastMessagePreview: dirtyMetaFieldArb,
    snippet: dirtyMetaFieldArb,
    messageCount: dirtyMetaFieldArb,
    hasPending: dirtyMetaFieldArb,
  }),
)

function expectSortedByUpdatedAtDesc(metas: readonly ChatMeta[]): void {
  for (let index = 0; index + 1 < metas.length; index += 1) {
    expect(metas[index].updatedAt).toBeGreaterThanOrEqual(metas[index + 1].updatedAt)
  }
}

describe('chatMeta 属性不变量', () => {
  it('唯一排序键下置换不变、二次排序幂等且相邻全序', () => {
    fc.assert(
      fc.property(tieFreeChatMetasArb, fc.integer(), (metas, shuffleSeed) => {
        const once = chatMetasSortedByUpdatedAt(metas)
        const twice = chatMetasSortedByUpdatedAt(once)

        expect(chatMetaIds(twice)).toEqual(chatMetaIds(once))
        expect(new Set(chatMetaIds(once)).size).toBe(once.length)
        expect(once.length).toBe(metas.length)
        expectSortedByUpdatedAtDesc(once)

        const shuffled = shuffledWithSeed(metas, shuffleSeed)
        expect(chatMetaIds(chatMetasSortedByUpdatedAt(shuffled))).toEqual(chatMetaIds(once))
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('任意时间戳下排序保留同一 id 集合与同一更新时刻多重集', () => {
    fc.assert(
      fc.property(uniqueChatMetasArb, (metas) => {
        const normalized = normalizeChatMetas(metas, [], {})
        const sorted = chatMetasSortedByUpdatedAt(metas)

        expect(sorted.length).toBe(normalized.length)
        expect(sorted.map((meta) => meta.id).sort()).toEqual(normalized.map((meta) => meta.id).sort())
        expect(sorted.map((meta) => meta.updatedAt).sort((a, b) => a - b)).toEqual(
          normalized.map((meta) => meta.updatedAt).sort((a, b) => a - b),
        )
        expectSortedByUpdatedAtDesc(sorted)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('upsert 后必存在且幂等，remove 后必消失且幂等', () => {
    fc.assert(
      fc.property(uniqueChatMetasArb, chatMetaArb, (list, meta) => {
        const base = normalizeChatMetas(list, [], {})
        const hadMeta = base.some((item) => item.id === meta.id)
        const upserted = upsertChatMeta(list, meta)

        expect(upserted.some((item) => item.id === meta.id)).toBe(true)
        expect(upserted.length).toBe(base.length + (hadMeta ? 0 : 1))
        expect(upsertChatMeta(upserted, meta)).toEqual(upserted)

        const removed = removeChatMeta(upserted, meta.id)
        expect(removed.some((item) => item.id === meta.id)).toBe(false)
        expect(removed.length).toBe(upserted.length - 1)
        expect(removeChatMeta(removed, meta.id)).toEqual(removed)
        expect(removeChatMeta(upserted, '__never_exists__')).toEqual(upserted)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('脏输入归一化具备完整结构与幂等性', () => {
    fc.assert(
      fc.property(dirtyChatMetaRawArb, chatMetaIdArb, (raw, fallbackId) => {
        const meta = normalizeChatMeta(raw, fallbackId)
        expect(meta).not.toBeNull()
        const value = meta as ChatMeta

        expect(value.id.length).toBeGreaterThan(0)
        expect(value.title.length).toBeGreaterThan(0)
        expect(Number.isFinite(value.createdAt)).toBe(true)
        expect(Number.isFinite(value.updatedAt)).toBe(true)
        expect(Number.isInteger(value.messageCount)).toBe(true)
        expect(value.messageCount).toBeGreaterThanOrEqual(0)
        expect(typeof value.hasPending).toBe('boolean')
        expect(normalizeChatMeta(value)).toEqual(value)
      }),
      PROPERTY_OPTIONS,
    )
  })
})

// ---------------------------------------------------------------------------
// 2. branching：分支标识归一化、分支结构自洽与线性重建闭合
// ---------------------------------------------------------------------------

const branchScalarArb = fc.oneof(
  fc.string({ maxLength: 80 }),
  fc.string({ unit: 'binary', maxLength: 80 }),
  fc.integer(),
  fc.constant(null),
  fc.constant(undefined),
)

const branchTimeArb = fc.oneof(
  fc.integer({ min: -1000, max: MAX_TIME_MS }),
  fc.constant(0),
  fc.constant(Number.NaN),
  fc.constant(null),
  fc.constant(undefined),
)

const branchRecordArb = fc.record({
  id: branchScalarArb,
  name: branchScalarArb,
  headMid: branchScalarArb,
  forkFromMid: branchScalarArb,
  createdAt: branchTimeArb,
  updatedAt: branchTimeArb,
})

const rawBranchingArb = fc.oneof(
  fc.record({
    schemaVersion: fc.oneof(fc.constant(1), fc.constant(0), fc.constant(2), fc.string({ maxLength: 4 })),
    activeBranchId: branchScalarArb,
    branches: fc.array(branchRecordArb, { maxLength: 220 }),
  }),
  fc.constant(null),
  fc.constant(undefined),
  fc.string({ maxLength: 30 }),
)

const denseBranchTraitArb = fc.record({
  name: fc.oneof(fc.string({ maxLength: 40 }), fc.constant('')),
  headMid: fc.oneof(fc.string({ maxLength: 40 }), fc.constant('')),
  createdAt: branchTimeArb,
  updatedAt: branchTimeArb,
})

// 满载 / 超载分支：ID 由下标确定性生成以保证唯一；活动分支位置覆盖
// 「不在列表中」「位于截断上限之后」与「位于前 200 内」三种场景。
const denseRawBranchingArb = fc.integer({ min: 200, max: 220 }).chain((count) =>
  fc
    .tuple(
      fc.array(denseBranchTraitArb, { minLength: count, maxLength: count }),
      fc.oneof(
        fc.constant('absent' as const),
        fc.constant('last' as const),
        fc.nat({ max: count - 1 }).map((pick) => ({ pick })),
      ),
    )
    .map(([traits, placement]) => {
      const branches = traits.map((trait, index) => ({
        id: `dense-${index}`,
        name: trait.name,
        headMid: trait.headMid,
        forkFromMid: '',
        createdAt: trait.createdAt,
        updatedAt: trait.updatedAt,
      }))
      const activeBranchId =
        placement === 'absent'
          ? 'active-absent'
          : placement === 'last'
            ? branches[count - 1].id
            : branches[placement.pick].id
      return { schemaVersion: 1, activeBranchId, branches }
    }),
)

const branchIdStringArb = fc.oneof(
  fc.string({ maxLength: 120 }),
  fc.string({ unit: 'binary', minLength: 61, maxLength: 120 }),
)

function expectBranchScalarInvariants(input: string): void {
  const branchId = normalizeBranchId(input)
  expect(branchId.length).toBeGreaterThan(0)
  expect(branchId.length).toBeLessThanOrEqual(60)
  expect(branchId).toMatch(/^[a-zA-Z0-9._-]+$/)
  expect(normalizeBranchId(branchId)).toBe(branchId)

  const branchName = normalizeBranchName(input)
  expect(branchName.length).toBeGreaterThan(0)
  expect(branchName.length).toBeLessThanOrEqual(60)
  expect(branchName).not.toMatch(/\s{2,}/)
  expect(normalizeBranchName(branchName)).toBe(branchName)
}

function expectBranchingInvariants(raw: unknown): void {
  const branching = normalizeChatBranching(raw as any, 'fallback-head', 1000, 2000)
  const branchIds = branching.branches.map((branch) => branch.id)

  expect(branching.branches.length).toBeGreaterThanOrEqual(1)
  expect(branching.branches.length).toBeLessThanOrEqual(200)
  expect(new Set(branchIds).size).toBe(branchIds.length)
  // 截断上限之前活动分支必然存在；若活动分支按输入顺序排在 200 之后，
  // 结构最多保留 200 条，此时以「恰好满载」表达这次确定性截断。
  expect(branchIds.includes(branching.activeBranchId) || branchIds.length === 200).toBe(true)
  for (const branch of branching.branches) {
    expect(branch.id).toMatch(/^[a-zA-Z0-9._-]{1,60}$/)
    expect(branch.name.length).toBeGreaterThan(0)
    expect(branch.name.length).toBeLessThanOrEqual(60)
    expect(typeof branch.headMid).toBe('string')
    expect(Number.isFinite(branch.createdAt)).toBe(true)
    expect(Number.isFinite(branch.updatedAt)).toBe(true)
  }
  expect(normalizeChatBranching(branching, 'fallback-head', 1000, 2000)).toEqual(branching)
}

const linearMessageArb = fc.record({
  id: fc.oneof(fc.stringMatching(/^[a-z0-9]{1,10}$/), fc.constant('')),
  role: fc.constantFrom('user', 'assistant'),
})

const linearMessagesArb = fc.array(fc.oneof(linearMessageArb, fc.constant(null), fc.integer()), { maxLength: 20 })

describe('branching 属性不变量', () => {
  it('分支标识与名称归一化字符封闭且幂等', () => {
    fc.assert(
      fc.property(branchIdStringArb, branchIdStringArb, (idInput, nameInput) => {
        expectBranchScalarInvariants(idInput)
        expectBranchScalarInvariants(nameInput)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('任意脏输入下分支结构自洽、截断确定性且二次归一化深等', () => {
    fc.assert(
      fc.property(rawBranchingArb, (raw) => {
        expectBranchingInvariants(raw)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('满载与超载分支截断保持唯一 id 与活动分支可解释', () => {
    fc.assert(
      fc.property(denseRawBranchingArb, (raw) => {
        expectBranchingInvariants(raw)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('线性重建为每条消息闭链且头指针闭合于消息集合或空', () => {
    fc.assert(
      fc.property(linearMessagesArb, branchIdStringArb, (messages, branchIdInput) => {
        const expectedBranchId = normalizeBranchId(branchIdInput)

        const head = rebuildLinearBranchingMessages(messages as any[], branchIdInput)
        const rebuiltSnapshot = JSON.stringify(messages)

        let previousId = ''
        let lastObjectId = ''
        for (const message of messages) {
          if (!message || typeof message !== 'object') continue
          expect((message as any).branchId).toBe(expectedBranchId)
          expect((message as any).parentMid).toBe(previousId)
          previousId = String((message as any).id || '')
          lastObjectId = previousId
        }
        expect(head).toBe(lastObjectId)

        const headAgain = rebuildLinearBranchingMessages(messages as any[], branchIdInput)
        expect(headAgain).toBe(head)
        expect(JSON.stringify(messages)).toBe(rebuiltSnapshot)

        const messageIds = messages
          .filter((message) => message && typeof message === 'object')
          .map((message) => String((message as any).id || ''))
        expect(head === '' || messageIds.includes(head)).toBe(true)

        const branching = normalizeChatBranching(
          {
            schemaVersion: 1,
            activeBranchId: expectedBranchId,
            branches: [{ id: expectedBranchId, name: 'branch', headMid: head, createdAt: 1, updatedAt: 2, forkFromMid: '' }],
          },
          '',
          1000,
          2000,
        )
        const activeBranch = branching.branches.find((branch) => branch.id === branching.activeBranchId)
        expect(activeBranch?.headMid).toBe(head)
      }),
      PROPERTY_OPTIONS,
    )
  })
})

// ---------------------------------------------------------------------------
// 3. favorites / listOrdering：文件夹图无环、子树收集与移动全集守恒
// ---------------------------------------------------------------------------

const favoriteTimeArb = fc.oneof(
  fc.integer({ min: 0, max: MAX_TIME_MS }),
  fc.constant(0),
  fc.constant(Number.NaN),
  fc.constant(null),
  fc.constant(undefined),
)

const favoriteFolderRawArb = fc.record({
  id: fc.oneof(fc.stringMatching(/^[a-z0-9-]{1,12}$/), fc.constant(''), fc.constant(null), fc.constant(undefined)),
  name: fc.oneof(fc.string({ maxLength: 100 }), fc.string({ unit: 'binary', maxLength: 100 }), fc.constant('')),
  parentId: fc.oneof(
    fc.stringMatching(/^[a-z0-9-]{1,12}$/),
    fc.constant(''),
    fc.constant(42),
    fc.constant(null),
    fc.constant(undefined),
  ),
  createdAt: favoriteTimeArb,
  updatedAt: favoriteTimeArb,
})

const favoriteRefRawArb = fc.record({
  targetKind: fc.oneof(fc.constant('role'), fc.constant('group'), fc.string({ maxLength: 10 })),
  targetId: fc.oneof(fc.stringMatching(/^[a-z0-9]{1,8}$/), fc.constant('')),
  chatId: fc.oneof(fc.stringMatching(/^[a-z0-9]{1,8}$/), fc.constant('')),
  addedAt: favoriteTimeArb,
})

const favoriteFolderSetArb = fc.integer({ min: 0, max: 12 }).chain((count) =>
  fc
    .array(
      fc.record({
        name: fc.oneof(fc.string({ maxLength: 80 }), fc.string({ unit: 'binary', maxLength: 80 }), fc.constant('')),
        parentPick: fc.oneof(fc.constant(-1), fc.nat({ max: 15 }), fc.constant(99)),
        createdAt: favoriteTimeArb,
        updatedAt: favoriteTimeArb,
      }),
      { minLength: count, maxLength: count },
    )
    .map((traits) =>
      traits.map((trait, index) => ({
        id: `folder-${index}`,
        name: trait.name,
        parentId: trait.parentPick === -1 ? '' : `folder-${trait.parentPick}`,
        createdAt: trait.createdAt,
        updatedAt: trait.updatedAt,
      })),
    ),
)

const rawFavoritesArb = favoriteFolderSetArb.chain((folders) =>
  fc
    .array(fc.array(favoriteRefRawArb, { maxLength: 5 }), { minLength: folders.length, maxLength: folders.length })
    .map((refLists) => ({
      folders,
      chatRefsByFolderId: Object.fromEntries(folders.map((folder, index) => [folder.id, refLists[index]])),
    })),
)

function collectExpectedSubtreeIds(folders: readonly any[], rootId: string): Set<string> {
  const expected = new Set<string>()
  const stack = [rootId]
  while (stack.length) {
    const current = String(stack.pop() || '').trim()
    if (!current || expected.has(current)) continue
    expected.add(current)
    for (const folder of folders) {
      if (String(folder?.parentId || '').trim() === current) stack.push(String(folder?.id || '').trim())
    }
  }
  return expected
}

function expectNormalizedFavoritesInvariants(raw: unknown): void {
  const favorites = normalizeFavorites(raw)
  const ids = favorites.folders.map((folder) => folder.id)
  const parentMap = new Map(favorites.folders.map((folder) => [folder.id, String(folder.parentId || '')]))

  expect(new Set(ids).size).toBe(ids.length)
  expect(favorites.folders.length).toBeLessThanOrEqual(1000)
  for (const folder of favorites.folders) {
    expect(folder.id.length).toBeGreaterThan(0)
    expect(folder.name.length).toBeGreaterThan(0)
    expect(folder.name.length).toBeLessThanOrEqual(60)
    expect(folder.name).not.toMatch(/\s{2,}/)
    expect(Number.isFinite(folder.createdAt)).toBe(true)
    expect(Number.isFinite(folder.updatedAt)).toBe(true)
    if (folder.parentId) {
      expect(ids).toContain(folder.parentId)
      expect(folder.parentId).not.toBe(folder.id)
    }

    const seen = new Set<string>([folder.id])
    let current = String(folder.parentId || '')
    let steps = 0
    while (current) {
      expect(seen.has(current)).toBe(false)
      seen.add(current)
      current = String(parentMap.get(current) || '')
      steps += 1
      expect(steps).toBeLessThanOrEqual(favorites.folders.length)
    }
  }

  expect(Object.keys(favorites.chatRefsByFolderId).sort()).toEqual(ids.slice().sort())
  for (const folderId of ids) {
    const refs = favorites.chatRefsByFolderId[folderId]
    expect(Array.isArray(refs)).toBe(true)
    const keys = refs.map((ref: any) => favoriteChatRefKey(ref.targetKind, ref.targetId, ref.chatId))
    expect(new Set(keys).size).toBe(keys.length)
    for (const ref of refs) {
      expect(['role', 'group']).toContain(ref.targetKind)
      expect(String(ref.targetId || '').length).toBeGreaterThan(0)
      expect(String(ref.chatId || '').length).toBeGreaterThan(0)
      expect(Number.isFinite(ref.addedAt)).toBe(true)
    }
  }

  expect(normalizeFavorites(favorites)).toEqual(favorites)
}

describe('favorites / listOrdering 属性不变量', () => {
  it('文件夹归一化名称封闭、父指针自洽且幂等', () => {
    fc.assert(
      fc.property(favoriteFolderRawArb, (raw) => {
        const folder = normalizeFavoriteFolder(raw)
        expect(folder.id.length).toBeGreaterThan(0)
        expect(folder.name.length).toBeGreaterThan(0)
        expect(folder.name.length).toBeLessThanOrEqual(60)
        expect(folder.name).not.toMatch(/\s{2,}/)
        expect(folder.parentId).not.toBe(folder.id)
        expect(Number.isFinite(folder.createdAt)).toBe(true)
        expect(Number.isFinite(folder.updatedAt)).toBe(true)
        expect(normalizeFavoriteFolder(folder)).toEqual(folder)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('收藏集合去重、父链无环、引用键唯一且二次归一化深等', () => {
    fc.assert(
      fc.property(rawFavoritesArb, (raw) => {
        expectNormalizedFavoritesInvariants(raw)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('子树收集不重不漏、根节点闭合且外部根只返回自身', () => {
    fc.assert(
      fc.property(rawFavoritesArb, fc.nat({ max: 20 }), fc.stringMatching(/^[a-z0-9]{0,12}$/), (raw, rootPick, absentSuffix) => {
        const favorites = normalizeFavorites(raw)

        if (favorites.folders.length) {
          const rootId = favorites.folders[rootPick % favorites.folders.length].id
          const actual = collectFavoriteFolderSubtreeIds(favorites.folders, rootId)
          const expected = collectExpectedSubtreeIds(favorites.folders, rootId)

          expect(new Set(actual).size).toBe(actual.length)
          expect(actual).toContain(rootId)
          expect(new Set(actual)).toEqual(expected)
        }

        const absentRoot = `absent-${absentSuffix}`
        expect(collectFavoriteFolderSubtreeIds(favorites.folders, absentRoot)).toEqual([absentRoot])
        expect(collectFavoriteFolderSubtreeIds(favorites.folders, '')).toEqual([])
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('移动列表项保留全集元素且目标位置精确、重复移动幂等', () => {
    const moveIdsArb = fc.uniqueArray(fc.stringMatching(/^[a-z0-9]{1,10}$/), { maxLength: 15 })
    const moveCaseArb = moveIdsArb.chain((ids) => {
      const pick = ids.length ? fc.constantFrom(...ids) : fc.constant('__missing__')
      return fc.record({
        ids: fc.constant(ids),
        itemId: fc.oneof(pick, fc.constant('__missing__')),
        targetId: fc.oneof(pick, fc.constant('__missing__')),
        position: fc.constantFrom('before' as const, 'after' as const),
        shuffleSeed: fc.integer(),
      })
    })

    fc.assert(
      fc.property(moveCaseArb, ({ ids, itemId, targetId, position, shuffleSeed }) => {
        const input = shuffledWithSeed(ids.map((id) => ({ id })), shuffleSeed)
        const inputIds = input.map((item) => item.id)
        const output = moveListItemById(input, (item) => item.id, itemId, targetId, position)

        expect(output.length).toBe(input.length)
        expect(output.map((item) => item.id).sort()).toEqual(inputIds.slice().sort())

        const fromIndex = input.findIndex((item) => item.id === itemId)
        const targetIndex = input.findIndex((item) => item.id === targetId)
        if (fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) {
          expect(output).toBe(input)
          return
        }

        expect(output).not.toBe(input)
        const movedIndex = output.findIndex((item) => item.id === itemId)
        const movedTargetIndex = output.findIndex((item) => item.id === targetId)
        expect(movedIndex).toBe(position === 'before' ? movedTargetIndex - 1 : movedTargetIndex + 1)
        expect(moveListItemById(output, (item) => item.id, itemId, targetId, position)).toEqual(output)
      }),
      PROPERTY_OPTIONS,
    )
  })
})

// ---------------------------------------------------------------------------
// 4. textProcessing / storageKeys：文件名封闭、历史截断与文本归一化
// ---------------------------------------------------------------------------

const historyMessageArb = fc.oneof(
  fc.record({ role: fc.constantFrom('user', 'assistant'), content: fc.string({ maxLength: 20 }) }),
  fc.record({ role: fc.constantFrom('system', 'tool', 'root'), content: fc.string({ maxLength: 20 }) }),
  fc.constant(null),
  fc.integer(),
)

describe('textProcessing / storageKeys 属性不变量', () => {
  it('safeDirName 永不含路径分隔符或非法文件名字符且幂等', () => {
    fc.assert(
      fc.property(arbitraryTextArb, (input) => {
        const name = safeDirName(input, '未命名')
        expect(name.length).toBeGreaterThan(0)
        expect(name.length).toBeLessThanOrEqual(60)
        expect(name).not.toMatch(/[<>:"/\\|?*\p{Cc}]/u)
        expect(name).not.toMatch(/[. ]$/)
        expect(name).not.toMatch(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i)
        expect(safeDirName(name, '未命名')).toBe(name)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('limitHistory 长度不超限且只保留历史后缀', () => {
    fc.assert(
      fc.property(fc.array(historyMessageArb, { maxLength: 30 }), fc.integer({ min: -3, max: 30 }), (messages, maxTurns) => {
        const result = limitHistory(messages, maxTurns)
        const filtered = messages.filter(
          (message: any) => message && (message.role === 'user' || message.role === 'assistant'),
        )

        expect(result.length).toBeLessThanOrEqual(Math.max(0, maxTurns))
        expect(result).toEqual(filtered.slice(filtered.length - result.length))
        for (const message of result) {
          expect(['user', 'assistant']).toContain((message as any).role)
        }
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('escapeFence 消除围栏序列、长度增量精确且幂等', () => {
    fc.assert(
      fc.property(arbitraryTextArb, (input) => {
        const output = escapeFence(input)
        const fenceCount = input.split('```').length - 1

        expect(output).not.toContain('```')
        expect(output.length).toBe(input.length + fenceCount)
        expect(escapeFence(output)).toBe(output)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('AI 标题归一化单行、限长、去首尾引号且再次调用结果稳定', () => {
    fc.assert(
      fc.property(arbitraryTextArb, (input) => {
        const title = normalizeAiGeneratedChatTitle(input)
        expect(title.length).toBeLessThanOrEqual(80)
        expect(title).not.toMatch(/[\r\n]/)
        expect(title).toBe(title.trim())
        expect(title).not.toMatch(/^["'“”‘’]|["'“”‘’]$/)
        expect(normalizeAiGeneratedChatTitle(input)).toBe(title)
      }),
      PROPERTY_OPTIONS,
    )
  })
})

// ---------------------------------------------------------------------------
// 5. core/utils / core/sse：数值闭合与 SSE 分片不变性
// ---------------------------------------------------------------------------

const specialNumberArb = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
)

const boundedNumberArb = fc.double({ noNaN: true, noDefaultInfinity: true })

// sseFeed 一旦读到 [DONE] / 非空 finish_reason 就立即停止消费当前缓冲；
// 因此「流式文本」建模为：任意非终止帧序列 + 至多一个终止帧，且终止帧只出现在末尾。
// 这与真实 OpenAI 兼容流的结构一致，也让分片不变性有明确定义。
const sseJsonPayloadArb = fc
  .record({
    content: fc.oneof(fc.string({ maxLength: 20 }), fc.constant(undefined)),
    text: fc.oneof(fc.string({ maxLength: 20 }), fc.constant(undefined)),
    outputText: fc.oneof(fc.string({ maxLength: 20 }), fc.constant(undefined)),
  })
  .map(({ content, text, outputText }) => {
    if (outputText !== undefined) return { output_text: outputText }
    const delta: Record<string, unknown> = {}
    if (content !== undefined) delta.content = content
    if (text !== undefined) delta.text = text
    return { choices: [{ delta }] }
  })

const sseBodyFrameArb = fc.oneof(
  sseJsonPayloadArb.map((payload) => `data: ${JSON.stringify(payload)}\n\n`),
  fc.stringMatching(/^[a-z0-9 ]{0,20}$/).map((text) => `: comment ${text}\n\n`),
  fc.stringMatching(/^[a-z0-9]{0,12}$/).map((text) => `event: ping\ndata: ${text}\n\n`),
  fc.constant('\n'),
  fc.constant('\r\n'),
)

const sseTerminalFrameArb = fc.oneof(
  fc.constant(''),
  fc.constant('data: [DONE]\n\n'),
  fc.constant('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
  fc.constant('data: {"choices":[{"finish_reason":"length"}]}\n\n'),
)

const sseTextArb = fc
  .tuple(fc.array(sseBodyFrameArb, { maxLength: 12 }), sseTerminalFrameArb)
  .map(([frames, terminal]) => frames.join('') + terminal)

function splitTextWithSizes(text: string, sizes: readonly number[]): string[] {
  const chunks: string[] = []
  let cursor = 0
  for (const size of sizes) {
    const take = Math.max(0, size)
    chunks.push(text.slice(cursor, cursor + take))
    cursor += take
  }
  if (cursor < text.length) chunks.push(text.slice(cursor))
  return chunks
}

function feedSseChunks(chunks: readonly string[]) {
  const state: any = { buf: '' }
  const events: any[] = []
  let done = false
  for (const chunk of chunks) {
    done = sseFeed(state, chunk, (json) => events.push(json))
  }
  return { state, events, done }
}

describe('core/utils / core/sse 属性不变量', () => {
  it('clamp 与 clampTemp 恒闭合于目标区间且非有限值快速归位', () => {
    fc.assert(
      fc.property(specialNumberArb, boundedNumberArb, boundedNumberArb, (value, rawA, rawB) => {
        const lower = Math.min(rawA, rawB)
        const upper = Math.max(rawA, rawB)
        const clamped = clamp(value, lower, upper)

        expect(Number.isFinite(clamped)).toBe(true)
        expect(clamped).toBeGreaterThanOrEqual(lower)
        expect(clamped).toBeLessThanOrEqual(upper)
        if (Number.isFinite(value)) {
          expect(clamped).toBe(Math.max(lower, Math.min(upper, value)))
        } else {
          expect(clamped).toBe(lower)
        }

        const temp = clampTemp(value)
        expect(temp).toBeGreaterThanOrEqual(0)
        expect(temp).toBeLessThanOrEqual(2)
        if (Number.isFinite(Number(value))) {
          expect(temp).toBe(Math.max(0, Math.min(2, Number(value))))
        } else {
          expect(temp).toBe(0.7)
        }
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('trimSlash 去除全部尾斜杠且幂等，isHttpBaseUrl 与定义严格等价', () => {
    fc.assert(
      fc.property(arbitraryTextArb, (input) => {
        const trimmed = trimSlash(input)
        expect(trimmed.endsWith('/')).toBe(false)
        expect(trimSlash(trimmed)).toBe(trimmed)

        const expected =
          String(input || '').trim().toLowerCase().startsWith('http://') ||
          String(input || '').trim().toLowerCase().startsWith('https://')
        expect(isHttpBaseUrl(input)).toBe(expected)
        expect(isHttpBaseUrl('  HTTP://example.com  ')).toBe(true)
        expect(isHttpBaseUrl('  https://example.com  ')).toBe(true)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('sseFeed 任意分片与整段送入口径一致且终态完全收敛', () => {
    fc.assert(
      fc.property(sseTextArb, fc.array(fc.nat({ max: 60 }), { maxLength: 16 }), (text, sizes) => {
        const chunks = splitTextWithSizes(text, sizes)
        expect(chunks.join('')).toBe(text)

        const whole = feedSseChunks([text])
        const chunked = feedSseChunks(chunks)

        expect(chunked.events).toEqual(whole.events)
        expect(chunked.done).toBe(whole.done)
        expect(chunked.state.done).toBe(whole.state.done)
        expect(chunked.state.buf).toBe(whole.state.buf)
        expect(chunked.state.finishReason).toBe(whole.state.finishReason)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('sseFeed 对 [DONE] 与 finish_reason 均能幂等收敛', () => {
    const doneState: any = { buf: '' }
    const events: any[] = []
    expect(sseFeed(doneState, 'data: {"choices":[{"delta":{"content":"hi"}}]}\r\n\r\ndata: [DONE]\r\n\r\n', (json) => events.push(json))).toBe(true)
    expect(events).toEqual([{ choices: [{ delta: { content: 'hi' } }] }])
    expect(doneState.done).toBe(true)
    expect(doneState.buf).toBe('')

    const finishState: any = { buf: '' }
    expect(sseFeed(finishState, 'data: {"choices":[{"finish_reason":"stop"}]}\n\n', null)).toBe(true)
    expect(finishState.done).toBe(true)
    expect(finishState.finishReason).toBe('stop')
    expect(sseFeed(finishState, '', null)).toBe(true)
  })
})
