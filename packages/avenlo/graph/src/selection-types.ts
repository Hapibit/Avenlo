/** 图选区与图文件共享的纯数据类型与枚举常量；只含普通 JSON 值，不把 Host 服务类型带进客户端。 */

/** 图文档支持的顶层类别枚举（核心分层图加通用图）。 */
export type GraphType =
  | 'knowledge'
  | 'architecture'
  | 'exploration'
  | 'project'
  | 'dialogue'
  | 'general'

/** 图文档支持的全部顶层类别列表。 */
export const GRAPH_TYPES: readonly GraphType[] = [
  'knowledge',
  'architecture',
  'exploration',
  'project',
  'dialogue',
  'general',
]

/** 节点支持的视觉形状枚举。 */
export type NodeShape =
  | 'card' | 'process' | 'decision' | 'startend' | 'state' | 'class' | 'entity'
  | 'sequence' | 'actor' | 'usecase' | 'component' | 'database' | 'server' | 'cloud'

/** 节点支持的全部视觉形状列表。 */
export const NODE_SHAPES: readonly NodeShape[] = [
  'card', 'process', 'decision', 'startend', 'state', 'class', 'entity',
  'sequence', 'actor', 'usecase', 'component', 'database', 'server', 'cloud',
]

/** 分组区域支持的底色枚举。 */
export type FrameColor = 'gray' | 'violet' | 'amber' | 'green' | 'sky' | 'rose'

/** 分组区域支持的全部底色列表。 */
export const FRAME_COLORS: readonly FrameColor[] = ['gray', 'violet', 'amber', 'green', 'sky', 'rose']

/** 资料节点支持的子类型枚举。 */
export type MaterialKind = 'note' | 'file' | 'link'

/** 资料节点支持的全部子类型列表。 */
export const MATERIAL_KINDS: readonly MaterialKind[] = ['note', 'file', 'link']

/** 非普通卡片节点的存储类型枚举。 */
export type NodeKind = 'frame' | MaterialKind

/** 非普通卡片节点支持的全部存储类型列表。 */
export const NODE_KINDS: readonly NodeKind[] = ['frame', ...MATERIAL_KINDS]

/** 边支持的关系类型枚举。 */
export type EdgeKind = 'association' | 'inheritance' | 'aggregation' | 'composition' | 'dependency'

/** 边支持的全部关系类型列表。 */
export const EDGE_KINDS: readonly EdgeKind[] = ['association', 'inheritance', 'aggregation', 'composition', 'dependency']

/** 节点来源引用的载体类型枚举。 */
export type GraphSourceKind = 'file' | 'kb' | 'url' | 'session'

/** 节点来源引用支持的全部载体类型列表。 */
export const GRAPH_SOURCE_KINDS: readonly GraphSourceKind[] = ['file', 'kb', 'url', 'session']

/** 节点上的单条结构化来源引用。 */
export interface GraphSourceRef {
  readonly kind: GraphSourceKind
  readonly label: string
  readonly path?: string
  readonly line?: number
  readonly page?: number
  readonly href?: string
  readonly libraryId?: string
  readonly startLine?: number
  readonly expectedSha256?: string
}

/** 节点内容的确定性等级枚举。 */
export type NodeCertainty = 'verified' | 'inferred' | 'uncertain'

/** 节点支持的全部确定性等级列表。 */
export const NODE_CERTAINTIES: readonly NodeCertainty[] = ['verified', 'inferred', 'uncertain']

/** 当前选中的一个节点或边；保留模型辨认所需的 id、标签及有界摘要。 */
export interface GraphSelectionItem {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly certainty?: NodeCertainty
  /** 已关联的下层子图工作区相对路径。 */
  readonly childGraph?: string
}

/** 图标识与选区摘要，不包含整张图内容。 */
export interface GraphSelectionState {
  readonly graph: {
    readonly name: string
    readonly graphType?: GraphType
    readonly dirty: boolean
    readonly savedToFile: boolean
    /** 已绑定的工作区图文件相对路径。 */
    readonly filePath?: string
    /** 绑定文件所属规范工作目录的 SHA-256 身份；仅随有效 filePath 投影。 */
    readonly workspaceId?: string
    /** 当前图作为子图时指向的父图工作区相对路径。 */
    readonly parentGraph?: string
    /** 当前图作为子图时对应父图中的挂载节点或区域 ID。 */
    readonly parentNodeId?: string
    readonly nodeCount: number
    readonly edgeCount: number
  }
  readonly selection: {
    readonly nodes: readonly GraphSelectionItem[]
    readonly edges: readonly GraphSelectionItem[]
    readonly nodeCount: number
    readonly edgeCount: number
    readonly truncated: boolean
  }
}

/** Host 侧 `avenlo_graph_write` 落盘成功后向所属根会话广播的轻量更新通知。 */
export interface GraphFileWriteEvent {
  /** Opaque identity of the canonical directory where the file was committed. */
  readonly workspaceId?: string
  /** Lifetime of the Host's retained per-Session write history. */
  readonly streamId?: string
  /** Position in that retained history, independent of the watcher. */
  readonly sequence?: number
  readonly filePath: string
  readonly sha256: string
  readonly updatedAt: number
  /** 为 `true` 时指示前端在保存当前草稿后主动切换到本次写入的图文件。 */
  readonly openInCanvas?: boolean
}

/** 经工作区边界与图格式校验后返回给拥有者界面的图文件内容。 */
export interface GraphWorkspaceFilePayload {
  /** Opaque identity of the canonical directory owning this relative path. */
  readonly workspaceId?: string
  readonly filePath: string
  readonly text: string
  readonly sha256: string
}

/** 工作区 `.graph.json` 文件摘要信息，用于图工作台可读切换器列表。 */
export interface GraphSummaryItem {
  /** 规范化的工作区相对 POSIX 路径。 */
  readonly filePath: string
  /** 图文件顶层可读名称，省略时由前端根据文件名回退展示。 */
  readonly name?: string
  /** 顶层图分类枚举。 */
  readonly graphType?: GraphType
  /** 作为下层子图时关联的父图相对路径。 */
  readonly parentGraph?: string
  /** 作为下层子图时关联的父图节点或区域 ID。 */
  readonly parentNodeId?: string
  /** 节点数量；读取或解析异常时为 `0`。 */
  readonly nodeCount: number
  /** 边数量；读取或解析异常时为 `0`。 */
  readonly edgeCount: number
  /** 文件最近修改时间戳（毫秒）。 */
  readonly updatedAt: number
}

/** 工作区图文件重命名或更新标题后返回的最新载荷。 */
export interface GraphRenamePayload extends GraphWorkspaceFilePayload {
  /** 重命名前的工作区相对路径。 */
  readonly previousPath: string
  /** 写入磁盘的最新可读图名称。 */
  readonly name: string
}

/** Reference to the original bytes of a graph material in the native attachment store. */
export interface GraphAttachmentRef {
  readonly attachmentId: string
  readonly name: string
  readonly objectName: string
  readonly bytes: number
}

/** An original graph material served as binary content by the owning Host. */
export interface GraphAttachmentDownload {
  readonly name: string
  readonly data: Uint8Array
}

/** Bounded graph asset size for the graph Remote's JSON upload envelope and binary response. */
export const MAX_GRAPH_ATTACHMENT_BYTES = 8 * 1024 * 1024

/** Supported original attachment filename extensions persisted by the graph workbench and Host Remote. */
export const GRAPH_ATTACHMENT_EXTENSION_PATTERN = /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|txt|md|csv)$/iu

/** Trust tiers carried on projected memory DTOs without coupling `graph` to `@deepseek-ai/dsh-avenlo-memory`. */
export type MemoryTrustTier =
  | 'verified'
  | 'high'
  | 'medium'
  | 'low'
  | 'unverified'
  | 'untrusted'
  | 'stale'
  | 'T0_OWNER'
  | 'T1_CONFIRMED'
  | 'T2_CONSOLIDATED'
  | 'T2_INFERRED'
  | 'T2_UNVERIFIED'
  | 'T3_UNTRUSTED'

/** Single directed relation between two projected memory entries. */
export interface MemoryProjectionRelationDto {
  readonly targetId: string
  readonly label?: string | undefined
  readonly kind?: EdgeKind | undefined
}

/** Browser-safe source anchor carried on projected study/memory entries and graph node metadata. */
export interface MemoryProjectionSourceRef {
  readonly libraryId?: string | undefined
  readonly path?: string | undefined
  readonly title?: string | undefined
  readonly page?: number | undefined
  readonly startLine?: number | undefined
  readonly expectedSha256?: string | undefined
}

/** Plain memory snapshot DTO accepted by memory-to-graph visual projection. */
export interface MemoryProjectionEntryDto {
  readonly id: string
  readonly text: string
  readonly scene?: string | undefined
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly trustTier?: MemoryTrustTier | (string & {}) | undefined
  readonly stale?: boolean | undefined
  readonly relations?: readonly MemoryProjectionRelationDto[] | undefined
  readonly updatedAt?: number | undefined
  readonly sourceLabel?: string | undefined
  readonly domain?: string | undefined
  readonly mastery?: string | undefined
  readonly fsrsRetrievability?: number | undefined
  readonly fsrsUrgency?: number | undefined
  readonly nextReviewAt?: string | undefined
  readonly errorTag?: string | undefined
  readonly sourceRef?: MemoryProjectionSourceRef | undefined
}

/** Options controlling compound grouping, node compactness, and layout direction for memory projection. */
export interface ProjectMemoriesToGraphOptions {
  readonly name?: string | undefined
  readonly graphType?: GraphType | undefined
  readonly direction?: 'LR' | 'TB' | 'auto' | undefined
  readonly maxEntries?: number | undefined
  readonly maxLabelLength?: number | undefined
  readonly nestTopics?: boolean | undefined
  readonly defaultSceneLabel?: string | undefined
  readonly untitledNodeLabel?: string | undefined
  readonly collapseStale?: boolean | undefined
}

/** Freshness, trust, and optional FSRS mastery metadata preserved on each projected memory node for visualization. */
export interface MemoryGraphNodeMeta {
  readonly memoryId: string
  readonly scene: string
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly trustTier: MemoryTrustTier | (string & {})
  readonly freshness: 'fresh' | 'stale'
  readonly stale: boolean
  readonly updatedAt?: number | undefined
  readonly domain?: string | undefined
  readonly mastery?: string | undefined
  readonly fsrsRetrievability?: number | undefined
  readonly fsrsUrgency?: number | undefined
  readonly nextReviewAt?: string | undefined
  readonly errorTag?: string | undefined
  readonly sourceRef?: MemoryProjectionSourceRef | undefined
}

/** JSON-serializable node record emitted in a projected {@link AvenloGraphDocument}. */
export interface AvenloGraphNodeRecord {
  readonly id: string
  readonly label: string
  readonly description?: string | undefined
  readonly x: number
  readonly y: number
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly parentId?: string | undefined
  readonly kind?: NodeKind | undefined
  readonly shape?: NodeShape | undefined
  readonly color?: FrameColor | undefined
  readonly certainty?: NodeCertainty | undefined
  readonly collapsed?: boolean | undefined
  readonly sources?: readonly GraphSourceRef[] | undefined
  readonly memoryMeta?: MemoryGraphNodeMeta | undefined
}

/** JSON-serializable edge record emitted in a projected {@link AvenloGraphDocument}. */
export interface AvenloGraphEdgeRecord {
  readonly id: string
  readonly source: string
  readonly target: string
  readonly label?: string | undefined
  readonly edgeKind?: EdgeKind | undefined
}

/** Validated `.graph.json` top-level structure emitted by memory projection. */
export interface AvenloGraphDocument {
  readonly format: 'avenlo-graph'
  readonly version: 1
  readonly name: string
  readonly graphType: GraphType
  readonly nodes: readonly AvenloGraphNodeRecord[]
  readonly edges: readonly AvenloGraphEdgeRecord[]
}

/** Layout-agnostic compound hierarchy produced before running DAG coordinate placement. */
export interface PreparedMemoryGraphProjection {
  readonly name: string
  readonly graphType: GraphType
  readonly direction: 'LR' | 'TB' | 'auto'
  readonly nodes: readonly AvenloGraphNodeRecord[]
  readonly edges: readonly AvenloGraphEdgeRecord[]
}

/** Laid-out node box output accepted by `applyMemoryGraphLayout`. */
export interface MemoryGraphLaidOutBox {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width?: number | undefined
  readonly height?: number | undefined
}
