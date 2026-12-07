/**
 * Pure localized starter diagram templates for Graph Workbench Pro Studio.
 * All user-facing copy is owned by `locales.ts` so i18n stays symmetric across `zh` and `en`.
 */
import {
  toEdges,
  toNodes,
  type GraphEdge,
  type GraphEdgeRecord,
  type GraphFile,
  type GraphNode,
  type GraphNodeRecord,
  type GraphType,
} from './graph.ts'
import { en, zh, type GraphKey } from './locales.ts'

/** Identifier for one of the four built-in Graph Workbench quick-start templates. */
export type GraphTemplateId = 'architecture' | 'concept-map' | 'decision-flow' | 'comparison'

/** Locale identifier accepted by {@link buildGraphTemplate}. */
export type GraphTemplateLocale = 'zh' | 'en' | (string & {})

/** Static descriptor for one quick-start diagram template entry. */
export interface GraphTemplateDefinition {
  /** Stable template identifier. */
  readonly id: GraphTemplateId
  /** Semantic Avenlo graph category applied when the template is loaded. */
  readonly graphType: GraphType
  /** Locale key for the template display title. */
  readonly titleKey: GraphKey
  /** Locale key for the short template description shown in tooltips and menus. */
  readonly descriptionKey: GraphKey
}

/** Instantiated starter diagram ready for React Flow rendering and `GraphSessionStore` replacement. */
export interface BuiltGraphTemplate {
  /** Stable template identifier. */
  readonly id: GraphTemplateId
  /** Localized display title of the instantiated diagram. */
  readonly title: string
  /** Localized summary description of the template. */
  readonly description: string
  /** Semantic graph category applied to the document metadata. */
  readonly graphType: GraphType
  /** Cleanly spaced standard React Flow graph nodes with non-overlapping coordinates. */
  readonly nodes: GraphNode[]
  /** Valid React Flow edges connecting nodes in {@link nodes}. */
  readonly edges: GraphEdge[]
  /** Serializable `.graph.json` document backing the template. */
  readonly graph: GraphFile
}

const TEMPLATE_BY_ID: Readonly<Record<GraphTemplateId, GraphTemplateDefinition>> = {
  architecture: {
    id: 'architecture',
    graphType: 'architecture',
    titleKey: 'studioTemplateArchTitle',
    descriptionKey: 'studioTemplateArchDesc',
  },
  'concept-map': {
    id: 'concept-map',
    graphType: 'knowledge',
    titleKey: 'studioTemplateConceptTitle',
    descriptionKey: 'studioTemplateConceptDesc',
  },
  'decision-flow': {
    id: 'decision-flow',
    graphType: 'practice',
    titleKey: 'studioTemplateDecisionTitle',
    descriptionKey: 'studioTemplateDecisionDesc',
  },
  comparison: {
    id: 'comparison',
    graphType: 'dialogue',
    titleKey: 'studioTemplateComparisonTitle',
    descriptionKey: 'studioTemplateComparisonDesc',
  },
}

/** Ordered catalog of the four built-in quick-start diagram templates. */
export const GRAPH_TEMPLATES: readonly GraphTemplateDefinition[] = [
  TEMPLATE_BY_ID.architecture,
  TEMPLATE_BY_ID['concept-map'],
  TEMPLATE_BY_ID['decision-flow'],
  TEMPLATE_BY_ID.comparison,
] as const

function resolveTemplateDictionary(locale: GraphTemplateLocale): Record<GraphKey, string> {
  return locale.trim().toLowerCase().startsWith('en') ? en : zh
}

function templateRecords(
  templateId: GraphTemplateId,
  dict: Record<GraphKey, string>,
): { readonly nodes: GraphNodeRecord[]; readonly edges: GraphEdgeRecord[] } {
  switch (templateId) {
    case 'architecture':
      return {
        nodes: [
          {
            id: 'arch-client',
            label: dict.studioArchClientLabel,
            description: dict.studioArchClientDesc,
            x: 240,
            y: 0,
            shape: 'cloud',
            certainty: 'verified',
          },
          {
            id: 'arch-gateway',
            label: dict.studioArchGatewayLabel,
            description: dict.studioArchGatewayDesc,
            x: 240,
            y: 220,
            shape: 'component',
            certainty: 'verified',
          },
          {
            id: 'arch-service',
            label: dict.studioArchServiceLabel,
            description: dict.studioArchServiceDesc,
            x: 40,
            y: 440,
            shape: 'server',
            certainty: 'verified',
          },
          {
            id: 'arch-cache',
            label: dict.studioArchCacheLabel,
            description: dict.studioArchCacheDesc,
            x: 440,
            y: 440,
            shape: 'server',
            certainty: 'inferred',
          },
          {
            id: 'arch-db',
            label: dict.studioArchDbLabel,
            description: dict.studioArchDbDesc,
            x: 240,
            y: 660,
            shape: 'database',
            certainty: 'verified',
          },
        ],
        edges: [
          {
            id: 'arch-e1',
            source: 'arch-client',
            target: 'arch-gateway',
            label: dict.studioArchEdgeHttps,
            edgeKind: 'dependency',
          },
          {
            id: 'arch-e2',
            source: 'arch-gateway',
            target: 'arch-service',
            label: dict.studioArchEdgeRpc,
            edgeKind: 'dependency',
          },
          {
            id: 'arch-e3',
            source: 'arch-gateway',
            target: 'arch-cache',
            label: dict.studioArchEdgeRateLimit,
            edgeKind: 'association',
          },
          {
            id: 'arch-e4',
            source: 'arch-service',
            target: 'arch-db',
            label: dict.studioArchEdgePersist,
            edgeKind: 'composition',
          },
          {
            id: 'arch-e5',
            source: 'arch-service',
            target: 'arch-cache',
            label: dict.studioArchEdgeAsync,
            edgeKind: 'association',
          },
        ],
      }
    case 'concept-map':
      return {
        nodes: [
          {
            id: 'cm-core',
            label: dict.studioConceptCoreLabel,
            description: dict.studioConceptCoreDesc,
            x: 400,
            y: 0,
            shape: 'card',
            certainty: 'verified',
          },
          {
            id: 'cm-principle',
            label: dict.studioConceptPrincipleLabel,
            description: dict.studioConceptPrincipleDesc,
            x: 0,
            y: 230,
            shape: 'card',
            certainty: 'verified',
          },
          {
            id: 'cm-mechanism',
            label: dict.studioConceptMechanismLabel,
            description: dict.studioConceptMechanismDesc,
            x: 400,
            y: 230,
            shape: 'card',
            certainty: 'verified',
          },
          {
            id: 'cm-example',
            label: dict.studioConceptExampleLabel,
            description: dict.studioConceptExampleDesc,
            x: 800,
            y: 230,
            shape: 'card',
            certainty: 'inferred',
          },
          {
            id: 'cm-question',
            label: dict.studioConceptQuestionLabel,
            description: dict.studioConceptQuestionDesc,
            x: 400,
            y: 460,
            shape: 'decision',
            certainty: 'uncertain',
          },
        ],
        edges: [
          {
            id: 'cm-e1',
            source: 'cm-core',
            target: 'cm-principle',
            label: dict.studioConceptEdgeGrounded,
            edgeKind: 'dependency',
          },
          {
            id: 'cm-e2',
            source: 'cm-core',
            target: 'cm-mechanism',
            label: dict.studioConceptEdgeMechanism,
            edgeKind: 'composition',
          },
          {
            id: 'cm-e3',
            source: 'cm-core',
            target: 'cm-example',
            label: dict.studioConceptEdgeExample,
            edgeKind: 'association',
          },
          {
            id: 'cm-e4',
            source: 'cm-mechanism',
            target: 'cm-question',
            label: dict.studioConceptEdgeQuestion,
            edgeKind: 'association',
          },
        ],
      }
    case 'decision-flow':
      return {
        nodes: [
          {
            id: 'df-start',
            label: dict.studioDecisionStartLabel,
            description: dict.studioDecisionStartDesc,
            x: 240,
            y: 0,
            shape: 'startend',
            certainty: 'verified',
          },
          {
            id: 'df-check',
            label: dict.studioDecisionCheckLabel,
            description: dict.studioDecisionCheckDesc,
            x: 240,
            y: 220,
            shape: 'decision',
            certainty: 'inferred',
          },
          {
            id: 'df-fast',
            label: dict.studioDecisionFastLabel,
            description: dict.studioDecisionFastDesc,
            x: 40,
            y: 440,
            shape: 'process',
            certainty: 'verified',
          },
          {
            id: 'df-fallback',
            label: dict.studioDecisionFallbackLabel,
            description: dict.studioDecisionFallbackDesc,
            x: 440,
            y: 440,
            shape: 'process',
            certainty: 'inferred',
          },
          {
            id: 'df-done',
            label: dict.studioDecisionDoneLabel,
            description: dict.studioDecisionDoneDesc,
            x: 240,
            y: 660,
            shape: 'startend',
            certainty: 'verified',
          },
        ],
        edges: [
          {
            id: 'df-e1',
            source: 'df-start',
            target: 'df-check',
            label: dict.studioDecisionEdgeEval,
            edgeKind: 'association',
          },
          {
            id: 'df-e2',
            source: 'df-check',
            target: 'df-fast',
            label: dict.studioDecisionEdgeYes,
            edgeKind: 'association',
          },
          {
            id: 'df-e3',
            source: 'df-check',
            target: 'df-fallback',
            label: dict.studioDecisionEdgeNo,
            edgeKind: 'dependency',
          },
          {
            id: 'df-e4',
            source: 'df-fast',
            target: 'df-done',
            label: dict.studioDecisionEdgeDeliver,
            edgeKind: 'association',
          },
          {
            id: 'df-e5',
            source: 'df-fallback',
            target: 'df-done',
            label: dict.studioDecisionEdgeConverge,
            edgeKind: 'association',
          },
        ],
      }
    case 'comparison':
      return {
        nodes: [
          {
            id: 'cmp-topic',
            label: dict.studioCompareTopicLabel,
            description: dict.studioCompareTopicDesc,
            x: 240,
            y: 0,
            shape: 'card',
            certainty: 'verified',
          },
          {
            id: 'cmp-opt-a',
            label: dict.studioCompareOptALabel,
            description: dict.studioCompareOptADesc,
            x: 40,
            y: 230,
            shape: 'card',
            certainty: 'verified',
          },
          {
            id: 'cmp-opt-b',
            label: dict.studioCompareOptBLabel,
            description: dict.studioCompareOptBDesc,
            x: 440,
            y: 230,
            shape: 'card',
            certainty: 'inferred',
          },
          {
            id: 'cmp-tradeoff',
            label: dict.studioCompareTradeoffLabel,
            description: dict.studioCompareTradeoffDesc,
            x: 40,
            y: 460,
            shape: 'state',
            certainty: 'inferred',
          },
          {
            id: 'cmp-decision',
            label: dict.studioCompareDecisionLabel,
            description: dict.studioCompareDecisionDesc,
            x: 440,
            y: 460,
            shape: 'startend',
            certainty: 'verified',
          },
        ],
        edges: [
          {
            id: 'cmp-e1',
            source: 'cmp-topic',
            target: 'cmp-opt-a',
            label: dict.studioCompareEdgeCompare,
            edgeKind: 'association',
          },
          {
            id: 'cmp-e2',
            source: 'cmp-topic',
            target: 'cmp-opt-b',
            label: dict.studioCompareEdgeCompare,
            edgeKind: 'association',
          },
          {
            id: 'cmp-e3',
            source: 'cmp-opt-a',
            target: 'cmp-tradeoff',
            label: dict.studioCompareEdgeTradeoff,
            edgeKind: 'association',
          },
          {
            id: 'cmp-e4',
            source: 'cmp-opt-b',
            target: 'cmp-decision',
            label: dict.studioCompareEdgeSelect,
            edgeKind: 'association',
          },
          {
            id: 'cmp-e5',
            source: 'cmp-tradeoff',
            target: 'cmp-decision',
            label: dict.studioCompareEdgeConverge,
            edgeKind: 'dependency',
          },
        ],
      }
  }
}

/**
 * Build a fresh localized starter diagram for one of the four built-in Graph Workbench templates.
 * @param templateId - Built-in template identifier (`'architecture'`, `'concept-map'`, `'decision-flow'`, or `'comparison'`).
 * @param locale - Active UI locale (`'zh'` or `'en'`, defaults to `'zh'`).
 * @returns Validated, cleanly spaced `nodes`, `edges`, `graphType`, localized `title`, and serializable `graph`.
 */
export function buildGraphTemplate(
  templateId: GraphTemplateId,
  locale: GraphTemplateLocale = 'zh',
): BuiltGraphTemplate {
  const definition = TEMPLATE_BY_ID[templateId]
  const dict = resolveTemplateDictionary(locale)
  const title = dict[definition.titleKey]
  const description = dict[definition.descriptionKey]
  const records = templateRecords(templateId, dict)
  const graph: GraphFile = {
    format: 'avenlo-graph',
    version: 1,
    name: title,
    graphType: definition.graphType,
    nodes: records.nodes,
    edges: records.edges,
  }
  const nodes = toNodes(graph).filter((item): item is GraphNode => item.type === 'graph')
  const edges = toEdges(graph)
  return {
    id: templateId,
    title,
    description,
    graphType: definition.graphType,
    nodes,
    edges,
    graph,
  }
}
