import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { applyGraphPatch, MAX_GRAPH_PATCH_OPS } from '../src/patch.ts'
import { getGraphWritePerfStats, parseGraphJson } from '../src/graph-file.ts'
import {
  captureGraphWorkspace,
  GRAPH_PATCH_TOOL,
  GRAPH_READ_MATERIAL_TOOL,
  registerGraphTools,
} from '../src/tools.ts'

interface RegisteredTool {
  readonly name: string
  readonly parameters?: {
    readonly properties?: {
      readonly ops?: { readonly description?: string }
    }
  }
  readonly isConcurrencySafe?: (args: unknown) => boolean
  execute(args: Record<string, unknown>, execCtx?: { readonly signal?: AbortSignal }): Promise<{
    readonly result: string
    readonly hash?: string
  }>
}

function sha256Hex(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

function createMockToolsAgent(options: {
  readonly cwd: string
  readonly currentPreparedEdit?: () => { readonly path: string; readonly workspaceId: string; readonly sha256: string } | undefined
  readonly attachmentPayloads?: ReadonlyMap<string, Buffer>
}) {
  const tools: RegisteredTool[] = []
  const writeEvents: Array<{ readonly filePath: string; readonly sha256: string; readonly workspaceId: string }> = []
  const attachmentsService = options.attachmentPayloads === undefined
    ? undefined
    : {
      readFileStream(ref: FileAttachmentRef) {
        const buf = options.attachmentPayloads?.get(ref.name)
        return {
          async *[Symbol.asyncIterator]() {
            if (buf !== undefined) yield buf
          },
        }
      },
    }

  const agent = {
    session: { header: { cwd: options.cwd } },
    ctx: {
      get: (key: string) => {
        if (key === 'attachments') return attachmentsService
        return undefined
      },
      tools: {
        register: (definition: RegisteredTool) => {
          tools.push(definition)
          return () => {}
        },
      },
    },
  } as never

  const dispose = registerGraphTools(agent, {
    currentPreparedEdit: () => Promise.resolve(options.currentPreparedEdit?.()),
    onWrite: (event) => {
      writeEvents.push({ filePath: event.filePath, sha256: event.sha256, workspaceId: event.workspaceId })
    },
  })

  const getTool = (name: string): RegisteredTool => {
    const found = tools.find(item => item.name === name)
    if (found === undefined) throw new Error(`Missing tool ${name}`)
    return found
  }

  return { tools, writeEvents, getTool, dispose }
}

describe('graph patch and material reader tools', () => {
  let cwd: string
  let outside: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-wave3b-'))
    outside = await mkdtemp(join(tmpdir(), 'avenlo-wave3b-outside-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it('applies all 7 incremental patch ops while preserving untouched nodes, coords, subgraph fields, and unknown extra', () => {
    const initial = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Original Title',
      graphType: 'architecture',
      parentGraph: '.avenlo/graphs/master.graph.json',
      customExtension: { preserved: true },
      nodes: [
        {
          id: 'n1',
          label: 'Auth Core',
          x: 120,
          y: 240,
          childGraph: '.avenlo/graphs/auth.graph.json',
          customMeta: { owner: 'security', tags: ['auth'] },
        },
        { id: 'n2', label: 'To Remove', x: 500, y: 100 },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2', label: 'old-link' },
      ],
    })}\n`

    const patched = applyGraphPatch(initial, [
      { op: 'add_node', node: { id: 'n3', label: 'New Gateway', shape: 'server' } },
      {
        op: 'update_node',
        id: 'n1',
        patch: { label: 'Auth Core v2', description: 'Updated desc' },
      },
      { op: 'add_edge', edge: { id: 'e2', source: 'n1', target: 'n3', edgeKind: 'dependency', label: 'calls' } },
      { op: 'update_edge', id: 'e2', patch: { label: 'invokes' } },
      { op: 'remove_node', id: 'n2' },
      { op: 'add_edge', edge: { id: 'e3', source: 'n3', target: 'n1' } },
      { op: 'remove_edge', id: 'e3' },
      { op: 'set_meta', name: 'Patched Architecture', graphType: 'project', parentGraph: '.avenlo/graphs/root.graph.json' },
    ])

    expect(patched.appliedCount).toBe(8)
    expect(patched.prunedEdgeCount).toBe(1)
    expect(patched.graph.name).toBe('Patched Architecture')
    expect(patched.graph.graphType).toBe('project')
    expect(patched.graph.parentGraph).toBe('.avenlo/graphs/root.graph.json')
    expect(patched.graph.extra).toEqual({ customExtension: { preserved: true } })

    const parsed = parseGraphJson(patched.text)
    const nodes = parsed.nodes as ReadonlyArray<Record<string, unknown>>
    const edges = parsed.edges as ReadonlyArray<Record<string, unknown>>
    expect(nodes).toHaveLength(2)
    const n1 = nodes.find(node => node.id === 'n1')
    const n3 = nodes.find(node => node.id === 'n3')
    expect(n1).toMatchObject({
      id: 'n1',
      label: 'Auth Core v2',
      description: 'Updated desc',
      x: 120,
      y: 240,
      childGraph: '.avenlo/graphs/auth.graph.json',
      customMeta: { owner: 'security', tags: ['auth'] },
    })
    expect(typeof n3?.x).toBe('number')
    expect(typeof n3?.y).toBe('number')
    expect(edges).toEqual([{ id: 'e2', source: 'n1', target: 'n3', edgeKind: 'dependency', label: 'invokes' }])
  })

  it('rejects empty ops, >100 ops, invalid IDs, coordinate deletion, CAS conflicts, and PreparedGraphEdit mismatches', async () => {
    const initial = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'a', label: 'Node A', x: 10, y: 20 }],
      edges: [],
    })}\n`
    expect(() => applyGraphPatch(initial, [])).toThrow(/至少需要 1 条/)
    const tooMany = Array.from({ length: MAX_GRAPH_PATCH_OPS + 1 }, (_, i) => ({
      op: 'update_node' as const,
      id: 'a',
      patch: { label: `v${i}` },
    }))
    expect(() => applyGraphPatch(initial, tooMany)).toThrow(/100/)
    expect(() => applyGraphPatch(initial, [{ op: 'add_node', node: { id: 'a', label: 'Dup' } }])).toThrow(/已存在/)
    expect(() => applyGraphPatch(initial, [{ op: 'remove_node', id: 'missing' }])).toThrow(/不存在/)
    expect(() => applyGraphPatch(initial, [{ op: 'update_node', id: 'a', patch: { x: null } }])).toThrow(/坐标/)

    await mkdir(join(cwd, '.avenlo', 'graphs'), { recursive: true })
    const graphPath = '.avenlo/graphs/work.graph.json'
    await writeFile(join(cwd, graphPath), initial, 'utf8')
    const initialHash = sha256Hex(initial)
    const scope = await captureGraphWorkspace(cwd)

    let activeEdit: { readonly path: string; readonly workspaceId: string; readonly sha256: string } | undefined
    const harness = createMockToolsAgent({
      cwd,
      currentPreparedEdit: () => activeEdit,
    })
    const patchTool = harness.getTool(GRAPH_PATCH_TOOL)

    // Wrong expected_hash fails without mutating file
    await expect(
      patchTool.execute({
        path: graphPath,
        expected_hash: '0'.repeat(64),
        ops: [{ op: 'update_node', id: 'a', patch: { label: 'Should Fail' } }],
      }),
    ).rejects.toThrow(/expected_hash/)

    // Prepared edit mismatch fails
    activeEdit = { path: '.avenlo/graphs/other.graph.json', workspaceId: scope.id, sha256: initialHash }
    await expect(
      patchTool.execute({
        path: graphPath,
        expected_hash: initialHash,
        ops: [{ op: 'update_node', id: 'a', patch: { label: 'Blocked By Ticket' } }],
      }),
    ).rejects.toThrow(/原图/)

    // Valid prepared edit applies atomically, emits onWrite, and returns fresh hash
    activeEdit = { path: graphPath, workspaceId: scope.id, sha256: initialHash }
    const out = await patchTool.execute({
      path: graphPath,
      expected_hash: initialHash,
      ops: [{ op: 'add_node', node: { id: 'b', label: 'Node B' } }],
    })
    expect(out.hash).toBeDefined()
    if (out.hash === undefined) throw new Error('expected out.hash')
    expect(out.hash).not.toBe(initialHash)
    expect(harness.writeEvents).toHaveLength(1)
    expect(harness.writeEvents[0]).toMatchObject({ filePath: graphPath, sha256: out.hash, workspaceId: scope.id })
    const saved = await readFile(join(cwd, graphPath), 'utf8')
    expect(sha256Hex(saved)).toBe(out.hash)

    // Uppercase expected_hash and set_meta with patch-wrapped + snake_case aliases work seamlessly.
    activeEdit = { path: graphPath, workspaceId: scope.id, sha256: out.hash }
    const metaOut = await patchTool.execute({
      path: graphPath,
      expected_hash: out.hash.toUpperCase(),
      ops: [{
        op: 'set_meta',
        patch: {
          name: 'Normalized Meta',
          graph_type: 'knowledge',
          parent_graph: '.avenlo/graphs/parent.graph.json',
          parent_node_id: 'root-node',
        },
      }],
    })
    const metaDoc = parseGraphJson(await readFile(join(cwd, graphPath), 'utf8'))
    expect(metaOut.hash).toBeDefined()
    expect(metaDoc.name).toBe('Normalized Meta')
    expect(metaDoc.graphType).toBe('knowledge')
    expect(metaDoc.parentGraph).toBe('.avenlo/graphs/parent.graph.json')
    expect(metaDoc.parentNodeId).toBe('root-node')

    // Rejects flat update_node (missing patch wrapper), conflicting set_meta dual keys, and empty expected_hash.
    expect(() => applyGraphPatch(initial, [{ op: 'update_node', id: 'a', label: 'Flat' }])).toThrow(/patch/)
    expect(() => applyGraphPatch(initial, [{ op: 'set_meta', graphType: 'project', graph_type: 'knowledge' }])).toThrow(/重复/)
    await expect(patchTool.execute({
      path: graphPath,
      expected_hash: '   ',
      ops: [{ op: 'update_node', id: 'a', patch: { label: 'Empty Hash' } }],
    })).rejects.toThrow(/不能为空字符串/)

    // avenlo_graph_write returns fresh sha256 hash directly and rejects empty expected_hash.
    const writeTool = harness.getTool('avenlo_graph_write')
    const createdPath = '.avenlo/graphs/write-returns-hash.graph.json'
    activeEdit = undefined
    await expect(writeTool.execute({ path: createdPath, json: initial, expected_hash: '' })).rejects.toThrow(/不能为空字符串/)
    const written = await writeTool.execute({ path: createdPath, json: initial })
    expect(written.hash).toMatch(/^[a-f0-9]{64}$/u)
  })

  it('reads inline node content, workspace attachment excerpts/binary summaries, and local file sources while blocking escapes', async () => {
    const scope = await captureGraphWorkspace(cwd)
    const textBytes = Buffer.from('# Design Notes\nLine 2\n', 'utf8')
    const textUuid = '11111111-2222-4333-8444-555555555555'
    const textObjectName = `avenlo-graph-${scope.id}-${textUuid}.md`
    const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    const binUuid = '22222222-2222-4333-8444-555555555555'
    const binObjectName = `avenlo-graph-${scope.id}-${binUuid}.png`

    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'src', 'spec.ts'), 'export const VERSION = 3\n', 'utf8')
    await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8')
    await symlink(join(outside, 'secret.txt'), join(cwd, 'src', 'leak.txt')).catch(() => {
      // Symlink creation can require elevation on restricted Windows runners; skip symlink edge if OS blocks it.
    })

    const doc = {
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        {
          id: 'mat-text',
          label: 'Notes Material',
          kind: 'note',
          x: 0,
          y: 0,
          content: 'Inline summary body',
          attachment: {
            attachmentId: `sha256:${sha256Hex(textBytes)}`,
            name: 'design.md',
            objectName: textObjectName,
            bytes: textBytes.byteLength,
          },
          sources: [{ kind: 'file', label: 'Spec Source', path: 'src/spec.ts', line: 1 }],
        },
        {
          id: 'mat-bin',
          label: 'Diagram PNG',
          kind: 'file',
          x: 300,
          y: 0,
          mime: 'image/png',
          attachment: {
            attachmentId: `sha256:${sha256Hex(binBytes)}`,
            name: 'diagram.png',
            objectName: binObjectName,
            bytes: binBytes.byteLength,
          },
        },
        {
          id: 'mat-foreign',
          label: 'Foreign Attachment',
          kind: 'file',
          x: 600,
          y: 0,
          attachment: {
            attachmentId: `sha256:${sha256Hex(textBytes)}`,
            name: 'design.md',
            objectName: `avenlo-graph-${'f'.repeat(64)}-${textUuid}.md`,
            bytes: textBytes.byteLength,
          },
        },
        {
          id: 'mat-symlink',
          label: 'Symlink Source',
          kind: 'note',
          x: 900,
          y: 0,
          sources: [{ kind: 'file', label: 'Leak', path: 'src/leak.txt' }],
        },
      ],
      edges: [],
    }
    const graphPath = 'materials.graph.json'
    await writeFile(join(cwd, graphPath), JSON.stringify(doc), 'utf8')

    const payloads = new Map<string, Buffer>([
      [textObjectName, textBytes],
      [binObjectName, binBytes],
    ])
    const harness = createMockToolsAgent({ cwd, attachmentPayloads: payloads })
    const readTool = harness.getTool(GRAPH_READ_MATERIAL_TOOL)
    expect(readTool.isConcurrencySafe?.({ path: graphPath, node_id: 'mat-text' })).toBe(true)

    const textOut = await readTool.execute({ path: graphPath, node_id: 'mat-text' })
    const textJson = JSON.parse(textOut.result) as Record<string, unknown>
    expect(textJson.content).toBe('Inline summary body')
    expect(textJson.attachment).toMatchObject({ binary: false, name: 'design.md', content: '# Design Notes\nLine 2\n' })
    expect(textJson.sources).toEqual([
      expect.objectContaining({ kind: 'file', path: 'src/spec.ts', line: 1, content: 'export const VERSION = 3\n' }),
    ])

    const binOut = await readTool.execute({ path: graphPath, node_id: 'mat-bin' })
    const binJson = JSON.parse(binOut.result) as Record<string, unknown>
    expect(binJson.attachment).toMatchObject({ binary: true, name: 'diagram.png', bytes: binBytes.byteLength })

    await expect(readTool.execute({ path: graphPath, node_id: 'mat-foreign' })).rejects.toThrow(/不属于当前工作目录/)
    await expect(readTool.execute({ path: graphPath, node_id: 'missing-node' })).rejects.toThrow(/不存在节点/)

    const leakCreated = await readFile(join(cwd, 'src', 'leak.txt'), 'utf8').then(() => true, () => false)
    if (leakCreated) {
      await expect(readTool.execute({ path: graphPath, node_id: 'mat-symlink' })).rejects.toThrow(/符号链接|超出/)
    }
  })

  it('caps avenlo_graph_read_material at 16 sources and 256 KiB total, checks live workspace after each read, and prunes child parentId on remove_node', async () => {
    // 1. remove_node prunes dangling parentId on child nodes
    const withParent = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'f1', label: 'Frame', x: 0, y: 0, kind: 'frame' },
        { id: 'c1', label: 'Child', x: 20, y: 20, parentId: 'f1' },
      ],
      edges: [],
    })}\n`
    const removedFrame = applyGraphPatch(withParent, [{ op: 'remove_node', id: 'f1' }])
    expect(removedFrame.graph.nodes).toEqual([{ id: 'c1', label: 'Child', x: 20, y: 20 }])

    // 2. Cap at 16 sources + 256 KiB total budget
    await mkdir(join(cwd, 'many'), { recursive: true })
    const chunk64k = 'A'.repeat(64 * 1024)
    const twentySources = []
    for (let i = 0; i < 20; i += 1) {
      const rel = `many/file-${String(i).padStart(2, '0')}.txt`
      await writeFile(join(cwd, rel), chunk64k, 'utf8')
      twentySources.push({ kind: 'file', label: `Src ${i}`, path: rel })
    }
    const cappedGraph = 'capped.graph.json'
    await writeFile(join(cwd, cappedGraph), JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'heavy', label: 'Heavy Node', x: 0, y: 0, sources: twentySources }],
      edges: [],
    }), 'utf8')

    const liveDir = cwd
    const tools: RegisteredTool[] = []
    const agent = {
      session: { header: { cwd } },
      ctx: {
        get: (key: string) => (key === 'workingDirectory' ? { get: () => liveDir, defaultDirectory: cwd } : undefined),
        tools: {
          register: (def: RegisteredTool) => {
            tools.push(def)
            return () => {}
          },
        },
      },
    } as never
    registerGraphTools(agent)
    const readMaterial = tools.find(item => item.name === GRAPH_READ_MATERIAL_TOOL)
    if (readMaterial === undefined) throw new Error('Missing material tool')

    const res = await readMaterial.execute({ path: cappedGraph, node_id: 'heavy' })
    const summary = JSON.parse(res.result) as {
      readonly sourcesTruncated?: boolean
      readonly sources: ReadonlyArray<{ readonly content?: string; readonly truncated?: boolean }>
    }
    expect(summary.sourcesTruncated).toBe(true)
    expect(summary.sources).toHaveLength(16)
    const totalBytes = summary.sources.reduce(
      (sum, src) => sum + (src.content === undefined ? 0 : Buffer.byteLength(src.content, 'utf8')),
      0,
    )
    expect(totalBytes).toBeLessThanOrEqual(256 * 1024)
    expect(summary.sources[4]?.content).toBeUndefined()
    expect(summary.sources[4]?.truncated).toBe(true)

    // 3. Switching workspace mid-read triggers post-read assertLiveWorkspace rejection
    const twoSources = twentySources.slice(0, 2)
    const shiftingGraph = 'shifting.graph.json'
    const shiftingGraphJson = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'heavy', label: 'Heavy', x: 0, y: 0, sources: twoSources }],
      edges: [],
    })
    await writeFile(join(cwd, shiftingGraph), shiftingGraphJson, 'utf8')
    await writeFile(join(outside, shiftingGraph), shiftingGraphJson, 'utf8')
    let cwdCalls = 0
    const shiftingTools: RegisteredTool[] = []
    registerGraphTools({
      session: { header: { cwd } },
      ctx: {
        get: (key: string) => {
          if (key !== 'workingDirectory') return undefined
          return {
            get: () => {
              cwdCalls += 1
              return cwdCalls > 5 ? outside : cwd
            },
            defaultDirectory: cwd,
          }
        },
        tools: {
          register: (def: RegisteredTool) => {
            shiftingTools.push(def)
            return () => {}
          },
        },
      },
    } as never)
    const shiftingRead = shiftingTools.find(item => item.name === GRAPH_READ_MATERIAL_TOOL)
    if (shiftingRead === undefined) throw new Error('Missing shifting material tool')
    await expect(shiftingRead.execute({ path: shiftingGraph, node_id: 'heavy' })).rejects.toThrow(/工作目录已变化/)
  })

  it('preserves existing positioned compound layout in applyGraphPatch/avenlo_graph_patch and lays out unpositioned graphs once', async () => {
    const targetPath = '.avenlo/graphs/single-pass.graph.json'
    await mkdir(join(cwd, '.avenlo', 'graphs'), { recursive: true })
    const initialText = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Single Pass Graph',
      graphType: 'architecture',
      nodes: [
        { id: 'f1', label: 'Layer 1', kind: 'frame', x: 100, y: 100, width: 420, height: 260 },
        { id: 'n1', label: 'Gateway', parentId: 'f1', x: 150, y: 180 },
      ],
      edges: [],
    })}\n`
    await writeFile(join(cwd, targetPath), initialText, 'utf8')
    const scope = await captureGraphWorkspace(cwd)
    const initialHash = sha256Hex(await readFile(join(cwd, targetPath)))

    const beforeDirect = getGraphWritePerfStats()
    const directPatched = applyGraphPatch(initialText, [
      { op: 'add_node', node: { id: 'n2', label: 'Service', parentId: 'f1' } },
      { op: 'add_edge', edge: { id: 'e1', source: 'n1', target: 'n2', label: 'RPC' } },
    ])
    const afterDirect = getGraphWritePerfStats()
    const nodeById = (nodes: readonly unknown[], id: string): Record<string, unknown> | undefined =>
      nodes.find((n): n is Record<string, unknown> => typeof n === 'object' && n !== null && 'id' in n && n.id === id)
    expect(directPatched.graph.nodes).toHaveLength(3)
    expect(nodeById(directPatched.graph.nodes, 'n1')).toMatchObject({ x: 150, y: 180 })
    expect(nodeById(directPatched.graph.nodes, 'f1')).toMatchObject({ x: 100, y: 100 })
    expect(afterDirect.jsonParseCalls - beforeDirect.jsonParseCalls).toBe(0)
    expect(afterDirect.validateCalls - beforeDirect.validateCalls).toBe(2)
    expect(afterDirect.layoutCompoundCalls - beforeDirect.layoutCompoundCalls).toBe(0)

    const { getTool, dispose } = createMockToolsAgent({
      cwd,
      currentPreparedEdit: () => ({
        path: targetPath,
        workspaceId: scope.id,
        sha256: initialHash,
      }),
    })
    try {
      const patchTool = getTool(GRAPH_PATCH_TOOL)
      const beforeTool = getGraphWritePerfStats()
      const res = await patchTool.execute({
        path: targetPath,
        expected_hash: initialHash,
        ops: [
          { op: 'add_node', node: { id: 'n2', label: 'Service', parentId: 'f1' } },
          { op: 'add_edge', edge: { id: 'e1', source: 'n1', target: 'n2', label: 'RPC' } },
        ],
      })
      const afterTool = getGraphWritePerfStats()
      expect(res.hash).toBeDefined()
      // Only 1 initial read parse + 1 local placement + validation pass across read -> patch -> commitGraphWrite
      expect(afterTool.jsonParseCalls - beforeTool.jsonParseCalls).toBe(1)
      expect(afterTool.layoutCompoundCalls - beforeTool.layoutCompoundCalls).toBe(0)
      expect(afterTool.validateCalls - beforeTool.validateCalls).toBe(2)
    } finally {
      dispose()
    }

    // When patching an empty/unpositioned graph with structured compound nodes, compound layout runs once.
    const emptyGraphText = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Fresh Compound Graph',
      graphType: 'architecture',
      nodes: [],
      edges: [],
    })}\n`
    const beforeEmpty = getGraphWritePerfStats()
    const freshPatched = applyGraphPatch(emptyGraphText, [
      { op: 'add_node', node: { id: 'f1', label: 'Layer 1', kind: 'frame' } },
      { op: 'add_node', node: { id: 'n1', label: 'Gateway', parentId: 'f1' } },
      { op: 'add_node', node: { id: 'n2', label: 'Service', parentId: 'f1' } },
      { op: 'add_edge', edge: { id: 'e1', source: 'n1', target: 'n2' } },
    ])
    const afterEmpty = getGraphWritePerfStats()
    expect(freshPatched.graph.nodes).toHaveLength(3)
    expect(afterEmpty.layoutCompoundCalls - beforeEmpty.layoutCompoundCalls).toBe(1)
  })

  it('places coordless nodes locally inside/outside compound frames without moving existing nodes or expanding collapsed frames', () => {
    const initialText = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'User Arranged Compound Graph',
      graphType: 'architecture',
      nodes: [
        { id: 'f_open', label: 'Open Frame', kind: 'frame', x: 100, y: 100, width: 320, height: 220 },
        { id: 'n_in', label: 'Existing Inside', parentId: 'f_open', x: 150, y: 180 },
        { id: 'n_out', label: 'Existing Outside', x: 720, y: 180 },
        { id: 'f_collapsed', label: 'Collapsed Frame', kind: 'frame', x: 100, y: 500, width: 260, height: 180, collapsed: true },
        { id: 'n_hidden_1', label: 'Hidden Existing', parentId: 'f_collapsed', x: 160, y: 580 },
        { id: 'n_hidden_far', label: 'Hidden Far', parentId: 'f_collapsed', x: 960, y: 840 },
      ],
      edges: [
        { id: 'e0', source: 'n_in', target: 'n_out' },
      ],
    })}\n`

    const patched = applyGraphPatch(initialText, [
      { op: 'add_node', node: { id: 'n_new_open', label: 'New Inside Open', parentId: 'f_open' } },
      { op: 'add_node', node: { id: 'n_new_top', label: 'New Top Level' } },
      { op: 'add_node', node: { id: 'n_new_collapsed', label: 'New Inside Collapsed', parentId: 'f_collapsed' } },
      { op: 'add_edge', edge: { id: 'e1', source: 'n_in', target: 'n_new_open' } },
      { op: 'add_edge', edge: { id: 'e2', source: 'n_hidden_1', target: 'n_new_collapsed' } },
    ])

    const byId = new Map<string, Record<string, unknown>>()
    for (const node of patched.graph.nodes) {
      if (typeof node === 'object' && node !== null && 'id' in node && typeof node.id === 'string') {
        byId.set(node.id, node)
      }
    }
    expect(byId.get('n_in')).toMatchObject({ x: 150, y: 180 })
    expect(byId.get('n_out')).toMatchObject({ x: 720, y: 180 })
    expect(byId.get('n_hidden_1')).toMatchObject({ x: 160, y: 580 })
    expect(byId.get('n_hidden_far')).toMatchObject({ x: 960, y: 840 })

    // Collapsed frame remains collapsed and its stored bounds are NOT forcibly expanded to encompass far/new children.
    expect(byId.get('f_collapsed')).toMatchObject({
      collapsed: true,
      x: 100,
      y: 500,
      width: 260,
      height: 180,
    })

    // Reparsing serialized JSON also keeps collapsed frame unexpanded.
    const reparsed = parseGraphJson(patched.text)
    expect(reparsed.nodes.find(
      (node): node is Record<string, unknown> => typeof node === 'object' && node !== null && 'id' in node && node.id === 'f_collapsed',
    )).toMatchObject({
      collapsed: true,
      x: 100,
      y: 500,
      width: 260,
      height: 180,
    })

    // Newly added coordless nodes receive finite coordinates without overlapping existing siblings.
    const newOpen = byId.get('n_new_open')
    const newTop = byId.get('n_new_top')
    const newCollapsed = byId.get('n_new_collapsed')
    expect(newOpen?.x).toEqual(expect.any(Number))
    expect(newOpen?.y).toEqual(expect.any(Number))
    expect(newOpen?.x === 150 && newOpen?.y === 180).toBe(false)
    expect(newTop?.x).toEqual(expect.any(Number))
    expect(newTop?.y).toEqual(expect.any(Number))
    expect(newTop?.x === 720 && newTop?.y === 180).toBe(false)
    expect(newCollapsed?.x).toEqual(expect.any(Number))
    expect(newCollapsed?.y).toEqual(expect.any(Number))
    expect(newCollapsed?.x === 160 && newCollapsed?.y === 580).toBe(false)
    expect(typeof newCollapsed?.x === 'number' && newCollapsed.x >= 100 && newCollapsed.x <= 360).toBe(true)
    expect(typeof newCollapsed?.y === 'number' && newCollapsed.y >= 500 && newCollapsed.y <= 680).toBe(true)
  })

  it('normalizes from/to aliases to source/target, rejects conflicting endpoints with ToolArgsError, and keeps patch schema zero-poisoning', () => {
    const initial = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'n1', label: 'Gateway', x: 0, y: 0 },
        { id: 'n2', label: 'Auth', x: 480, y: 0 },
        { id: 'n3', label: 'Billing', x: 960, y: 0 },
      ],
      edges: [],
    })}\n`

    // Standard source/target, legacy from/to alias, and agreeing alias+canonical all produce canonical edges
    const normalized = applyGraphPatch(initial, [
      { op: 'add_edge', edge: { id: 'e-std', source: 'n1', target: 'n2' } },
      { op: 'add_edge', edge: { id: 'e-alias', from: 'n2', to: 'n3' } },
      { op: 'add_edge', edge: { id: 'e-same', from: 'n1', source: 'n1', to: 'n3', target: 'n3' } },
      { op: 'add_edge', edge: { id: 'e-undef', source: 'n2', target: 'n3', from: undefined, to: undefined } },
      { op: 'update_edge', id: 'e-alias', patch: { from: 'n1', to: 'n2', label: 're-routed' } },
      { op: 'update_edge', id: 'e-undef', patch: { from: undefined, to: undefined } },
    ])
    const parsed = parseGraphJson(normalized.text)
    const edges = parsed.edges as ReadonlyArray<Record<string, unknown>>
    expect(edges).toEqual([
      { id: 'e-std', source: 'n1', target: 'n2' },
      { id: 'e-alias', source: 'n1', target: 'n2', label: 're-routed' },
      { id: 'e-same', source: 'n1', target: 'n3' },
      { id: 'e-undef', source: 'n2', target: 'n3' },
    ])
    const rawUndefEdge = (normalized.graph.edges as ReadonlyArray<Record<string, unknown>>).find(edge => edge.id === 'e-undef')
    expect(rawUndefEdge).toBeDefined()
    if (rawUndefEdge !== undefined) {
      expect(Object.hasOwn(rawUndefEdge, 'from')).toBe(false)
      expect(Object.hasOwn(rawUndefEdge, 'to')).toBe(false)
    }
    for (const edge of edges) {
      expect('from' in edge).toBe(false)
      expect('to' in edge).toBe(false)
    }

    // Conflicting from/source or to/target must fail loudly with ToolArgsError
    expect(() => applyGraphPatch(initial, [
      { op: 'add_edge', edge: { id: 'e-bad-src', from: 'n1', source: 'n2', to: 'n3' } },
    ])).toThrow(ToolArgsError)
    expect(() => applyGraphPatch(initial, [
      { op: 'add_edge', edge: { id: 'e-bad-tgt', source: 'n1', to: 'n2', target: 'n3' } },
    ])).toThrow(ToolArgsError)
    expect(() => applyGraphPatch(normalized.text, [
      { op: 'update_edge', id: 'e-std', patch: { from: 'n2', source: 'n3' } },
    ])).toThrow(ToolArgsError)
    expect(() => applyGraphPatch(normalized.text, [
      { op: 'update_edge', id: 'e-std', patch: { to: 'n2', target: 'n3' } },
    ])).toThrow(ToolArgsError)

    // Tool schema description must advertise canonical source/target with zero from/to poisoning
    const harness = createMockToolsAgent({ cwd })
    const patchTool = harness.getTool(GRAPH_PATCH_TOOL)
    const opsDescription = patchTool.parameters?.properties?.ops?.description ?? ''
    expect(opsDescription).toContain('"source":"n1","target":"n2"')
    expect(opsDescription).not.toContain('"from"')
    expect(opsDescription).not.toContain('"to"')
  })
})
