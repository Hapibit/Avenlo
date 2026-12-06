/** Starter canvases per diagram type; each one parses back as a valid graph file. */
import type { GraphFile, GraphNodeRecord } from './graph.ts'

/** Identifiers for the 6 layered product graph templates plus the 8 classic UML/flow templates. */
export type DiagramTemplateId =
  | 'knowledge'
  | 'architecture'
  | 'exploration'
  | 'practice'
  | 'project'
  | 'dialogue'
  | 'flow'
  | 'state'
  | 'class'
  | 'er'
  | 'usecase'
  | 'component'
  | 'deployment'
  | 'sequence'
  | 'mathCalculus'
  | 'mathLinalg'
  | 'mathProbability'
  | 'mathProof'

/** Ordered list of all available starter templates. */
export const DIAGRAM_TEMPLATES: readonly DiagramTemplateId[] = [
  'knowledge',
  'architecture',
  'exploration',
  'practice',
  'project',
  'dialogue',
  'flow',
  'state',
  'class',
  'er',
  'usecase',
  'component',
  'deployment',
  'sequence',
  'mathCalculus',
  'mathLinalg',
  'mathProbability',
  'mathProof',
]

/** Six core layered graph categories defined by the Avenlo product specification. */
export const LAYERED_DIAGRAM_TEMPLATES: readonly DiagramTemplateId[] = [
  'knowledge',
  'architecture',
  'exploration',
  'practice',
  'project',
  'dialogue',
]

const node = (record: GraphNodeRecord): GraphNodeRecord => record

/**
 * Build a fresh starter canvas for one diagram template.
 * @param id - Selected template identifier.
 * @returns Validated `.graph.json` structure ready for `toNodes` and `toEdges`.
 */
export function templateGraph(id: DiagramTemplateId): GraphFile {
  const base = { format: 'avenlo-graph' as const, version: 1 as const }
  switch (id) {
    case 'knowledge':
      return {
        ...base,
        name: '知识关系图',
        graphType: 'knowledge',
        nodes: [
          node({ id: 'layer-core', label: '核心概念层', x: 0, y: 0, kind: 'frame', color: 'violet', carry: true, width: 776, height: 260 }),
          node({
            id: 'k-concept', label: '容器隔离机制', description: 'Namespace 负责视图隔离，Cgroups 负责资源配额约束',
            x: 36, y: 68, shape: 'card', certainty: 'verified',
            sources: [{ kind: 'kb', label: 'Linux 容器笔记', path: 'docs/containers.pdf', page: 4 }],
          }),
          node({
            id: 'k-image', label: '分层联合文件系统', description: '只读镜像层叠加可写容器层（OverlayFS）',
            x: 400, y: 68, shape: 'card', certainty: 'verified',
            sources: [{ kind: 'url', label: 'OverlayFS 文档', href: 'https://docs.kernel.org/filesystems/overlayfs.html' }],
          }),
          node({
            id: 'k-hypothesis', label: '冷启动延迟瓶颈', description: '待结合实测确认解压阶段是否占主导',
            x: 268, y: 340, shape: 'decision', certainty: 'uncertain',
          }),
        ],
        edges: [
          { id: 'ke1', source: 'k-image', target: 'k-concept', label: '提供根文件系统', edgeKind: 'dependency' },
          { id: 'ke2', source: 'k-image', target: 'k-hypothesis', label: '影响拉取耗时', edgeKind: 'association' },
        ],
      }
    case 'architecture':
      return {
        ...base,
        name: '系统架构图',
        graphType: 'architecture',
        nodes: [
          node({ id: 'arch-runtime', label: '运行时边界', x: 0, y: 180, kind: 'frame', color: 'sky', carry: true, width: 640, height: 280 }),
          node({
            id: 'a-cli', label: '客户端 / CLI', description: '发起构建与编排请求',
            x: 190, y: 0, shape: 'component', attributes: ['REST / Unix Socket'], certainty: 'verified',
          }),
          node({
            id: 'a-daemon', label: '守护进程引擎', description: '管理镜像生命周期与网络编排',
            x: 40, y: 236, shape: 'server', attributes: ['containerd'], certainty: 'verified',
            sources: [{ kind: 'file', label: '引擎入口', path: 'src/daemon/index.ts', line: 18 }],
          }),
          node({
            id: 'a-store', label: '状态与镜像存储', description: '保存元数据快照与内容寻址层',
            x: 350, y: 236, shape: 'database', attributes: ['Content Store'], certainty: 'inferred',
          }),
        ],
        edges: [
          { id: 'ae1', source: 'a-cli', target: 'a-daemon', label: 'API 调用', edgeKind: 'dependency' },
          { id: 'ae2', source: 'a-daemon', target: 'a-store', label: '读写层元数据', edgeKind: 'composition' },
        ],
      }
    case 'exploration':
      return {
        ...base,
        name: '学习探索图',
        graphType: 'exploration',
        nodes: [
          node({ id: 'exp-zone', label: '当前探索分支', x: 0, y: 170, kind: 'frame', color: 'amber', carry: true, width: 640, height: 280 }),
          node({
            id: 'ex-q', label: '为什么容器内 PID 1 信号处理特殊？', description: '理解 init 进程信号转发与孤儿进程回收',
            x: 160, y: 0, shape: 'card', certainty: 'verified',
            sources: [{ kind: 'session', label: '当前会话讨论' }],
          }),
          node({
            id: 'ex-obs', label: 'shell 形式 vs exec 形式', description: 'ENTRYPOINT 写法决定谁成为 PID 1',
            x: 40, y: 226, shape: 'process', certainty: 'verified',
          }),
          node({
            id: 'ex-next', label: '待验证：tini 注入效果', description: '动手对比 docker run --init 退出耗时',
            x: 350, y: 226, shape: 'state', certainty: 'uncertain',
          }),
        ],
        edges: [
          { id: 'exe1', source: 'ex-q', target: 'ex-obs', label: '拆解原因' },
          { id: 'exe2', source: 'ex-obs', target: 'ex-next', label: '下一步实验', edgeKind: 'dependency' },
        ],
      }
    case 'practice':
      return {
        ...base,
        name: '实践流程图',
        graphType: 'practice',
        nodes: [
          node({ id: 'prac-stage', label: '动手验证阶段', x: 0, y: 150, kind: 'frame', color: 'green', carry: true, width: 640, height: 290 }),
          node({ id: 'pr-goal', label: '明确目标与约束', description: '约定用户手写核心配置、AI 辅助检查', x: 160, y: 0, shape: 'startend', certainty: 'verified' }),
          node({
            id: 'pr-write', label: '编写多阶段构建配置', description: '分离构建依赖与最小运行镜像',
            x: 40, y: 210, shape: 'process', certainty: 'verified',
            sources: [{ kind: 'file', label: 'Dockerfile', path: 'Dockerfile', line: 1 }],
          }),
          node({ id: 'pr-check', label: '构建与健康检查通过？', x: 350, y: 210, shape: 'decision', certainty: 'inferred' }),
          node({ id: 'pr-done', label: '记录可复用结论', x: 180, y: 490, shape: 'startend', certainty: 'verified' }),
        ],
        edges: [
          { id: 'pre1', source: 'pr-goal', target: 'pr-write' },
          { id: 'pre2', source: 'pr-write', target: 'pr-check', label: '本地运行' },
          { id: 'pre3', source: 'pr-check', target: 'pr-done', label: '通过' },
          { id: 'pre4', source: 'pr-check', target: 'pr-write', label: '修正重试', edgeKind: 'dependency' },
        ],
      }
    case 'project':
      return {
        ...base,
        name: '项目结构图',
        graphType: 'project',
        nodes: [
          node({ id: 'proj-pkg', label: '工作区模块', x: 0, y: 160, kind: 'frame', color: 'gray', carry: true, width: 640, height: 290 }),
          node({
            id: 'pj-entry', label: '应用入口', description: '装配配置、路由与生命周期',
            x: 180, y: 0, shape: 'component', certainty: 'verified',
            sources: [{ kind: 'file', label: 'src/main.ts', path: 'src/main.ts', line: 1 }],
          }),
          node({
            id: 'pj-domain', label: '核心领域服务', description: '纯业务规则与状态不变量',
            x: 40, y: 220, shape: 'class', attributes: ['+ store', '+ validator'], certainty: 'verified',
            sources: [{ kind: 'file', label: 'src/domain/service.ts', path: 'src/domain/service.ts', line: 12 }],
          }),
          node({
            id: 'pj-infra', label: '持久化与外部适配', description: '文件原子写与接口协议转换',
            x: 350, y: 220, shape: 'component', attributes: ['Adapter'], certainty: 'verified',
            sources: [{ kind: 'file', label: 'src/infra/storage.ts', path: 'src/infra/storage.ts', line: 8 }],
          }),
        ],
        edges: [
          { id: 'pje1', source: 'pj-entry', target: 'pj-domain', label: '编排调用', edgeKind: 'dependency' },
          { id: 'pje2', source: 'pj-infra', target: 'pj-domain', label: '实现端口', edgeKind: 'inheritance' },
        ],
      }
    case 'dialogue':
      return {
        ...base,
        name: '对话思维图',
        graphType: 'dialogue',
        nodes: [
          node({ id: 'dlg-branch', label: '方案权衡区域', x: 0, y: 160, kind: 'frame', color: 'rose', carry: true, width: 640, height: 280 }),
          node({
            id: 'dl-topic', label: '当前核心议题', description: '如何在不覆盖用户修改的前提下合并 AI 更新？',
            x: 160, y: 0, shape: 'card', certainty: 'verified',
            sources: [{ kind: 'session', label: '本轮对话起点' }],
          }),
          node({
            id: 'dl-opt-a', label: '方案 A：三方非冲突自动合并', description: '以共同祖先对比节点坐标与语义字段',
            x: 40, y: 220, shape: 'card', certainty: 'verified',
          }),
          node({
            id: 'dl-opt-b', label: '方案 B：整文件互斥锁', description: '实现简单但会打断边聊边改体验',
            x: 350, y: 220, shape: 'card', certainty: 'inferred',
          }),
          node({
            id: 'dl-open', label: '待确认细节', description: '跨会话发送时仅附带文本摘要，不污染目标选区',
            x: 180, y: 490, shape: 'state', certainty: 'verified',
          }),
        ],
        edges: [
          { id: 'dle1', source: 'dl-topic', target: 'dl-opt-a', label: '采纳' },
          { id: 'dle2', source: 'dl-topic', target: 'dl-opt-b', label: '备选对比' },
          { id: 'dle3', source: 'dl-opt-a', target: 'dl-open', label: '收敛边界', edgeKind: 'dependency' },
        ],
      }
    case 'state':
      return {
        ...base,
        name: '状态机',
        nodes: [
          node({ id: 's', label: '开始', x: 60, y: 0, shape: 'startend' }),
          node({ id: 'idle', label: '空闲', x: 50, y: 110, shape: 'state' }),
          node({ id: 'busy', label: '处理中', x: -140, y: 280, shape: 'state' }),
          node({ id: 'done', label: '完成', x: 230, y: 280, shape: 'state' }),
          node({ id: 'e', label: '结束', x: 60, y: 460, shape: 'startend' }),
        ],
        edges: [
          { id: 't1', source: 's', target: 'idle' },
          { id: 't2', source: 'idle', target: 'busy', label: '任务到达' },
          { id: 't3', source: 'idle', target: 'done', label: '空队列' },
          { id: 't4', source: 'busy', target: 'done', label: '处理完成' },
          { id: 't5', source: 'done', target: 'e', label: '空闲' },
        ],
      }
    case 'class':
      return {
        ...base,
        name: '类图',
        nodes: [
          node({ id: 'user', label: 'User', description: '平台注册用户', x: 0, y: 0, shape: 'class', attributes: ['+ id: uuid', '+ email: string'], methods: ['+ login(): bool'] }),
          node({ id: 'order', label: 'Order', description: '一次下单记录', x: 0, y: 260, shape: 'class', attributes: ['+ id: uuid', '+ total: number'], methods: ['+ pay(): void'] }),
          node({ id: 'item', label: 'OrderItem', description: '订单中的商品行', x: 0, y: 520, shape: 'class', attributes: ['+ sku: string', '+ qty: int'] }),
        ],
        edges: [
          { id: 'a1', source: 'user', target: 'order', label: '1..n', edgeKind: 'aggregation' },
          { id: 'a2', source: 'order', target: 'item', label: '1..n', edgeKind: 'composition' },
        ],
      }
    case 'er':
      return {
        ...base,
        name: 'ER 图',
        nodes: [
          node({ id: 'users', label: 'users', description: '账户主表', x: 0, y: 0, shape: 'entity', attributes: ['id: uuid', 'email: varchar', 'created_at: timestamp'] }),
          node({ id: 'orders', label: 'orders', description: '订单主表', x: 0, y: 240, shape: 'entity', attributes: ['id: uuid', 'user_id: uuid', 'total: numeric'] }),
          node({ id: 'items', label: 'order_items', description: '订单商品明细', x: 0, y: 480, shape: 'entity', attributes: ['order_id: uuid', 'sku: varchar'] }),
        ],
        edges: [
          { id: 'r1', source: 'users', target: 'orders', label: '1..n' },
          { id: 'r2', source: 'orders', target: 'items', label: '1..n' },
        ],
      }
    case 'usecase':
      return {
        ...base,
        name: '用例图',
        nodes: [
          node({ id: 'buyer', label: '买家', x: 0, y: 0, shape: 'actor' }),
          node({ id: 'admin', label: '管理员', x: 0, y: 300, shape: 'actor' }),
          node({ id: 'browse', label: '浏览商品', description: '查看商品列表', x: 280, y: 0, shape: 'usecase' }),
          node({ id: 'order', label: '下单', description: '提交购买请求', x: 280, y: 170, shape: 'usecase' }),
          node({ id: 'manage', label: '管理订单', description: '维护订单状态', x: 280, y: 340, shape: 'usecase' }),
        ],
        edges: [
          { id: 'u1', source: 'buyer', target: 'browse' },
          { id: 'u2', source: 'buyer', target: 'order' },
          { id: 'u3', source: 'admin', target: 'manage' },
        ],
      }
    case 'component':
      return {
        ...base,
        name: '组件图',
        nodes: [
          node({ id: 'web', label: 'Web 前端', description: '浏览器端应用', x: 40, y: 0, shape: 'component', attributes: ['React'] }),
          node({ id: 'api', label: 'API 网关', description: '统一入口与鉴权', x: 40, y: 220, shape: 'component', attributes: ['HTTP'] }),
          node({ id: 'db', label: '数据库', description: '业务主库', x: 60, y: 440, shape: 'database', attributes: ['PostgreSQL'] }),
        ],
        edges: [
          { id: 'c1', source: 'web', target: 'api', label: 'REST' },
          { id: 'c2', source: 'api', target: 'db', label: 'SQL' },
        ],
      }
    case 'deployment':
      return {
        ...base,
        name: '部署图',
        nodes: [
          node({ id: 'cloud', label: '用户浏览器', description: '用户侧访问终端', x: 20, y: 0, shape: 'cloud', attributes: ['HTTPS'] }),
          node({ id: 'gw', label: '应用服务器', description: '容器化应用节点', x: 20, y: 220, shape: 'server', attributes: ['Docker', '2 vCPU'] }),
          node({ id: 'db', label: '数据库服务器', description: '业务数据库主机', x: 20, y: 440, shape: 'database', attributes: ['PostgreSQL 16'] }),
        ],
        edges: [
          { id: 'd1', source: 'cloud', target: 'gw', label: 'HTTPS', edgeKind: 'dependency' },
          { id: 'd2', source: 'gw', target: 'db', label: 'TCP 5432', edgeKind: 'association' },
        ],
      }
    case 'sequence':
      return {
        ...base,
        name: '时序图',
        nodes: [
          node({
            id: 'seq', label: '时序图', x: 0, y: 80, shape: 'sequence',
            participants: ['用户', '网关', '数据库'],
            messages: ['用户 -> 网关: 登录', '网关 -> 数据库: 查询用户', '数据库 --> 网关: 用户记录', '网关 --> 用户: 令牌'],
          }),
        ],
        edges: [],
      }
    case 'mathCalculus':
      return {
        ...base,
        name: '微积分与曲面探索',
        graphType: 'exploration',
        nodes: [
          node({
            id: 'calc-fn', label: '原函数 $f(x)=a\\sin(x)+0.2x^2$',
            description: '拖动滑块 $x_0$ 与振幅 $a$，观察导数切线与定积分面积变化',
            x: 0, y: 0, shape: 'card', certainty: 'verified',
            mathPlot: {
              mode: '2d',
              formula: '$f(x)=a\\sin(x)+0.2x^2$',
              xRange: [-4, 4],
              yRange: [-2, 4.5],
              functions: [{ expr: 'a*sin(x)+0.2*x^2', label: 'f(x)' }],
              tangent: { expr: 'a*sin(x)+0.2*x^2', x0: 1 },
              integral: { expr: 'a*sin(x)+0.2*x^2', from: -1, to: 2.5 },
              sliders: [{ name: 'a', label: 'a', min: 0.2, max: 2, step: 0.1, value: 1 }],
            },
          }),
          node({
            id: 'calc-deriv', label: "一阶导数 $f'(x)=\\cos(x)+0.4x$",
            description: '零点对应原函数局部极值，单调区间符号同步翻转',
            x: 400, y: 0, shape: 'card', certainty: 'verified',
            mathPlot: {
              mode: '2d',
              formula: "$f'(x)=\\cos(x)+0.4x$",
              xRange: [-4, 4],
              yRange: [-3, 3],
              functions: [{ expr: 'cos(x)+0.4*x', label: "f'(x)" }],
            },
          }),
          node({
            id: 'calc-surface', label: '二元曲面 $z=\\frac{\\sin(r)}{r+0.3}$',
            description: '鼠标拖拽 3D 画布可交互旋转观察径向波纹衰减',
            x: 200, y: 460, shape: 'card', certainty: 'inferred',
            mathPlot: {
              mode: '3d',
              formula: '$z=\\sin(r)/(r+0.3)$',
              surface3d: { expr: 'sin(sqrt(x^2+y^2))/(sqrt(x^2+y^2)+0.3)', xRange: [-4, 4], yRange: [-4, 4], yawDeg: 38, pitchDeg: 28 },
            },
          }),
        ],
        edges: [
          { id: 'mc1', source: 'calc-fn', target: 'calc-deriv', label: '求导', edgeKind: 'dependency' },
          { id: 'mc2', source: 'calc-deriv', target: 'calc-surface', label: '积分曲面', edgeKind: 'association' },
          { id: 'mc3', source: 'calc-fn', target: 'calc-surface', label: '推广到二元', edgeKind: 'association' },
        ],
      }
    case 'mathLinalg':
      return {
        ...base,
        name: '线性代数矩阵变换',
        graphType: 'knowledge',
        nodes: [
          node({
            id: 'la-matrix', label: '二维线性变换 $T(v)=Av$',
            description: '虚线网格为变换前标准正交基，实线矢量展示 $Ae_1, Ae_2$',
            x: 0, y: 0, shape: 'card', certainty: 'verified',
            mathPlot: {
              mode: 'vector',
              formula: '$A=\\begin{bmatrix}1.2&-0.5\\\\0.4&1.1\\end{bmatrix}$',
              xRange: [-3, 3],
              yRange: [-3, 3],
              matrix2d: [1.2, -0.5, 0.4, 1.1],
              vectors: [{ x: 1.2, y: 0.4, label: 'Ae1' }, { x: -0.5, y: 1.1, label: 'Ae2' }],
            },
          }),
          node({
            id: 'la-det', label: '行列式几何意义 $|\\det(A)|$',
            description: '面积缩放倍数 $=|1.2\\times 1.1 - (-0.5)\\times 0.4|=1.52$',
            x: 400, y: 20, shape: 'card', certainty: 'verified',
          }),
          node({
            id: 'la-eigen', label: '特征方向 $\\det(A-\\lambda I)=0$',
            description: '共轭复特征值对应旋转 + 缩放复合作用',
            x: 400, y: 220, shape: 'decision', certainty: 'inferred',
          }),
        ],
        edges: [
          { id: 'ml1', source: 'la-matrix', target: 'la-det', label: '面积缩放', edgeKind: 'association' },
          { id: 'ml2', source: 'la-matrix', target: 'la-eigen', label: '不变子空间', edgeKind: 'dependency' },
        ],
      }
    case 'mathProbability':
      return {
        ...base,
        name: '概率分布与置信区间',
        graphType: 'knowledge',
        nodes: [
          node({
            id: 'pr-norm', label: '标准正态分布 $\\mathcal{N}(0,1)$',
            description: '阴影区展示区间 $[-1.5, 1.2]$ 的累积概率质量',
            x: 0, y: 0, shape: 'card', certainty: 'verified',
            mathPlot: {
              mode: 'distribution',
              formula: '$X\\sim\\mathcal{N}(0,1)$',
              distribution: { kind: 'normal', mean: 0, std: 1, shadeFrom: -1.5, shadeTo: 1.2 },
            },
          }),
          node({
            id: 'pr-binom', label: '二项分布 $B(12, 0.45)$',
            description: '离散柱状图高亮 $k \\ge 5$ 的右尾事件概率',
            x: 400, y: 0, shape: 'card', certainty: 'verified',
            mathPlot: {
              mode: 'distribution',
              formula: '$Y\\sim B(12,0.45)$',
              distribution: { kind: 'binomial', n: 12, p: 0.45, shadeFrom: 5, shadeTo: 12 },
            },
          }),
          node({
            id: 'pr-bayes', label: '贝叶斯后验更新',
            description: '$$P(H\\mid D)=\\frac{P(D\\mid H)P(H)}{P(D)}$$',
            x: 200, y: 440, shape: 'card', certainty: 'verified',
          }),
        ],
        edges: [
          { id: 'mp1', source: 'pr-binom', target: 'pr-norm', label: '中心极限定理逼近', edgeKind: 'association' },
          { id: 'mp2', source: 'pr-norm', target: 'pr-bayes', label: '共轭似然估计', edgeKind: 'dependency' },
        ],
      }
    case 'mathProof':
      return {
        ...base,
        name: '几何与三角证明树',
        graphType: 'knowledge',
        nodes: [
          node({
            id: 'pf-unit', label: '单位圆定理 $\\sin^2\\theta+\\cos^2\\theta=1$',
            description: '单位圆上任意点 $P(\\cos\\theta,\\sin\\theta)$ 到原点距离恒为 $1$',
            x: 0, y: 0, shape: 'card', certainty: 'verified',
            mathPlot: {
              mode: '2d',
              xRange: [-1.6, 1.6],
              yRange: [-1.6, 1.6],
              circles: [{ cx: 0, cy: 0, r: 1, label: 'r=1' }],
              vectors: [{ x: 0.6, y: 0.8, label: 'P' }],
              points: [{ x: 0.6, y: 0.8, label: '(0.6,0.8)' }],
            },
          }),
          node({
            id: 'pf-lem1', label: '直角三角形勾股定理 $a^2+b^2=c^2$',
            description: '欧氏平面内正交投影平方和不变',
            x: 400, y: 0, shape: 'card', certainty: 'verified',
          }),
          node({
            id: 'pf-ext', label: '推广边界：非欧几何是否成立？',
            description: '球面三角形内角和 $>\\pi$，需修正为余弦定理球面形式',
            x: 400, y: 200, shape: 'decision', certainty: 'uncertain',
          }),
        ],
        edges: [
          { id: 'pf1', source: 'pf-lem1', target: 'pf-unit', label: '引理支撑', edgeKind: 'dependency' },
          { id: 'pf2', source: 'pf-unit', target: 'pf-ext', label: '边界检验', edgeKind: 'association' },
        ],
      }
    case 'flow':
    default:
      return {
        ...base,
        name: '流程图',
        nodes: [
          node({ id: 'start', label: '开始', x: 80, y: 0, shape: 'startend' }),
          node({ id: 'step', label: '处理订单', description: '校验并锁定库存', x: 70, y: 110, shape: 'process' }),
          node({ id: 'check', label: '库存充足?', x: 60, y: 270, shape: 'decision' }),
          node({ id: 'ship', label: '发货', description: '生成运单并出库', x: -120, y: 470, shape: 'process' }),
          node({ id: 'wait', label: '等待补货', description: '库存不足时挂起', x: 260, y: 480, shape: 'state' }),
          node({ id: 'end', label: '结束', x: 80, y: 640, shape: 'startend' }),
        ],
        edges: [
          { id: 'f1', source: 'start', target: 'step' },
          { id: 'f2', source: 'step', target: 'check', label: '提交' },
          { id: 'f3', source: 'check', target: 'ship', label: '是' },
          { id: 'f4', source: 'check', target: 'wait', label: '否' },
          { id: 'f5', source: 'ship', target: 'end' },
          { id: 'f6', source: 'wait', target: 'step', label: '补货完成' },
        ],
      }
  }
}
