import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  classifyTurnCompartment,
  evaluateCompartmentForPassiveRecall,
  inferMemoryMetadata,
} from '../src/confirmation-policy.ts'
import { memoryId } from '../src/durable.ts'
import {
  CANONICAL_TECH_SLOTS,
  WorkspaceManifestCache,
  evaluateSlotFirewall,
  extractSlotsFromText,
  formatActiveSlotProfileKey,
  resolveActiveSlotProfile,
} from '../src/slot-firewall.ts'
import type { MemoryRecord } from '../src/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'avenlo-r2-r4-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeRecord(overrides: Partial<MemoryRecord>): MemoryRecord {
  const id = overrides.id ?? memoryId('rec-1')
  return {
    id,
    factId: overrides.factId ?? id,
    category: overrides.category ?? 'user_fact',
    text: overrides.text ?? '默认测试记录',
    scope: overrides.scope ?? { kind: 'global' },
    source: overrides.source ?? {
      sessionId: SessionId('s-test'),
      seqs: [1],
      detail: 'test',
      nature: 'reported',
    },
    createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
    lastUsedAt: overrides.lastUsedAt ?? '2026-01-01T00:00:00.000Z',
    useCount: overrides.useCount ?? 0,
    status: overrides.status ?? 'active',
    approvedBy: overrides.approvedBy ?? 'direct',
    ...overrides,
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('Slot Recall Firewall (slot-firewall.ts)', () => {
  it('defines the 5 canonical technical stack slots', () => {
    expect(CANONICAL_TECH_SLOTS).toEqual([
      'language',
      'framework',
      'runtime',
      'database',
      'package_manager',
    ])
  })

  it('extracts normalized canonical slots while avoiding false positives', () => {
    const rich = extractSlotsFromText(
      '把 Next.js + TypeScript 后端服务配合 PostgreSQL、Node.js 和 pnpm 迁移到 Rust Axum + Tokio + Cargo',
      { mode: 'query' },
    )
    expect(rich.get('language')).toEqual(new Set(['typescript', 'rust']))
    expect(rich.get('framework')).toEqual(new Set(['nextjs', 'axum']))
    expect(rich.get('runtime')).toEqual(new Set(['node', 'tokio']))
    expect(rich.get('database')).toEqual(new Set(['postgresql']))
    expect(rich.get('package_manager')).toEqual(new Set(['pnpm', 'cargo']))

    // False-positive guards: "let's go", "https://...", "import './types.js'", "option c"
    const neutral = extractSlotsFromText("Let's go check https://example.com and import './types.js' for option c", {
      mode: 'record',
    })
    expect(neutral.size).toBe(0)

    // Explicit C context (including spaced "C 语言") & Go tech context
    const cAndGo = extractSlotsFromText('使用 gcc 编译 C 语言模块，并用 go mod 管理 Go 服务', { mode: 'record' })
    expect(cAndGo.get('language')).toEqual(new Set(['c', 'go']))
    expect(cAndGo.get('package_manager')).toEqual(new Set(['go-mod']))

    const spacedC = extractSlotsFromText('使用 C 语言编写底层模块', { mode: 'record' })
    expect(spacedC.get('language')).toEqual(new Set(['c']))

    const mixedC = extractSlotsFromText('C++ / C# / C 语言', { mode: 'query' })
    expect(mixedC.get('language')).toEqual(new Set(['cpp', 'csharp', 'c']))

    const cSharpOnly = extractSlotsFromText('使用 C# 语言特性', { mode: 'record' })
    expect(cSharpOnly.get('language')).toEqual(new Set(['csharp']))
  })

  it('handles negations and migrations safely in record mode', () => {
    const npmToPnpm = extractSlotsFromText('不要用 npm，统一使用 pnpm 作为包管理器', { mode: 'record' })
    expect(npmToPnpm.get('package_manager')).toEqual(new Set(['pnpm']))

    const avoidCpp = extractSlotsFromText('避免使用 C++ 裸指针，改用 Rust 所有权模型', { mode: 'record' })
    expect(avoidCpp.get('language')).toEqual(new Set(['rust']))

    const migrated = extractSlotsFromText('项目已从 Express 迁移到 Fastify，数据库从 MySQL 替换为 PostgreSQL', {
      mode: 'record',
    })
    expect(migrated.get('framework')).toEqual(new Set(['fastify']))
    expect(migrated.get('database')).toEqual(new Set(['postgresql']))

    // Positive subject before trailing negation must NOT be stripped
    const rustSafety = extractSlotsFromText('Rust 项目禁止使用 unwrap() 避免 panic', { mode: 'record' })
    expect(rustSafety.get('language')).toEqual(new Set(['rust']))
  })

  it('detects P1 workspace manifests, serves within TTL without re-statting, and re-validates mtimeMs past TTL', async () => {
    const dir = await makeTempDir('ws-manifest-')
    const cache = new WorkspaceManifestCache({ maxEntries: 2, ttlMs: 60_000 })

    // Graceful no-op when undefined or non-existent
    expect(cache.getSlots(undefined).size).toBe(0)
    expect(cache.getSlots(join(dir, 'missing')).size).toBe(0)

    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      packageManager: 'pnpm@11.0.0',
      dependencies: { react: '^19.0.0', fastify: '^5.0.0' },
      devDependencies: { typescript: '^6.0.0' },
    }), 'utf8')
    await writeFile(join(dir, 'tsconfig.json'), '{}', 'utf8')

    const s1 = cache.getSlots(dir, 1000)
    expect(s1.get('language')).toEqual(new Set(['typescript']))
    expect(s1.get('runtime')).toEqual(new Set(['node']))
    expect(s1.get('package_manager')).toEqual(new Set(['pnpm']))
    expect(s1.get('framework')).toEqual(new Set(['react', 'fastify']))

    // Adding Cargo.toml within ttlMs serves cached slots without re-statting; once ttlMs elapses, cache re-stats.
    await writeFile(join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8')
    const futureDir = new Date(Date.now() + 5000)
    await utimes(dir, futureDir, futureDir)
    const s2Cached = cache.getSlots(dir, 1001)
    expect(s2Cached.get('language')).toEqual(new Set(['typescript']))
    expect(s2Cached.get('package_manager')).toEqual(new Set(['pnpm']))
    const s2Refreshed = cache.getSlots(dir, 61_001)
    expect(s2Refreshed.get('language')).toEqual(new Set(['typescript', 'rust']))
    expect(s2Refreshed.get('package_manager')).toEqual(new Set(['pnpm', 'cargo']))

    // C++ vcpkg / conan / python / go / java manifests
    const cppDir = await makeTempDir('ws-cpp-')
    await writeFile(join(cppDir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)', 'utf8')
    await writeFile(join(cppDir, 'vcpkg.json'), '{"name":"cpp-app"}', 'utf8')
    await writeFile(join(cppDir, 'conanfile.txt'), '[requires]', 'utf8')
    const cppSlots = cache.getSlots(cppDir, 1000)
    expect(cppSlots.get('language')).toEqual(new Set(['cpp']))
    expect(cppSlots.get('package_manager')).toEqual(new Set(['vcpkg', 'conan']))

    const pyDir = await makeTempDir('ws-py-')
    await writeFile(join(pyDir, 'pyproject.toml'), '[project]\nname="py"', 'utf8')
    await writeFile(join(pyDir, 'uv.lock'), '', 'utf8')
    const pySlots = cache.getSlots(pyDir, 1000)
    expect(pySlots.get('language')).toEqual(new Set(['python']))
    expect(pySlots.get('package_manager')).toEqual(new Set(['uv']))

    // Modifying package.json in place busts pkgMtimeMs even if dir mtime stays identical
    const pkgPath = join(dir, 'package.json')
    await writeFile(pkgPath, JSON.stringify({
      name: 'demo',
      packageManager: 'bun@1.2.0',
      dependencies: { hono: '^4.0.0' },
    }), 'utf8')
    const futurePkg = new Date(Date.now() + 10_000)
    await utimes(pkgPath, futurePkg, futurePkg)
    const s3 = cache.getSlots(dir, 1002)
    expect(s3.get('runtime')).toEqual(new Set(['bun']))
    expect(s3.get('framework')).toEqual(new Set(['hono']))
  })

  it('enforces P0 > P1 > P2 > P3 priority and allows TS->Rust rewrite while blocking global C++', async () => {
    const wsRoot = await makeTempDir('ws-p0-p1-')
    await writeFile(join(wsRoot, 'Cargo.toml'), '[package]\nname="rewrite"\n', 'utf8')
    await writeFile(join(wsRoot, 'tsconfig.json'), '{}', 'utf8')

    const wsId = WorkspaceId('ws-rewrite')
    const p2DbRecord = makeRecord({
      id: memoryId('ws-db'),
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'decision',
      text: '本项目数据库统一使用 PostgreSQL',
    })
    const p2StaleLangRecord = makeRecord({
      id: memoryId('ws-py'),
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'decision',
      text: '早期原型脚本曾用 Python',
    })

    // Query: "把 TS 重写成 Rust" -> P0 locks TS + Rust, P1 provides cargo, P2 provides postgresql (cannot override P1 language)
    const profile = resolveActiveSlotProfile({
      query: '把 TS 代码重写成 Rust，请先给结论',
      workspaceRoot: wsRoot,
      workspaceRecords: [p2DbRecord, p2StaleLangRecord],
    })

    expect(profile.slots.get('language')?.source).toBe('P0_QUERY')
    expect(profile.slots.get('language')?.values).toEqual(new Set(['typescript', 'rust']))
    expect(profile.slots.get('package_manager')?.source).toBe('P1_MANIFEST')
    expect(profile.slots.get('package_manager')?.values).toEqual(new Set(['cargo']))
    expect(profile.slots.get('database')?.source).toBe('P2_WORKSPACE_MEMORY')
    expect(profile.slots.get('database')?.values).toEqual(new Set(['postgresql']))
    expect(formatActiveSlotProfileKey(profile)).toContain('language=P0_QUERY:rust,typescript')

    // Global C++ record -> SUPPRESSED
    const globalCpp = makeRecord({
      id: memoryId('g-cpp'),
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'convention',
      text: '全局 C++ 必须用 clang-format 格式化',
    })
    const cppDecision = evaluateSlotFirewall(globalCpp, profile)
    expect(cppDecision.action).toBe('suppress')
    if (cppDecision.action === 'suppress') {
      expect(cppDecision.slot).toBe('language')
      expect(cppDecision.conflictingValues).toEqual(['cpp'])
    }

    // Global spaced "C 语言" record -> SUPPRESSED when active language is TS/Rust
    const globalCLang = makeRecord({
      id: memoryId('g-c-lang'),
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'convention',
      text: '使用 C 语言编写底层模块时必须手动释放内存',
    })
    const cDecision = evaluateSlotFirewall(globalCLang, profile)
    expect(cDecision.action).toBe('suppress')
    if (cDecision.action === 'suppress') {
      expect(cDecision.slot).toBe('language')
      expect(cDecision.conflictingValues).toEqual(['c'])
    }

    // Global TS & Rust records -> ALLOWED
    const globalTs = makeRecord({
      id: memoryId('g-ts'),
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'convention',
      text: '全局 TS 严格模式必须关闭 any',
    })
    const globalRust = makeRecord({
      id: memoryId('g-rust'),
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'pitfall',
      text: 'Rust 异步任务里避免阻塞 tokio 线程',
    })
    expect(evaluateSlotFirewall(globalTs, profile)).toEqual({ action: 'allow', reason: 'slot-match' })
    expect(evaluateSlotFirewall(globalRust, profile)).toEqual({ action: 'allow', reason: 'slot-match' })

    // Global feedback is NEVER suppressed even if it mentions C++
    const globalFeedback = makeRecord({
      id: memoryId('g-fb'),
      scope: { kind: 'global' },
      domain: 'daily',
      kind: 'feedback',
      text: '全局协作 feedback：哪怕写 C++ 也先给结论再展开细节',
    })
    expect(evaluateSlotFirewall(globalFeedback, profile)).toEqual({ action: 'allow', reason: 'feedback-exempt' })

    // Explicit comparison mention allows the compared language
    const compareProfile = resolveActiveSlotProfile({
      query: '对比 Rust 和 C++ 的内存模型差异',
      workspaceRoot: wsRoot,
    })
    expect(evaluateSlotFirewall(globalCpp, compareProfile).action).toBe('allow')

    // Negation-safe record ("不要用 npm，用 pnpm") matches pnpm workspace
    const pnpmWs = await makeTempDir('ws-pnpm-')
    await writeFile(join(pnpmWs, 'package.json'), JSON.stringify({ packageManager: 'pnpm@11.0.0' }), 'utf8')
    const pnpmProfile = resolveActiveSlotProfile({ workspaceRoot: pnpmWs })
    const negatedNpmRecord = makeRecord({
      id: memoryId('g-pnpm'),
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'convention',
      text: '不要用 npm，统一使用 pnpm 管理依赖',
    })
    expect(evaluateSlotFirewall(negatedNpmRecord, pnpmProfile)).toEqual({ action: 'allow', reason: 'slot-match' })
  })

  it('respects non-global scopes, unslotted records, and unlocked slot dimensions', async () => {
    const wsRoot = await makeTempDir('ws-rust-only-')
    await mkdir(wsRoot, { recursive: true })
    await writeFile(join(wsRoot, 'Cargo.toml'), '[package]\nname="app"\n', 'utf8')
    const profile = resolveActiveSlotProfile({ workspaceRoot: wsRoot })

    const wsScopedCpp = makeRecord({
      id: memoryId('ws-cpp'),
      scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-other') },
      text: 'C++ FFI 绑定规范',
    })
    expect(evaluateSlotFirewall(wsScopedCpp, profile)).toEqual({ action: 'allow', reason: 'non-global-scope' })

    const unslotted = makeRecord({
      id: memoryId('g-plain'),
      scope: { kind: 'global' },
      text: '提交前确保工作区没有遗留调试日志',
    })
    expect(evaluateSlotFirewall(unslotted, profile)).toEqual({ action: 'allow', reason: 'no-slot-on-record' })

    const unlockedDb = makeRecord({
      id: memoryId('g-redis'),
      scope: { kind: 'global' },
      text: 'Redis 连接池注意开启 idle timeout',
    })
    expect(evaluateSlotFirewall(unlockedDb, profile)).toEqual({ action: 'allow', reason: 'no-active-lock' })

    // Scoped project feedback concession bypass hardening:
    // Blocks unrelated global feedback with concession cue ("even if testing, always use npm") in Rust workspace
    const unrelatedConcessionFb = makeRecord({
      id: memoryId('g-fb-unrelated-npm'),
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'feedback',
      text: 'even if testing, always use npm',
    })
    const blockedFb = evaluateSlotFirewall(unrelatedConcessionFb, profile)
    expect(blockedFb.action).toBe('suppress')
    if (blockedFb.action === 'suppress') {
      expect(blockedFb.slot).toBe('package_manager')
      expect(blockedFb.activeValues).toEqual(['cargo'])
      expect(blockedFb.conflictingValues).toEqual(['npm'])
    }

    // Allows concession feedback that explicitly references the active Rust stack
    const rustFfiConcessionFb = makeRecord({
      id: memoryId('g-fb-rust-cpp-ffi'),
      scope: { kind: 'global' },
      domain: 'project',
      kind: 'feedback',
      text: '哪怕在 Rust 项目中也要保留 C++ FFI 边界内存校验',
    })
    expect(evaluateSlotFirewall(rustFfiConcessionFb, profile)).toEqual({
      action: 'allow',
      reason: 'feedback-exempt',
    })
  })
})

describe('Dual-Compartment Classifier (confirmation-policy.ts)', () => {
  it('classifies technical, study, and relational turns deterministically', () => {
    expect(classifyTurnCompartment('帮我查一下 pnpm 包管理器依赖冲突报错')).toBe('technical')
    expect(classifyTurnCompartment('写代码好累，帮我修这个 Rust 报错')).toBe('technical')
    expect(classifyTurnCompartment('检查 packages/avenlo/memory/src/store.ts 的编译错误')).toBe('technical')

    expect(classifyTurnCompartment('微积分错题复习：帮我抽查一下分部积分薄弱点')).toBe('study')
    expect(classifyTurnCompartment('数据库原理期末考试怎么复习')).toBe('study')

    expect(classifyTurnCompartment('今天好累，晚安', { hasWorkspace: true })).toBe('relational')
    expect(classifyTurnCompartment('周末一起去喝咖啡聊天吧', { hasWorkspace: true })).toBe('relational')

    // Neutral fallback depends on workspace presence
    expect(classifyTurnCompartment('你好', { hasWorkspace: true })).toBe('technical')
    expect(classifyTurnCompartment('你好', { hasWorkspace: false })).toBe('relational')
  })

  it('evaluates feedback BEFORE daily domain and enforces passive recall compartment isolation with entity bypass', () => {
    const inferredFeedback = inferMemoryMetadata({
      text: '回答时直接给结论，不要太啰嗦',
      category: 'user_fact',
      scopeKind: 'global',
    })
    expect(inferredFeedback.domain).toBe('daily')
    expect(inferredFeedback.kind).toBe('feedback')

    const styleFeedback = makeRecord({
      id: memoryId('fb-style'),
      domain: inferredFeedback.domain,
      kind: inferredFeedback.kind,
      ...(inferredFeedback.contextCondition === undefined
        ? {}
        : { contextCondition: inferredFeedback.contextCondition }),
      text: '回答时直接给结论，不要太啰嗦',
    })
    const codingToolFeedback = makeRecord({
      id: memoryId('fb-coding'),
      domain: 'daily',
      kind: 'feedback',
      contextCondition: 'coding',
      text: '提 PR 和用命令行重构前先跑完整测试',
    })
    const studyFeedback = makeRecord({
      id: memoryId('fb-study'),
      domain: 'daily',
      kind: 'feedback',
      contextCondition: 'study',
      text: '讲题时先给提示，别直接给完整答案',
    })
    const dailyCoffee = makeRecord({
      id: memoryId('daily-coffee'),
      domain: 'daily',
      kind: 'profile',
      text: '我每天早上喝一杯无糖黑咖啡',
    })
    const dailyRecent = makeRecord({
      id: memoryId('daily-recent'),
      domain: 'daily',
      kind: 'life',
      text: '我最近喜欢周末去植物园散步',
    })
    const fictionalRoleplay = makeRecord({
      id: memoryId('fictional-1'),
      domain: 'daily',
      kind: 'life',
      text: '在魔法学院角色扮演里我有一只猫头鹰',
      source: { sessionId: SessionId('s-role'), seqs: [1], detail: 'roleplay', nature: 'fictional' },
    })
    const wsPitfall = makeRecord({
      id: memoryId('ws-pitfall'),
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-1') },
      text: 'packages/auth/login.ts 存在空指针鉴权边界坑',
    })
    const studyMistake = makeRecord({
      id: memoryId('study-mistake'),
      domain: 'study',
      kind: 'mistake',
      topic: '高数与微积分',
      text: '定积分换元法经常忘记同步变换上下限',
    })

    // Technical compartment
    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: styleFeedback,
      query: '帮我修这个 Rust 报错',
      queryEntities: new Set(['tech:rust']),
    })).toEqual({ eligible: true, multiplier: 1.25 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: studyFeedback,
      query: '帮我修这个 Rust 报错',
      queryEntities: new Set(['tech:rust']),
    })).toEqual({ eligible: false, multiplier: 1 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: wsPitfall,
      query: '帮我修这个 Rust 报错',
      queryEntities: new Set(['tech:rust']),
    })).toEqual({ eligible: true, multiplier: 1.25 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: dailyCoffee,
      query: '帮我修这个 Rust 报错',
      queryEntities: new Set(['tech:rust']),
    })).toEqual({ eligible: false, multiplier: 1 })

    // Generic temporal/request words ("最近", "帮我", "请问", "help") must NOT trigger false entity bypass
    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: dailyRecent,
      query: '最近这个 Rust 报错怎么修',
      queryEntities: new Set(['tech:rust']),
    })).toEqual({ eligible: false, multiplier: 1 })

    const dailyRequestFiller = makeRecord({
      id: memoryId('daily-filler'),
      domain: 'daily',
      kind: 'life',
      text: '周末一起逛超市帮我买牛奶，请问记得带伞并 please help remind me',
    })
    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: dailyRequestFiller,
      query: '帮我修这个 Rust 报错，请问怎么 help check please remind',
      queryEntities: new Set(['tech:rust']),
    })).toEqual({ eligible: false, multiplier: 1 })

    // Direct exact-entity bypass ("咖啡") allows dailyCoffee even in technical compartment
    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'technical',
      record: dailyCoffee,
      query: '我写代码困了，点什么咖啡好',
      queryEntities: new Set(),
    })).toEqual({ eligible: true, multiplier: 1.0 })

    // Relational compartment
    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'relational',
      record: styleFeedback,
      query: '今天好累，陪我聊聊',
      queryEntities: new Set(),
    })).toEqual({ eligible: true, multiplier: 1.25 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'relational',
      record: codingToolFeedback,
      query: '今天好累，陪我聊聊',
      queryEntities: new Set(),
    })).toEqual({ eligible: false, multiplier: 1 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'relational',
      record: dailyCoffee,
      query: '今天好累，陪我聊聊',
      queryEntities: new Set(),
    })).toEqual({ eligible: true, multiplier: 1.3 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'relational',
      record: fictionalRoleplay,
      query: '今天好累，陪我聊聊',
      queryEntities: new Set(),
    })).toEqual({ eligible: false, multiplier: 1 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'relational',
      record: wsPitfall,
      query: '今天好累，陪我聊聊',
      queryEntities: new Set(),
    })).toEqual({ eligible: false, multiplier: 1 })

    // Direct entity bypass ("login.ts") allows workspace pitfall when explicitly discussed
    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'relational',
      record: wsPitfall,
      query: '我想聊聊 login.ts 那个模块让人头疼的事',
      queryEntities: new Set(),
    })).toEqual({ eligible: true, multiplier: 1.0 })

    // Study compartment
    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'study',
      record: studyMistake,
      query: '帮我复习高数错题',
      queryEntities: new Set(),
    })).toEqual({ eligible: true, multiplier: 1.3 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'study',
      record: studyFeedback,
      query: '帮我复习高数错题',
      queryEntities: new Set(),
    })).toEqual({ eligible: true, multiplier: 1.3 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'study',
      record: codingToolFeedback,
      query: '帮我复习高数错题',
      queryEntities: new Set(),
    })).toEqual({ eligible: false, multiplier: 1 })

    expect(evaluateCompartmentForPassiveRecall({
      compartment: 'study',
      record: wsPitfall,
      query: '帮我复习高数错题',
      queryEntities: new Set(),
    })).toEqual({ eligible: false, multiplier: 1 })
  })
})
