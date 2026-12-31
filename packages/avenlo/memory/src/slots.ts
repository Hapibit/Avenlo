/**
 * 0-Token 确定性互斥槽位抽取、中英双语事实槽位归一化、技术别名规范化与规范实体键抽取（唯一真相源）。
 * 纯无环叶子模块：仅依赖 `./confirmation-policy.ts`（纯类型依赖 `./types.ts`）。
 */
import { isStudyMemoryText } from './confirmation-policy.ts'

/** 核心安全过敏原最小规范表（过敏为可叠加生命安全事实，仅按单一规范过敏原分槽）。 */
export const CANONICAL_ALLERGEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['peanut', /(?:花生|\bpeanuts?\b)/iu],
  ['penicillin', /(?:青霉素|\bpenicillin\b)/iu],
  ['nut', /(?:坚果|\b(?:tree\s+)?nuts?\b)/iu],
  ['seafood', /(?:海鲜|\bseafood\b)/iu],
  ['milk', /(?:牛奶|乳糖|\b(?:milk|dairy|lactose)\b)/iu],
  ['egg', /(?:鸡蛋|\beggs?\b)/iu],
]

/** 常见技术缩写到规范全称的统一别名表（供 A-MAC 准入与实体抽取共用）。 */
export const TECH_ALIAS_NORMALIZATION: Readonly<Record<string, string>> = {
  ts: 'typescript',
  js: 'javascript',
  py: 'python',
  k8s: 'kubernetes',
  pg: 'postgresql',
  postgres: 'postgresql',
  nodejs: 'node',
  'node.js': 'node',
  nextjs: 'next',
  'next.js': 'next',
}

/**
 * 将技术词元或带命名空间前缀的实体键（如 `tech:pg`）归一化为规范技术全称。
 * @param token - 小写技术词元或 `prefix:token` 实体键。
 * @returns 归一化后的规范技术词元。
 */
export function normalizeTechToken(token: string): string {
  const direct = TECH_ALIAS_NORMALIZATION[token]
  if (direct !== undefined) return direct
  const colonIdx = token.indexOf(':')
  if (colonIdx > 0) {
    const mapped = TECH_ALIAS_NORMALIZATION[token.slice(colonIdx + 1)]
    if (mapped !== undefined) return `${token.slice(0, colonIdx + 1)}${mapped}`
  }
  return token
}

const WS_RUN_RE = /\s+/gu

function isAsciiWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || code === 95
}

function isTechIdentCode(code: number): boolean {
  return isAsciiWordCode(code) || code === 45
}

function hasBoundedAscii(
  lowerText: string,
  term: string,
  mode: 'word' | 'tech' = 'word',
): boolean {
  const isBoundary = mode === 'tech' ? isTechIdentCode : isAsciiWordCode
  let pos = 0
  while (pos <= lowerText.length - term.length) {
    const idx = lowerText.indexOf(term, pos)
    if (idx < 0) return false
    const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
    const afterIdx = idx + term.length
    const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
    if ((before === -1 || !isBoundary(before)) && (after === -1 || !isBoundary(after))) return true
    pos = idx + 1
  }
  return false
}

function includesAny(text: string, items: readonly string[]): boolean {
  return items.some(item => text.includes(item))
}

function hasAnyBoundedAscii(lowerText: string, terms: readonly string[], mode: 'word' | 'tech' = 'word'): boolean {
  return terms.some(term => hasBoundedAscii(lowerText, term, mode))
}

function hasTechVerbTarget(
  collapsedLower: string,
  zhVerbs: readonly string[],
  enVerbs: readonly string[],
  targets: readonly string[],
): boolean {
  for (const verb of zhVerbs) {
    let pos = collapsedLower.indexOf(verb)
    while (pos >= 0) {
      let start = pos + verb.length
      if (collapsedLower[start] === ' ') start += 1
      for (const target of targets) {
        if (!collapsedLower.startsWith(target, start)) continue
        const after = collapsedLower.charCodeAt(start + target.length)
        if (Number.isNaN(after) || !isTechIdentCode(after)) return true
      }
      pos = collapsedLower.indexOf(verb, pos + 1)
    }
  }
  for (const verb of enVerbs) {
    let pos = collapsedLower.indexOf(verb)
    while (pos >= 0) {
      const before = pos > 0 ? collapsedLower.charCodeAt(pos - 1) : -1
      if (before === -1 || !isAsciiWordCode(before)) {
        let start = pos + verb.length
        if (collapsedLower[start] === ' ') {
          start += 1
          for (const target of targets) {
            if (!collapsedLower.startsWith(target, start)) continue
            const after = collapsedLower.charCodeAt(start + target.length)
            if (Number.isNaN(after) || !isTechIdentCode(after)) return true
          }
        }
      }
      pos = collapsedLower.indexOf(verb, pos + 1)
    }
  }
  return false
}

function hasFromTargetMigration(
  collapsedLower: string,
  targets: readonly string[],
  pivots: readonly string[],
): boolean {
  let pos = collapsedLower.indexOf('从')
  while (pos >= 0) {
    let start = pos + 1
    if (collapsedLower[start] === ' ') start += 1
    for (const target of targets) {
      if (!collapsedLower.startsWith(target, start)) continue
      let afterIdx = start + target.length
      const afterCode = collapsedLower.charCodeAt(afterIdx)
      if (!Number.isNaN(afterCode) && isTechIdentCode(afterCode)) continue
      if (collapsedLower[afterIdx] === ' ') afterIdx += 1
      if (pivots.some(pivot => collapsedLower.startsWith(pivot, afterIdx))) return true
    }
    pos = collapsedLower.indexOf('从', pos + 1)
  }
  return false
}

const SLOT_TROUBLESHOOTING_ZH = [
  '踩坑', '有个坑', '的坑', '大坑', '深坑', '排障', '报错', '异常', '失败', '警告',
  '问题排查', '修复了', '会导致', '引发', '崩溃', '被占用', '死锁', '兼容性', '锁库',
] as const
const SLOT_TROUBLESHOOTING_EN = ['bug', 'oom'] as const

function isTroubleshootingText(lowerNorm: string): boolean {
  return includesAny(lowerNorm, SLOT_TROUBLESHOOTING_ZH) || hasAnyBoundedAscii(lowerNorm, SLOT_TROUBLESHOOTING_EN)
}

const NEG_SLOT_DIRECT_ZH = ['禁止', '严禁', '切勿', '切忌', '勿用', '禁用', '停用', '弃用', '不能暴露', '禁公网'] as const
const NEG_SLOT_PREFIX_ZH = ['避免', '不要', '别', '不能', '不再', '暂不', '不建议', '不推荐'] as const
const NEG_SLOT_MODS_ZH = ['继续', '直接', '随便', '轻易', '再'] as const
const NEG_SLOT_VERBS_ZH = ['使用', '采用', '改用', '改为', '监听', '开放', '暴露', '用', '选'] as const
const NEG_SLOT_EN_HEADS = ['do not', "don't", 'never', 'avoid', 'stop', 'forbid', 'ban', 'no longer'] as const
const NEG_SLOT_EN_VERBS = ['use', 'using', 'adopt', 'switch to'] as const

function isNegatedSlotClause(clause: string): boolean {
  if (includesAny(clause, NEG_SLOT_DIRECT_ZH)) return true
  for (const prefix of NEG_SLOT_PREFIX_ZH) {
    let pos = clause.indexOf(prefix)
    while (pos >= 0) {
      let rest = clause.slice(pos + prefix.length)
      for (const mod of NEG_SLOT_MODS_ZH) {
        if (rest.startsWith(mod)) { rest = rest.slice(mod.length); break }
      }
      if (NEG_SLOT_VERBS_ZH.some(verb => rest.startsWith(verb))) return true
      pos = clause.indexOf(prefix, pos + 1)
    }
  }
  const collapsed = clause.replace(WS_RUN_RE, ' ')
  for (const head of NEG_SLOT_EN_HEADS) {
    let pos = collapsed.indexOf(head)
    while (pos >= 0) {
      const before = pos > 0 ? collapsed.charCodeAt(pos - 1) : -1
      const afterHead = pos + head.length
      if ((before === -1 || !isAsciiWordCode(before)) && collapsed[afterHead] === ' ') {
        const rest = collapsed.slice(afterHead + 1)
        for (const verb of NEG_SLOT_EN_VERBS) {
          if (!rest.startsWith(verb)) continue
          const afterVerb = rest.charCodeAt(verb.length)
          if (Number.isNaN(afterVerb) || !isAsciiWordCode(afterVerb)) return true
        }
      }
      pos = collapsed.indexOf(head, pos + 1)
    }
  }
  return false
}

const CLAUSE_SPLIT_RE = /[，,。；;！!？?\n]+/u
const ZH_PIVOT_RE = /(?:转?而(?:是)?\s*((?:统一|正式)?(?:改用|改为|换用|换成|迁移到)[\s\S]+))$/iu
const EN_PIVOT_RE = /\b(?:instead\s+(?:use|using|switch(?:ed)?\s+to)|use\s+[\s\S]+?\s+instead)\b[\s\S]*/iu

function stripNegatedSlotClauses(norm: string): string {
  const kept: string[] = []
  for (const rawClause of norm.split(CLAUSE_SPLIT_RE)) {
    const clause = rawClause.trim()
    if (clause.length === 0) continue
    if (!isNegatedSlotClause(clause)) {
      kept.push(clause)
      continue
    }
    // 仅在显式转折“而/而是/转而 + 改为/改用/换用/迁移到”或英文 “instead use/switch to” 时保留后半句正面选型。
    const zhPivot = ZH_PIVOT_RE.exec(clause)
    if (zhPivot?.[1] !== undefined && !isNegatedSlotClause(zhPivot[1])) {
      kept.push(zhPivot[1].trim())
      continue
    }
    const enPivot = EN_PIVOT_RE.exec(clause)
    if (enPivot?.[0] !== undefined && !isNegatedSlotClause(enPivot[0])) {
      kept.push(enPivot[0].trim())
    }
  }
  return kept.join('，')
}

const PKG_TARGETS = ['pnpm', 'npm', 'yarn', 'bun'] as const
const PKG_ZH_VERBS = ['迁移到', '切换到', '使用', '采用', '换成', '用'] as const
const PKG_EN_VERBS = ['switched to', 'switch to', 'migrated to', 'migrate to', 'defaults to', 'default to', 'prefers', 'prefer', 'uses', 'using', 'use'] as const
const DB_TARGETS = ['postgresql', 'postgres', 'mysql', 'mariadb', 'sqlite', 'mongodb', 'duckdb'] as const
const DB_ZH_PHRASES = ['数据库选型', '数据库用', '数据库改为', '数据库改用', '数据库换用', '数据库是', '数据库为'] as const
const DB_EN_PHRASES = ['database is', 'database use', 'database uses', 'database switched to', 'database migrated to'] as const
const DB_ZH_VERBS = ['迁移到', '使用', '采用', '改用'] as const
const DB_EN_VERBS = ['adopted', 'adopt', 'switched to', 'switch to', 'migrated to', 'migrate to', 'prefers', 'prefer', 'uses', 'using', 'use'] as const
const EDITOR_TARGETS = ['neovim', 'nvim', 'vim', 'vs code', 'vscode', 'cursor', 'zed', 'emacs', 'intellij', 'webstorm', 'helix', 'sublime'] as const
const EDITOR_ZH_VERBS = ['使用', '改用', '换用', '偏爱', '首选', '用'] as const
const EDITOR_EN_VERBS = ['switched to', 'switch to', 'editing with', 'edit with', 'prefers', 'prefer', 'uses', 'using', 'use'] as const
const LANG_TARGETS = ['typescript', 'javascript', 'python', 'rust', 'golang', 'go', 'java', 'kotlin', 'swift', 'c++'] as const
const LANG_ZH_MODS = ['主要', '默认', '统一', '首选', '改用', '改写', '偏好'] as const
const LANG_ZH_VERBS = ['使用', '用', '写'] as const
const LANG_EN_VERBS = ['code primarily in', 'codes primarily in', 'write primarily in', 'writes primarily in', 'program primarily in', 'programs primarily in', 'code mainly in', 'codes mainly in', 'write mainly in', 'writes mainly in', 'program mainly in', 'programs mainly in', 'code in', 'codes in', 'write in', 'writes in', 'program in', 'programs in'] as const
const SPOKEN_LANG_ZH_PHRASES = [
  '母语语言', '回复语言', '回答语言', '交流语言', '沟通语言',
  '用中文回复', '用中文回答', '用中文交流', '用英文回复', '用英文回答', '用英文交流',
  '用英语回复', '用英语回答', '用英语交流', '用日语回复', '用日语回答', '用日语交流',
  '使用中文回复', '使用中文回答', '使用中文交流', '使用英文回复', '使用英文回答', '使用英文交流',
  '使用英语回复', '使用英语回答', '使用英语交流', '使用日语回复', '使用日语回答', '使用日语交流',
] as const
const SPOKEN_LANG_EN_PHRASES = [
  'native language', 'spoken language', 'reply language', 'response language',
  'reply in chinese', 'reply in english', 'reply in japanese',
  'respond in chinese', 'respond in english', 'respond in japanese',
  'answer in chinese', 'answer in english', 'answer in japanese',
] as const
const ALLERGY_ZH_PHRASES = ['过敏', '忌口', '过敏原', '不能吃'] as const
const ALLERGY_EN_WORDS = ['allergy', 'allergic', 'allergies', 'intolerant', 'intolerance'] as const
const ALLERGY_EN_PHRASES = ['cannot eat', "can't eat", 'dietary restriction'] as const
const TIMEZONE_ZH_PHRASES = ['时区', '北京时间', '太平洋时间', '美东时间', '东京时间'] as const
const TIMEZONE_EN_WORDS = ['timezone', 'tz', 'pst', 'pdt', 'est', 'edt', 'cst', 'cet', 'jst'] as const
const TIMEZONE_STRUCTURAL_RE = /\b(?:(?:utc|gmt)[+-]\d{1,2}|(?:asia|america|europe|pacific|australia)\/[a-z_]+)\b/iu
const NON_GEO_EN_WORDS = [
  'config', 'configuration', 'file', 'repo', 'repository', 'code', 'codebase', 'server', 'service',
  'package', 'test', 'vitest', 'jest', 'github', 'gitlab', 'docker', 'pnpm', 'npm', 'yarn', 'bun', 'aws', 'gcp', 'azure',
] as const
const NON_GEO_ZH_PHRASES = ['仓库', '项目', '代码', '文件', '配置', '服务'] as const
const NON_GEO_PATH_PREFIXES = ['src/', 'packages/', 'apps/', 'config/'] as const
const NON_GEO_LEAD_CHARS = new Set([' ', '\t', '\r', '\n', '"', "'", '`', '('])
const CONSTANT_RESIDENCE_BLOCKS = ['核心', '全局', '偏好', '记忆', '规则', '配置'] as const
const EN_RESIDENCE_SUBJECTS = ["i'm", 'i am', 'i', 'user', 'we'] as const
const EN_RESIDENCE_VERBS = ['live in', 'live at', 'lives in', 'lives at', 'living in', 'living at', 'reside in', 'reside at', 'resides in', 'resides at'] as const
const HTTP_PORT_PROTOCOLS = ['http', 'https', 'ssh', 'ftp', 'smtp', 'dns'] as const
const PORT_DB_ZH = ['数据库', 'mysql', 'mariadb', 'mongodb'] as const
const PORT_DB_EN = ['postgres', 'postgresql', 'pg'] as const
const PORT_FRONTEND_ZH = ['前端', 'web端', 'web 端', 'client', 'vite', 'next.js', 'nextjs', 'nuxt', 'dev server', '预览'] as const
const PORT_BACKEND_ZH = ['后端', 'backend', 'gateway', '网关'] as const
const PORT_DEFAULT_ZH = ['默认开发端口', '默认服务端口', '默认端口', '项目默认端口', '项目端口', '开发服务端口', '本地开发端口'] as const
const BUILD_TOOL_TARGETS = ['vite', 'webpack', 'tsdown', 'esbuild', 'turbopack', 'rspack', 'rollup'] as const
const ORM_TARGETS = ['drizzle', 'prisma', 'typeorm', 'sequelize', 'sqlalchemy', 'mybatis'] as const
const FRONTEND_TARGETS = ['next.js', 'nextjs', 'nuxt', 'remix', 'sveltekit', 'astro'] as const
const FRONTEND_FROM_TARGETS = ['react', 'vue', 'angular', 'next.js', 'nextjs', 'nuxt'] as const
const BACKEND_TARGETS = ['express', 'fastify', 'hono', 'nestjs', 'koa', 'spring boot', 'springboot', 'fastapi', 'flask', 'django', 'gin'] as const
const BACKEND_FROM_TARGETS = ['express', 'fastify', 'koa', 'flask', 'django', 'gin'] as const
const E2E_TARGETS = ['playwright', 'cypress'] as const
const UNIT_TARGETS = ['vitest', 'jest', 'pytest', 'junit'] as const
const MIGRATION_PIVOTS = ['换到', '迁移到', '改为', '改用'] as const

function matchesPkgManagerRule(collapsedLower: string): boolean {
  if (collapsedLower.includes('包管理器') || collapsedLower.includes('package manager')) return true
  return hasTechVerbTarget(collapsedLower, PKG_ZH_VERBS, PKG_EN_VERBS, PKG_TARGETS)
}

function matchesDatabaseRule(collapsedLower: string): boolean {
  if (includesAny(collapsedLower, DB_ZH_PHRASES) || includesAny(collapsedLower, DB_EN_PHRASES)) return true
  return hasTechVerbTarget(collapsedLower, DB_ZH_VERBS, DB_EN_VERBS, DB_TARGETS)
}

function matchesEditorRule(collapsedLower: string): boolean {
  if (collapsedLower.includes('编辑器') || hasBoundedAscii(collapsedLower, 'editor') || hasBoundedAscii(collapsedLower, 'ide')) return true
  return hasTechVerbTarget(collapsedLower, EDITOR_ZH_VERBS, EDITOR_EN_VERBS, EDITOR_TARGETS)
}

function matchesProgLangRule(collapsedLower: string): boolean {
  if (collapsedLower.includes('编程语言') || collapsedLower.includes('primary language') || collapsedLower.includes('preferred language')
    || collapsedLower.includes('default language') || collapsedLower.includes('main language')
    || collapsedLower.includes('primary programming language') || collapsedLower.includes('preferred programming language')
    || collapsedLower.includes('default programming language') || collapsedLower.includes('main programming language')) return true
  for (const mod of LANG_ZH_MODS) {
    for (const verb of LANG_ZH_VERBS) {
      if (hasTechVerbTarget(collapsedLower, [`${mod}${verb}`], [], LANG_TARGETS)) return true
    }
  }
  return hasTechVerbTarget(collapsedLower, [], LANG_EN_VERBS, LANG_TARGETS)
}

function matchesAllergyRule(collapsedLower: string): boolean {
  return includesAny(collapsedLower, ALLERGY_ZH_PHRASES)
    || hasAnyBoundedAscii(collapsedLower, ALLERGY_EN_WORDS)
    || hasAnyBoundedAscii(collapsedLower, ALLERGY_EN_PHRASES)
}

function extractCanonicalAllergySlot(norm: string): string | undefined {
  let matched: string | undefined
  for (const [canonical, pattern] of CANONICAL_ALLERGEN_PATTERNS) {
    if (!pattern.test(norm)) continue
    if (matched !== undefined && matched !== canonical) return undefined
    matched = canonical
  }
  return matched === undefined ? undefined : `user::allergy:${matched}`
}

function hasNonGeoContext(collapsedLower: string): boolean {
  if (hasAnyBoundedAscii(collapsedLower, NON_GEO_EN_WORDS) || includesAny(collapsedLower, NON_GEO_ZH_PHRASES)) return true
  for (const prefix of NON_GEO_PATH_PREFIXES) {
    let pos = collapsedLower.indexOf(prefix)
    while (pos >= 0) {
      if (pos === 0 || NON_GEO_LEAD_CHARS.has(collapsedLower[pos - 1] ?? '')) return true
      pos = collapsedLower.indexOf(prefix, pos + 1)
    }
  }
  for (const verb of ['迁移到', '迁往到', '迁到'] as const) {
    let pos = collapsedLower.indexOf(verb)
    while (pos >= 0) {
      let idx = pos + verb.length
      if (collapsedLower[idx] === ' ') idx += 1
      const ch = collapsedLower.charCodeAt(idx)
      if (!Number.isNaN(ch) && (isTechIdentCode(ch) || ch === 46)) return true
      pos = collapsedLower.indexOf(verb, pos + 1)
    }
  }
  return false
}

function hasConstantResidenceWord(text: string): boolean {
  let pos = text.indexOf('常驻')
  while (pos >= 0) {
    const rest = text.slice(pos + 2)
    if (!CONSTANT_RESIDENCE_BLOCKS.some(block => rest.startsWith(block))) return true
    pos = text.indexOf('常驻', pos + 1)
  }
  return false
}

function hasExplicitEnResidence(collapsedLower: string): boolean {
  if (collapsedLower.includes('my city is') || collapsedLower.includes('my hometown is')) return true
  for (const subj of EN_RESIDENCE_SUBJECTS) {
    let pos = collapsedLower.indexOf(subj)
    while (pos >= 0) {
      const before = pos > 0 ? collapsedLower.charCodeAt(pos - 1) : -1
      if ((before === -1 || !isAsciiWordCode(before)) && collapsedLower[pos + subj.length] === ' ') {
        let rest = collapsedLower.slice(pos + subj.length + 1)
        if (rest.startsWith('currently ')) rest = rest.slice(10)
        else if (rest.startsWith('now ')) rest = rest.slice(4)
        if (EN_RESIDENCE_VERBS.some((verb) => {
          if (!rest.startsWith(verb)) return false
          const after = rest.charCodeAt(verb.length)
          return Number.isNaN(after) || !isAsciiWordCode(after)
        })) return true
      }
      pos = collapsedLower.indexOf(subj, pos + 1)
    }
  }
  return false
}

function isGeographicLocationFact(positiveNorm: string): boolean {
  const collapsed = positiveNorm.replace(WS_RUN_RE, ' ')
  if (hasExplicitEnResidence(collapsed)) return true
  if (includesAny(collapsed, ['我住在', '用户住在', '本人住在', '目前住在', '现在住在', '居住在', '居住', '定居', '老家在'])) {
    return true
  }
  let pos = collapsed.indexOf('住在')
  while (pos >= 0) {
    if (pos === 0 || '，,。；; \t\r\n'.includes(collapsed[pos - 1] ?? '')) return true
    pos = collapsed.indexOf('住在', pos + 1)
  }
  if (hasNonGeoContext(collapsed)) return false
  return includesAny(collapsed, ['搬去', '搬到']) || hasConstantResidenceWord(collapsed)
}

function hasServiceNounNotPort(text: string): boolean {
  let pos = text.indexOf('服务端')
  while (pos >= 0) {
    if (text[pos + 3] !== '口') return true
    pos = text.indexOf('服务端', pos + 1)
  }
  return false
}

function classifyPortContext(context: string, includeServerWord: boolean): string | undefined {
  if (includesAny(context, PORT_DB_ZH) || hasAnyBoundedAscii(context, PORT_DB_EN)) return 'project:port:database'
  if (includesAny(context, ['redis', 'memcached', '缓存'])) return 'project:port:redis'
  if (!includeServerWord && (includesAny(context, PORT_BACKEND_ZH) || hasBoundedAscii(context, 'api') || hasServiceNounNotPort(context))) {
    return 'project:port:backend'
  }
  if (includesAny(context, PORT_FRONTEND_ZH)) return 'project:port:frontend'
  if (includeServerWord && (includesAny(context, PORT_BACKEND_ZH) || hasBoundedAscii(context, 'api') || context.includes('server') || hasServiceNounNotPort(context))) {
    return 'project:port:backend'
  }
  return undefined
}

function hasHttpProtocolPortNote(norm: string): boolean {
  const portIdx = Math.max(norm.lastIndexOf('端口'), norm.lastIndexOf('port'))
  if (portIdx < 0) return false
  const beforePort = norm.slice(0, portIdx)
  return hasAnyBoundedAscii(beforePort, HTTP_PORT_PROTOCOLS)
}

function hasBuildToolSelection(collapsedLower: string): boolean {
  if (includesAny(collapsedLower, ['构建工具', '打包工具', 'bundler'])) return true
  if (hasTechVerbTarget(collapsedLower, ['改用'], [], BUILD_TOOL_TARGETS)) return true
  for (const tool of BUILD_TOOL_TARGETS) {
    for (const lead of [`用${tool}`, `用 ${tool}`]) {
      let pos = collapsedLower.indexOf(lead)
      while (pos >= 0) {
        let rest = collapsedLower.slice(pos + lead.length)
        if (rest.startsWith(' ')) rest = rest.slice(1)
        if (rest.startsWith('构建') || rest.startsWith('打包')) return true
        pos = collapsedLower.indexOf(lead, pos + 1)
      }
    }
  }
  return false
}

const BILINGUAL_JS_RUNTIME_RE = new RegExp([
  String.raw`(?<![a-z0-9_-])(node(?:\.js)?|bun|deno)(?![a-z0-9_-])\s*(?:运行时|runtime|环境|version|版本|\d+\.\d+|\d+\s*(?:运行时|runtime))|`,
  String.raw`(?:运行时|runtime)\s*(?:是|为|用|改为|改用|切换(?:到|为)|is|uses?|switched\s+to)\s*(?:node(?:\.js)?|bun|deno)(?![a-z0-9_-])`,
].join(''), 'iu')
const PORT_DECL_RE = new RegExp([
  String.raw`(?:端口|port)\s*(?:(?:统一|默认|固定){0,2}`,
  String.raw`(?:是|为|用|改成|改为|监听|固定|运行在)|[:=])?\s*\d{2,5}`,
  String.raw`|(?:127\.0\.0\.1|localhost):\d{2,5}`,
].join(''), 'iu')
const PROJECT_RUNTIME_RE = new RegExp([
  String.raw`(?<![a-z0-9_-])(node(?:\.js)?|python|java|jdk|golang|go|rust|bun|deno)(?![a-z0-9_-])`,
  String.raw`(?:\s*(?:版本|version)\s*(?:>=?|==|v)?\d+(?:\.\d+)?|\s*(?:>=?|==|v)\d+(?:\.\d+)?`,
  String.raw`|\s+\d+\.\d+|\s+\d+\s*(?:版本|运行时|环境|runtime))`,
].join(''), 'iu')

function normalizeRuntimeLang(raw: string): string {
  if (raw.startsWith('node')) return 'node'
  if (raw === 'jdk') return 'java'
  if (raw === 'golang') return 'go'
  return raw
}

/**
 * 0-Token 确定性工程互斥槽位键抽取（严格限定项目域，按子服务/前后端分层/运行时语言细分槽位，
 * 杜绝跨服务端口、前后端框架、多语言版本或学习笔记之间静默误覆盖）。
 * @param text - 记忆正文。
 * @param domain - 可选领域标签（`daily` / `study` 直接跳过）。
 * @param kind - 可选记忆种类（错题/避坑/纠偏等非选型类型直接跳过）。
 * @returns 规范互斥槽位键，不匹配选型声明时返回 `undefined`。
 */
export function extractDeterministicSlotKey(text: string, domain?: string, kind?: string): string | undefined {
  if (domain === 'daily' || domain === 'study') return undefined
  if (
    kind === 'mistake' || kind === 'weak_concept' || kind === 'misconception'
    || kind === 'reviewed_concept' || kind === 'reference' || kind === 'pitfall' || kind === 'feedback'
  ) return undefined
  const norm = text.normalize('NFKC').toLowerCase()
  if (domain === undefined && (isStudyMemoryText(text) || hasHttpProtocolPortNote(norm))) {
    return undefined
  }
  // 排障/踩坑/报错文本无条件不抢占正面选型互斥槽位，即使句中夹带“从 X 迁移到 Y”。
  if (isTroubleshootingText(norm)) return undefined
  // 分句级剥离所有否定禁令子句，确保“不要再用 npm / 项目改用原生 SQL，不要再用 drizzle”绝不抢占正面选型槽位。
  const positiveNorm = stripNegatedSlotClauses(norm)
  if (positiveNorm.length === 0) return undefined
  const collapsed = positiveNorm.replace(WS_RUN_RE, ' ')
  const hasExplicitRuntime = collapsed.includes('运行时') || hasBoundedAscii(collapsed, 'runtime')
  const hasExplicitPkg = collapsed.includes('包管理器') || collapsed.includes('package manager') || collapsed.includes('依赖') || collapsed.includes('install')
  if (matchesPkgManagerRule(collapsed) && !(hasExplicitRuntime && !hasExplicitPkg)) {
    return 'project:pkg-manager'
  }
  const portMatch = PORT_DECL_RE.exec(positiveNorm)
  if (portMatch !== null) {
    // 优先根据紧邻端口声明前的上下文识别所属服务，避免“Vite 前端连接后端 API 端口 8080”误归前端。
    const portContext = positiveNorm.slice(Math.max(0, portMatch.index - 24), portMatch.index + portMatch[0].length + 12)
    const scopedFromContext = classifyPortContext(portContext, false)
    if (scopedFromContext !== undefined) return scopedFromContext
    const scopedFromFull = classifyPortContext(collapsed, true)
    if (scopedFromFull !== undefined) return scopedFromFull
    if (includesAny(collapsed, PORT_DEFAULT_ZH)) return 'project:port:default'
    return undefined
  }
  if (hasBuildToolSelection(collapsed)) return 'project:build-tool'
  if (matchesDatabaseRule(collapsed)) return 'project:database'
  if (
    hasBoundedAscii(collapsed, 'orm') && includesAny(collapsed, ['框架', '选型', '统一用', '使用', '采用', '改用', '改为', '固定用', '是', '为'])
    || hasTechVerbTarget(collapsed, ['使用', '采用', '改用', '迁移到'], [], ORM_TARGETS)
  ) return 'project:orm'
  if (
    collapsed.includes('前端框架')
    || hasTechVerbTarget(collapsed, ['使用', '采用', '改用', '迁移到', '固定用'], [], FRONTEND_TARGETS)
    || hasFromTargetMigration(collapsed, FRONTEND_FROM_TARGETS, MIGRATION_PIVOTS)
  ) return 'project:framework:frontend'
  if (
    includesAny(collapsed, ['后端框架', '服务框架', 'web 框架', 'web框架'])
    || hasTechVerbTarget(collapsed, ['使用', '采用', '改用', '迁移到', '固定用'], [], BACKEND_TARGETS)
    || hasFromTargetMigration(collapsed, BACKEND_FROM_TARGETS, MIGRATION_PIVOTS)
  ) return 'project:framework:backend'
  if (
    includesAny(collapsed, ['e2e 测试框架', 'e2e框架', 'e2e测试', '端到端测试'])
    || hasTechVerbTarget(collapsed, ['使用', '采用', '改用'], [], E2E_TARGETS)
  ) return 'project:test-runner:e2e'
  if (
    includesAny(collapsed, ['测试框架', '单测框架', '单测用', '单测改用', '单测统一用'])
    || hasTechVerbTarget(collapsed, ['使用', '采用', '改用'], [], UNIT_TARGETS)
  ) return 'project:test-runner:unit'
  if (
    includesAny(collapsed, ['认证方案', '认证方式', '认证统一用', '认证使用', '认证采用', '认证改用', '认证改为',
      '鉴权方案', '鉴权方式', '鉴权统一用', '鉴权使用', '鉴权采用', '鉴权改用', '鉴权改为',
      'auth use', 'auth uses', 'auth switched', 'auth migrated', 'authentication use', 'authentication uses',
      'authentication switched', 'authentication migrated'])
  ) return 'project:auth-impl'
  if (domain === 'project') {
    // 严格要求左右连字符隔离与显式版本信号，避免“ts-node 10.9 / vite-node 2.0 / cluster node 1 / go 2 steps”误撞。
    const rtMatch = PROJECT_RUNTIME_RE.exec(positiveNorm)
    if (rtMatch?.[1] !== undefined) {
      return `project:runtime:${normalizeRuntimeLang(rtMatch[1])}`
    }
  }
  return undefined
}

const SLOT_KEY_ALIAS_MAP: Readonly<Record<string, string>> = {
  'project:pkg-manager': 'project::package_manager',
  'project:database': 'project::database',
  'project:runtime:node': 'project::runtime:js',
  'project:runtime:bun': 'project::runtime:js',
  'project:runtime:deno': 'project::runtime:js',
  'project:runtime:python': 'project::runtime:python',
  'project:runtime:java': 'project::runtime:java',
  'project:runtime:go': 'project::runtime:go',
  'project:runtime:rust': 'project::runtime:rust',
}

/**
 * 将既有工程槽位键（如 `project:pkg-manager`）规范化为统一的 `subject::attribute` 形式，供双语冲突检测与 OCC 比对。
 * @param slotKey - 原始槽位键字符串。
 * @returns 规范化后的 `subject::attribute` 槽位键。
 */
export function normalizeSlotKeyAlias(slotKey: string): string {
  const clean = slotKey.normalize('NFKC').trim().toLowerCase()
  return SLOT_KEY_ALIAS_MAP[clean] ?? clean
}

/**
 * 0-Token 中英双语 `subject::attribute` 事实槽位归一化器：
 * 覆盖常见双语主体-属性矛盾槽位（`editor`、`package_manager`、`language`、`database`、`runtime`、`allergy`、`timezone`、`location`），
 * 确保英文与中文无显式 `slotKey` 的同槽矛盾在写门控 OCC 与冲突仲裁中稳定命中同一槽位键。
 * @param text - 记忆或候选事实正文。
 * @param options - 可选业务域、种类与已标注 `slotKey`。
 * @returns 规范 `subject::attribute` 槽位键；无确定性主体-属性槽位时返回 `undefined`。
 */
export function normalizeFactSlotKey(
  text: string,
  options: { readonly domain?: string; readonly kind?: string; readonly slotKey?: string } = {},
): string | undefined {
  if (options.slotKey !== undefined && options.slotKey.trim().length > 0) {
    const aliased = normalizeSlotKeyAlias(options.slotKey)
    if (aliased !== 'user::allergy') return aliased
  }
  if (options.domain === 'study') return undefined
  if (
    options.kind === 'mistake' || options.kind === 'weak_concept'
    || options.kind === 'misconception' || options.kind === 'reviewed_concept'
    || options.kind === 'reference' || options.kind === 'pitfall'
  ) {
    return undefined
  }
  const norm = text.normalize('NFKC').toLowerCase()
  if (isTroubleshootingText(norm)) return undefined
  // 过敏属于可叠加生命安全事实，仅按单一规范过敏原分槽（多过敏原或未识别过敏原返回 undefined，严禁互相覆盖）。
  if (matchesAllergyRule(norm.replace(WS_RUN_RE, ' '))) return extractCanonicalAllergySlot(norm)

  const positiveNorm = stripNegatedSlotClauses(norm)
  if (positiveNorm.length === 0) return undefined
  const collapsed = positiveNorm.replace(WS_RUN_RE, ' ')

  if (BILINGUAL_JS_RUNTIME_RE.test(positiveNorm)) return 'project::runtime:js'
  const existingProjectSlot = extractDeterministicSlotKey(text, options.domain, options.kind)
  if (existingProjectSlot !== undefined) return normalizeSlotKeyAlias(existingProjectSlot)

  if (matchesEditorRule(collapsed)) return 'user::editor'
  const hasExplicitRuntime = collapsed.includes('运行时') || hasBoundedAscii(collapsed, 'runtime')
  const hasExplicitPkg = collapsed.includes('包管理器') || collapsed.includes('package manager') || collapsed.includes('依赖') || collapsed.includes('install')
  if (matchesPkgManagerRule(collapsed) && !(hasExplicitRuntime && !hasExplicitPkg)) {
    return 'project::package_manager'
  }
  if (
    includesAny(collapsed, ['运行时是', '运行时为', '运行时用', '运行时改为', '运行时改用', '运行时切换到', '运行时切换为',
      '运行时 是', '运行时 为', '运行时 用', 'runtime is', 'runtime use', 'runtime uses', 'runtime switched to'])
  ) return 'project::runtime'
  if (matchesDatabaseRule(collapsed)) return 'project::database'
  if (includesAny(collapsed, SPOKEN_LANG_ZH_PHRASES) || hasAnyBoundedAscii(collapsed, SPOKEN_LANG_EN_PHRASES)) return 'user::language'
  if (matchesProgLangRule(collapsed)) return 'project::language'
  if (
    includesAny(collapsed, TIMEZONE_ZH_PHRASES)
    || collapsed.includes('time zone')
    || hasAnyBoundedAscii(collapsed, TIMEZONE_EN_WORDS)
    || TIMEZONE_STRUCTURAL_RE.test(positiveNorm)
  ) return 'user::timezone'
  if (isGeographicLocationFact(positiveNorm)) return 'user::location'
  return undefined
}

const PUBLIC_TECH_ENTITIES_LIST = [
  'sqlite', 'wal', 'fts5', 'postgresql', 'postgres', 'mysql', 'redis', 'pnpm', 'npm', 'yarn', 'bun', 'vite', 'webpack',
  'tsdown', 'esbuild', 'nextjs', 'next.js', 'react', 'vue', 'svelte', 'typescript', 'javascript', 'nodejs', 'node.js', 'node',
  'electron', 'rust', 'cargo', 'usize', 'python', 'pytest', 'fastapi', 'java', 'spring', 'mybatis', 'docker', 'kubernetes',
  'git', 'worktree', 'powershell', 'bash', 'cors', 'oauth', 'jwt', 'tls', 'ssl', 'http', 'tcp', 'udp', 'vitest', 'jest',
  'playwright', 'drizzle', 'prisma', 'hono', 'fastify', 'express', 'latex', 'fsrs',
] as const
const PUBLIC_TECH_ALIAS_LIST = ['ts', 'js', 'py', 'k8s', 'pg'] as const
const PUBLIC_TECH_ENTITIES_PATTERN = String.raw`\b(?:sqlite|wal|fts5|postgres(?:ql)?|mysql|redis|pnpm|npm|yarn|bun|vite|webpack|tsdown|esbuild|next\.?js|react|vue|svelte|typescript|javascript|node(?:\.js)?|electron|rust|cargo|usize|python|pytest|fastapi|java|spring|mybatis|docker|kubernetes|git|worktree|powershell|bash|cors|oauth|jwt|tls|ssl|http|tcp|udp|vitest|jest|playwright|drizzle|prisma|hono|fastify|express|latex|fsrs)\b`
/** 公共技术实体判定正则（供跨工作区可迁移性判定与实体抽取共用）。 */
export const PUBLIC_TECH_ENTITY_TEST_RE = new RegExp(PUBLIC_TECH_ENTITIES_PATTERN, 'iu')
const ZH_QUOTED_ENTITY_RE = /(?:《([^》\n]{2,24})》|「([^」\n]{2,24})」|『([^』\n]{2,24})』|【([^】\n]{2,24})】|“([^”\n]{2,24})”)/gu
const CLAUSE_REF_RE = /(?:第[一二三四五六七八九十百千万\d]+[章节条款项](?:\s*第[一二三四五六七八九十百千万\d]+[条款项])?|\b(?:section|article)\s+\d+(?:\.\d+)*\b)/giu
const CODE_IDENT_ENTITY_RE = new RegExp([
  String.raw`(?:\b[A-Z]{2,}[_-][A-Z0-9_-]{1,24}\b`,
  String.raw`|\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b`,
  String.raw`|\b[A-Za-z0-9_.-]+\.(?:json|ts|tsx|js|jsx|yml|yaml|toml|md|sql|rs|go|py)\b)`,
].join(''), 'gu')
const PORT_ENTITY_RE = /(?:端口|port|:)\s*(\d{3,5})\b/giu
const PATH_ENTITY_RE = /\b(?:packages|src|apps)\/[a-z0-9_./-]{2,60}/giu

/**
 * 0-Token 确定性提取卡片关联的规范实体键（供 HippoRAG 2 无损二分图 2-hop PPR 与 `card_entity_refs` 失效反链扫描）。
 * @param input - 待抽取实体的正文与可选元数据。
 * @returns 去重且至多 24 个规范实体键数组。
 */
export function extractEntityKeys(input: {
  readonly text: string
  readonly topic?: string
  readonly globs?: readonly string[]
  readonly tags?: readonly string[]
  readonly slotKey?: string
}): string[] {
  const keys = new Set<string>()
  const norm = input.text.normalize('NFKC')
  const normLower = norm.toLowerCase()
  if (input.slotKey) keys.add(`slot:${input.slotKey}`)
  if (input.topic?.trim()) keys.add(`topic:${input.topic.trim().toLowerCase()}`)
  for (const tag of input.tags ?? []) {
    const clean = tag.trim().toLowerCase()
    if (clean.length >= 2) keys.add(`tag:${clean}`)
  }
  for (const glob of input.globs ?? []) {
    const clean = glob.trim().replaceAll('\\', '/').toLowerCase()
    if (clean.length >= 2) keys.add(`glob:${clean}`)
  }
  for (const entity of PUBLIC_TECH_ENTITIES_LIST) {
    if (hasBoundedAscii(normLower, entity)) keys.add(`tech:${normalizeTechToken(entity)}`)
  }
  for (const alias of PUBLIC_TECH_ALIAS_LIST) {
    if (hasBoundedAscii(normLower, alias)) keys.add(`tech:${normalizeTechToken(alias)}`)
  }
  for (const portMatch of norm.matchAll(PORT_ENTITY_RE)) {
    const port = portMatch[1]
    if (port !== undefined) keys.add(`port:${port}`)
  }
  for (const pathMatch of norm.matchAll(PATH_ENTITY_RE)) {
    const p = pathMatch[0].toLowerCase()
    if (p) keys.add(`path:${p}`)
  }
  for (const quotedMatch of norm.matchAll(ZH_QUOTED_ENTITY_RE)) {
    const raw = quotedMatch[1] ?? quotedMatch[2] ?? quotedMatch[3] ?? quotedMatch[4] ?? quotedMatch[5]
    const clean = raw?.trim().toLowerCase()
    if (clean !== undefined && clean.length >= 2) {
      keys.add(`ent:${clean}`)
    }
  }
  for (const clauseMatch of norm.match(CLAUSE_REF_RE) ?? []) {
    const clean = clauseMatch.replace(WS_RUN_RE, '').toLowerCase()
    if (clean.length >= 3) keys.add(`clause:${clean}`)
  }
  for (const identMatch of norm.match(CODE_IDENT_ENTITY_RE) ?? []) {
    keys.add(`ident:${identMatch.toLowerCase()}`)
  }
  return [...keys].slice(0, 24)
}
