/** Locale bundles for the agent-preset hero chip, header label, and management section. */

import {
  isBuiltInPreset as isUpstreamBuiltInPreset,
  presetDisplayText as upstreamPresetDisplayText,
} from '@deepseek-ai/dsh-agent-preset-registry/display'
import type {
  BuiltInPresetCopyKey,
  PresetDisplaySource,
  PresetDisplayText,
} from '@deepseek-ai/dsh-agent-preset-registry/types'
import { guideEn, guideJa, guideEs, guideFr, guideDe, guideRu, guidePt, guideZh, type PresetGuideKey } from './guide-locales.ts'

/** Locale keys these surfaces render. */
export type AgentPresetSettingsKey =
  | PresetGuideKey
  | 'builtInGroup'
  | 'customGroup'
  | 'seatHint'
  | 'composerSeatHint'
  | 'composerSeatLabel'
  | 'composerNoticeTitle'
  | 'composerNoticeBody'
  | 'headerHint'
  | 'nav'
  | 'sectionIntro'
  | 'setDefault'
  | 'view'
  | 'presetStandardName'
  | 'presetStandardDescription'
  | 'presetChatName'
  | 'presetChatDescription'
  | 'presetSuperAgentName'
  | 'presetSuperAgentDescription'
  | 'presetStudyScaffoldName'
  | 'presetStudyScaffoldDescription'
  | 'presetStudySocraticName'
  | 'presetStudySocraticDescription'
  | 'presetPtcName'
  | 'presetPtcDescription'
  | 'presetMinimalName'
  | 'presetMinimalDescription'
  | 'presetCordisName'
  | 'presetCordisDescription'
  | 'inUse'
  | 'noDescription'
  | 'brokenBadge'
  | 'switchRefused'
  | 'standardUnavailable'
  | 'close'
  | 'creatorDraft'
  | 'createPlugin'
  | 'createPluginDescription'
  | 'createPluginChecking'
  | 'createPluginUnavailable'
  | 'createPluginMissing'

/** English copy. */
export const en: Record<AgentPresetSettingsKey, string> = {
  ...guideEn,
  builtInGroup: 'Built-in', customGroup: 'Custom',
  sectionIntro: 'Choose the agent’s tools and how it works. Use Deep Autonomous mode for everyday tasks, or Creator mode to extend Avenlo.',

  seatHint: 'Choose the agent preset for your new task',
  composerSeatHint: 'Choose the agent preset this task continues with',
  composerSeatLabel: 'Agent preset: {name}',
  composerNoticeTitle: 'You can switch modes before starting the conversation',
  composerNoticeBody:
    'The mode sets the agent’s tools and how it works. Use Deep Autonomous mode to carry out tasks, or Chat mode for conversation and everyday search.',
  headerHint: 'The agent preset chosen when this task started',
  nav: 'Agent presets',

  setDefault: 'Set as new task default',
  view: 'View configuration',

  presetStandardName: 'Standard mode',
  presetStandardDescription:
    'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
  presetChatName: 'Chat mode',
  presetChatDescription:
    'Lightweight conversation with web search. Searches the web and reads links as needed, without reading or changing local files or running commands.',
  presetSuperAgentName: 'Deep Autonomous mode',
  presetSuperAgentDescription:
    'Parallel subagents and batch read-only analysis with fewer interruptions inside sandbox bounds.',
  presetStudyScaffoldName: 'Guided Study mode',
  presetStudyScaffoldDescription:
    '3-step progressive hints with full tools, instant full answers, and next-day review.',
  presetStudySocraticName: 'Socratic Study mode',
  presetStudySocraticDescription:
    'Probing questions and Feynman teach-back with counter-examples and instant answers.',
  presetPtcName: 'Code Execution mode',
  presetPtcDescription:
    'Includes all Standard mode capabilities. Writes small scripts to batch tool calls, then filter, organize, deduplicate, count, or summarize the results.',
  presetMinimalName: 'Minimal mode',
  presetMinimalDescription:
    'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
  presetCordisName: 'Creator mode',
  presetCordisDescription:
    'Customize Avenlo through conversation. Let the agent write plugins that add features or UI, or combine tools and prompts to create your own mode.',

  inUse: 'New task default',

  noDescription: 'No description.',
  brokenBadge: 'Failed to load',

  switchRefused: 'Could not switch to {name}: {reason}',
  standardUnavailable: 'Standard mode is unavailable. Restore it or choose another available mode.',

  close: 'Close',

  creatorDraft: 'Let the agent help me create a preset',
  createPlugin: 'Let the agent create a plugin',
  createPluginDescription: 'Enter Creator mode and make your own Avenlo plugin',
  createPluginChecking: 'Checking whether Creator mode is available',
  createPluginUnavailable: 'Temporarily unavailable. Reopen this menu to retry',
  createPluginMissing: 'Creator mode is not included in this configuration',

}

/** Simplified Chinese copy. */
export const zh: Record<AgentPresetSettingsKey, string> = {
  ...guideZh,
  builtInGroup: '内置', customGroup: '自定义',
  sectionIntro: '选择 Agent 的工具与工作方式：日常任务用「深度自主模式」，扩展 Avenlo 能力用「创造模式」。',

  seatHint: '选择新任务使用的 Agent 预设',
  composerSeatHint: '选择继续本任务使用的 Agent 预设',
  composerSeatLabel: 'Agent 预设：{name}',
  composerNoticeTitle: '开始对话前可以切换模式',
  composerNoticeBody: '会话模式会影响工具调用、工作方式等，执行任务可选用「深度自主模式」，聊天和日常搜索可用「聊天模式」。',
  headerHint: '本任务的 Agent 预设，在任务开始时确定',
  nav: 'Agent 预设',

  setDefault: '设为新任务默认',
  view: '查看配置',

  presetStandardName: '标准模式',
  presetStandardDescription: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
  presetChatName: '聊天模式',
  presetChatDescription:
    '轻量对话与联网检索：按需搜索网页、阅读链接后作答，不读写本地文件，也不运行命令。',
  presetSuperAgentName: '深度自主模式',
  presetSuperAgentDescription:
    '强化并行分工与批量只读分析，减少打扰并严守权限边界。',
  presetStudyScaffoldName: '引导伴学模式',
  presetStudyScaffoldDescription:
    '3 阶渐进提示与工具查证，随时直看完整解析并加入明日复习。',
  presetStudySocraticName: '苏格拉底模式',
  presetStudySocraticDescription:
    '追问与费曼复述引导思考，配合反例查证，随时可直看答案。',
  presetPtcName: '代码执行模式',
  presetPtcDescription: '包含标准模式的全部能力，擅长编写脚本批量调用工具，并对结果进行筛选、整理、去重、统计或汇总。',
  presetMinimalName: '极简模式',
  presetMinimalDescription: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
  presetCordisName: '创造模式',
  presetCordisDescription: '用对话定制 Avenlo：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',

  inUse: '新任务默认',

  noDescription: '暂无描述。',
  brokenBadge: '加载失败',

  switchRefused: '无法切换到「{name}」：{reason}',
  standardUnavailable: '标准模式不可用，请恢复该模式或选择其他可用模式。',

  close: '关闭',

  creatorDraft: '让 Agent 帮我创建预设模式',
  createPlugin: '让 Agent 创建插件',
  createPluginDescription: '进入创造模式，制作属于你的 Avenlo 插件',
  createPluginChecking: '正在确认创造模式是否可用',
  createPluginUnavailable: '暂时不可用，请重新打开菜单重试',
  createPluginMissing: '当前配置未提供创造模式',

}

/** Locale keys resolved for built-in presets rendered by this plugin. */
export type AgentPresetDisplayCopyKey =
  | BuiltInPresetCopyKey
  | 'presetSuperAgentName'
  | 'presetSuperAgentDescription'
  | 'presetStudyScaffoldName'
  | 'presetStudyScaffoldDescription'
  | 'presetStudySocraticName'
  | 'presetStudySocraticDescription'

const AVENLO_BUILT_IN_PRESET_KEYS: Readonly<Partial<Record<string, {
  readonly name: AgentPresetDisplayCopyKey
  readonly description: AgentPresetDisplayCopyKey
}>>> = {
  'super-agent': {
    name: 'presetSuperAgentName',
    description: 'presetSuperAgentDescription',
  },
  'study-scaffold': {
    name: 'presetStudyScaffoldName',
    description: 'presetStudyScaffoldDescription',
  },
  'study-socratic': {
    name: 'presetStudySocraticName',
    description: 'presetStudySocraticDescription',
  },
}

/**
 * Whether a roster row is a built-in preset (upstream or Avenlo-shipped) without custom metadata.
 * @param preset - roster row.
 * @returns true when the preset uses localized built-in copy.
 */
export function isBuiltInPreset(preset: PresetDisplaySource): boolean {
  if (isUpstreamBuiltInPreset(preset)) return true
  return preset.name === undefined && AVENLO_BUILT_IN_PRESET_KEYS[preset.id] !== undefined
}

/**
 * Resolve localized display copy for upstream and Avenlo-shipped built-in presets,
 * keeping user-authored metadata untranslated.
 * @param preset - roster row whose copy is being rendered.
 * @param t - active locale lookup covering built-in preset copy keys.
 * @returns localized copy for a known built-in preset, otherwise declared metadata.
 */
export function presetDisplayText(
  preset: PresetDisplaySource,
  t: (key: AgentPresetDisplayCopyKey) => string,
): PresetDisplayText {
  const keys = preset.name === undefined ? AVENLO_BUILT_IN_PRESET_KEYS[preset.id] : undefined
  if (keys !== undefined) return { name: t(keys.name), description: t(keys.description) }
  return upstreamPresetDisplayText(preset, t)
}

export type { PresetDisplaySource, PresetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/types'

/** Japanese copy, checked against the English keys. */
export const ja = {
  ...guideJa,
  'builtInGroup': '組み込み',
  'customGroup': 'カスタム',
  'sectionIntro': 'エージェントのツールと動作を選択します。日々のタスクにはディープ自律モードを、Avenlo に機能を追加するにはクリエイターモードを使用してください。',
  'seatHint': '新しいタスクで使用するエージェントプリセットを選択',
  'composerSeatHint': 'このタスクを続けるエージェントプリセットを選択',
  'composerSeatLabel': 'エージェントプリセット: {name}',
  'composerNoticeTitle': '会話を始める前にモードを切り替えられます',
  'composerNoticeBody':
    'モードによって、エージェントのツールと動作が変わります。タスクの実行にはディープ自律モードを、会話や日常の検索にはチャットモードを使用してください。',
  'headerHint': 'このタスクの開始時に選択されたエージェントプリセット',
  'nav': 'エージェントプリセット',
  'setDefault': '新しいタスクの既定に設定',
  'view': '設定を表示',
  'presetStandardName': '標準モード',
  'presetStandardDescription': 'コード、ファイル、情報を扱います。検索、編集、ターミナルコマンドなどのツールを必要に応じて利用でき、ほとんどのタスクに適しています。',
  'presetChatName': 'チャットモード',
  'presetChatDescription':
    '軽快な会話とウェブ検索に対応します。必要に応じてウェブ検索やリンクの読み取りを行って回答し、ファイルの読み書きやコマンドの実行は行いません。',
  'presetSuperAgentName': 'ディープ自律モード',
  'presetSuperAgentDescription':
    '標準モードを基盤に深い自律実行を強化します。並列サブエージェントで作業を分担し、一括の読み取り専用分析を優先して中断を最小限に抑えながら、サンドボックスと権限の境界を厳守します。',
  'presetStudyScaffoldName': 'ガイド付き学習モード',
  'presetStudyScaffoldDescription':
    '3段階のヒントで段階的に導き、全標準ツールによる検証と、すぐ完全な解説・翌日の間隔復習へ進む逃げ道を備えます。',
  'presetStudySocraticName': 'ソクラテス学習モード',
  'presetStudySocraticDescription':
    '鋭い問いかけとファインマン説明で自分で考える力を引き出し、知識ベースや反例実験台で誤った直感を丁寧に検証します。',
  'presetPtcName': 'コード実行モード',
  'presetPtcDescription': '標準モードのすべての機能を含みます。コードでツールを一括呼び出しし、結果を絞り込み・整理・重複排除・集計・要約するタスクに適しています。',
  'presetMinimalName': '最小モード',
  'presetMinimalDescription': 'エージェントはターミナルと画像読み取りを使用し、コンテキスト圧縮にも対応します。基本的な性能のテストや比較に役立ちます。',
  'presetCordisName': 'クリエイターモード',
  'presetCordisDescription': '会話を通じて Avenlo をカスタマイズします。機能や UI を追加するプラグインをエージェントに書かせたり、ツールとプロンプトを組み合わせて独自のモードを作成したりできます。',
  'inUse': '新しいタスクの既定',
  'noDescription': '説明はありません。',
  'brokenBadge': '読み込みに失敗',
  'switchRefused': '{name} に切り替えられませんでした: {reason}',
  'standardUnavailable': '標準モードは利用できません。復元するか、利用可能な別のモードを選択してください。',
  'close': '閉じる',
  'creatorDraft': 'エージェントにプリセット作成を手伝ってもらう',
  'createPlugin': 'エージェントにプラグインを作成してもらう',
  'createPluginDescription': 'クリエイターモードに入り、独自の Avenlo プラグインを作成',
  'createPluginChecking': 'クリエイターモードが利用可能か確認中',
  'createPluginUnavailable': '一時的に利用できません。このメニューを開き直して再試行してください',
  'createPluginMissing': 'この構成にはクリエイターモードが含まれていません',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  ...guideEs,
  builtInGroup: 'Incorporado', customGroup: 'personalizado',
  sectionIntro: 'Elija las herramientas del agente y cómo funciona. Utilice el modo autónomo profundo para las tareas diarias o el modo Creador para agregar capacidades a Avenlo.',

  seatHint: 'Elija el agente preestablecido para su nueva tarea',
  composerSeatHint: 'Elija el agente preestablecido con el que continúa esta tarea',
  composerSeatLabel: 'Agente preestablecido: {name}',
  composerNoticeTitle: 'Puede cambiar de modo antes de iniciar la conversación',
  composerNoticeBody:
    'El modo define las herramientas del agente y cómo funciona. Utilice el modo autónomo profundo para realizar tareas o el modo Chat para conversar y hacer búsquedas cotidianas.',
  headerHint: 'El agente preestablecido elegido cuando comenzó esta tarea',
  nav: 'Ajustes preestablecidos del agente',

  setDefault: 'Establecer como nueva tarea predeterminada',
  view: 'Ver configuración',

  presetStandardName: 'Modo estándar',
  presetStandardDescription:
    'Trabaje con código, archivos e información. Adecuado para la mayoría de las tareas, con búsqueda, edición, comandos de terminal y otras herramientas disponibles según sea necesario.',
  presetChatName: 'Modo chat',
  presetChatDescription:
    'Conversación ligera con búsqueda web. El agente busca en la web y lee enlaces cuando hace falta; no lee ni modifica archivos ni ejecuta comandos.',
  presetSuperAgentName: 'Modo autónomo profundo',
  presetSuperAgentDescription:
    'Basado en el modo Estándar para una ejecución autónoma profunda. Coordina subagentes en paralelo, prioriza el análisis por lotes de solo lectura, minimiza interrupciones y respeta estrictamente los límites de permisos y sandbox.',
  presetStudyScaffoldName: 'Modo Estudio guiado',
  presetStudyScaffoldDescription:
    'Aprende con pistas progresivas de 3 pasos, todas las herramientas estándar para verificar con evidencia y acceso inmediato a la solución completa y al repaso espaciado.',
  presetStudySocraticName: 'Modo Estudio socrático',
  presetStudySocraticDescription:
    'Razona paso a paso con preguntas focalizadas y explicación Feynman, todas las herramientas estándar, contraejemplos y opción para ver la respuesta.',
  presetPtcName: 'Modo de ejecución de código',
  presetPtcDescription:
    'Incluye todas las capacidades del modo Estándar. Más adecuado para tareas que llaman a herramientas en lotes y luego filtran, organizan, deduplican, cuentan o resumen los resultados.',
  presetMinimalName: 'modo mínimo',
  presetMinimalDescription:
    'El agente utiliza un terminal y lectura de imágenes, con compactación de contexto. Útil para probar y comparar su rendimiento básico.',
  presetCordisName: 'Modo creador',
  presetCordisDescription:
    'Personaliza Avenlo a través de la conversación. Deje que el agente escriba complementos que agreguen funciones o interfaz de usuario, o combine herramientas e indicaciones para crear su propio modo.',

  inUse: 'Nueva tarea predeterminada',

  noDescription: 'Sin descripción.',
  brokenBadge: 'No se pudo cargar',

  switchRefused: 'No se pudo cambiar a {name}: {reason}',
  standardUnavailable: 'El modo estándar no está disponible. Restáuralo o elige otro modo disponible.',

  close: 'Cerrar',

  creatorDraft: 'Deja que el agente me ayude a crear un preset',
  createPlugin: 'Deje que el agente cree un complemento',
  createPluginDescription: 'Ingrese al modo Creador y cree su propio complemento Avenlo',
  createPluginChecking: 'Comprobando si el modo Creador está disponible',
  createPluginUnavailable: 'Temporalmente no disponible. Vuelve a abrir este menú para volver a intentarlo.',
  createPluginMissing: 'El modo creador no está incluido en esta configuración.',

} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  ...guideFr,
  builtInGroup: 'Intégré', customGroup: 'Personnalisé',
  sectionIntro: 'Choisissez les outils de l’agent et son fonctionnement. Utilisez le mode autonome approfondi pour les tâches quotidiennes ou le mode Créateur pour ajouter des fonctionnalités à Avenlo.',

  seatHint: "Choisissez le préréglage d'agent pour votre nouvelle tâche",
  composerSeatHint: "Choisissez le préréglage d'agent avec lequel cette tâche continue",
  composerSeatLabel: "Préréglage d'agent : {name}",
  composerNoticeTitle: 'Vous pouvez changer de mode avant de commencer la conversation',
  composerNoticeBody:
    'Le mode définit les outils de l’agent et son fonctionnement. Utilisez le mode autonome approfondi pour réaliser des tâches ou le mode Discussion pour converser et faire des recherches courantes.',
  headerHint: "Le préréglage d'agent choisi au démarrage de cette tâche",
  nav: "Préréglages d'agent",

  setDefault: 'Définir comme nouvelle tâche par défaut',
  view: 'Afficher la configuration',

  presetStandardName: 'Mode standard',
  presetStandardDescription:
    'Travaillez avec du code, des fichiers et des informations. Convient à la plupart des tâches, avec recherche, édition, commandes de terminal et autres outils disponibles selon les besoins.',
  presetChatName: 'Mode discussion',
  presetChatDescription:
    "Conversation légère avec recherche web. L'agent recherche sur le web et lit des liens au besoin ; il ne lit ni ne modifie de fichiers et n'exécute aucune commande.",
  presetSuperAgentName: 'Mode autonome approfondi',
  presetSuperAgentDescription:
    "Construit sur le mode Standard pour une exécution autonome approfondie. Coordonne des sous-agents en parallèle, privilégie l'analyse par lots en lecture seule, limite les interruptions et respecte strictement les limites du bac à sable et des autorisations.",
  presetStudyScaffoldName: 'Mode Étude guidée',
  presetStudyScaffoldDescription:
    'Apprenez avec des indices progressifs en 3 étapes, tous les outils standard pour vérifier par les faits et un accès direct à la solution complète et à la révision espacée.',
  presetStudySocraticName: 'Mode Étude socratique',
  presetStudySocraticDescription:
    'Raisonnez étape par étape par des questions ciblées et l’explication Feynman, avec outils complets, contre-exemples et accès à la réponse sur demande.',
  presetPtcName: 'Mode exécution de code',
  presetPtcDescription:
    'Inclut toutes les fonctionnalités du mode Standard. Mieux adapté aux tâches qui appellent des outils par lots, puis filtrent, organisent, dédupliquent, comptent ou résument les résultats.',
  presetMinimalName: 'Mode minimal',
  presetMinimalDescription:
    "L'agent utilise un terminal et une lecture d'image, avec compactage du contexte. Utile pour tester et comparer ses performances de base.",
  presetCordisName: 'Mode Créateur',
  presetCordisDescription:
    "Personnalisez Avenlo via la conversation. Laissez l'agent écrire des plugins qui ajoutent des fonctionnalités ou une interface utilisateur, ou combinez des outils et des invites pour créer votre propre mode.",

  inUse: 'Nouvelle tâche par défaut',

  noDescription: 'Aucune description.',
  brokenBadge: 'Échec du chargement',

  switchRefused: 'Impossible de passer à {name} : {reason}',
  standardUnavailable: "Le mode standard n'est pas disponible. Restaurez-le ou choisissez un autre mode disponible.",

  close: 'Fermer',

  creatorDraft: "Laissez l'agent m'aider à créer un préréglage",
  createPlugin: "Laissez l'agent créer un plugin",
  createPluginDescription: 'Entrez en mode Créateur et créez votre propre plugin Avenlo',
  createPluginChecking: 'Vérifier si le mode Créateur est disponible',
  createPluginUnavailable: 'Temporairement indisponible. Rouvrez ce menu pour réessayer',
  createPluginMissing: "Le mode Créateur n'est pas inclus dans cette configuration",

} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  ...guideDe,
  builtInGroup: 'Eingebaut', customGroup: 'Benutzerdefiniert',
  sectionIntro: 'Wählen Sie die Tools des Agenten und deren Funktionsweise aus. Verwenden Sie den tiefen autonomen Modus für alltägliche Aufgaben oder den Creator-Modus, um Avenlo Funktionen hinzuzufügen.',

  seatHint: 'Wählen Sie die Agentenvoreinstellung für Ihre neue Aufgabe',
  composerSeatHint: 'Wählen Sie die Agentenvoreinstellung, mit der diese Aufgabe fortgesetzt wird',
  composerSeatLabel: 'Agentenvoreinstellung: {name}',
  composerNoticeTitle: 'Sie können den Modus wechseln, bevor Sie die Unterhaltung beginnen',
  composerNoticeBody:
    'Der Modus legt die Tools des Agenten und seine Arbeitsweise fest. Verwenden Sie den tiefen autonomen Modus für Aufgaben oder den Chatmodus für Unterhaltungen und alltägliche Suchen.',
  headerHint: 'Die Agentenvoreinstellung, die beim Start dieser Aufgabe ausgewählt wurde',
  nav: 'Agentenvoreinstellungen',

  setDefault: 'Als Standard für neue Aufgabe festlegen',
  view: 'Konfiguration anzeigen',

  presetStandardName: 'Standardmodus',
  presetStandardDescription:
    'Arbeiten Sie mit Code, Dateien und Informationen. Geeignet für die meisten Aufgaben, da bei Bedarf Suche, Bearbeitung, Terminalbefehle und andere Tools verfügbar sind.',
  presetChatName: 'Chatmodus',
  presetChatDescription:
    'Leichtes Gespräch mit Websuche. Der Agent sucht bei Bedarf im Web und liest Links; er liest und ändert keine Dateien und führt keine Befehle aus.',
  presetSuperAgentName: 'Tiefer autonomer Modus',
  presetSuperAgentDescription:
    'Baut auf dem Standardmodus für tiefe autonome Ausführung auf. Koordiniert parallele Subagenten, priorisiert schreibgeschützte Stapelanalysen, minimiert Unterbrechungen und hält Sandbox- sowie Berechtigungsgrenzen strikt ein.',
  presetStudyScaffoldName: 'Geführter Lernmodus',
  presetStudyScaffoldDescription:
    'Lerne mit einer 3-stufigen Hinweistreppe, allen Standardwerkzeugen für belastbare Prüfung sowie direktem Zugang zur vollständigen Lösung und gezielten Wiederholung am nächsten Tag.',
  presetStudySocraticName: 'Sokratischer Lernmodus',
  presetStudySocraticDescription:
    'Erarbeite Lösungen durch gezielte Rückfragen und Feynman-Erklärungen mit vollem Werkzeugsatz, Gegenbeispielen und direkter Antwortoption.',
  presetPtcName: 'Code-Ausführungsmodus',
  presetPtcDescription:
    'Beinhaltet alle Funktionen des Standardmodus. Besser geeignet für Aufgaben, bei denen Tools stapelweise aufgerufen und die Ergebnisse dann gefiltert, organisiert, dedupliziert, gezählt oder zusammengefasst werden.',
  presetMinimalName: 'Minimalmodus',
  presetMinimalDescription:
    'Der Agent verwendet ein Terminal und das Lesen von Bildern mit Kontextkomprimierung. Nützlich zum Testen und Vergleichen der Grundleistung.',
  presetCordisName: 'Erstellermodus',
  presetCordisDescription:
    'Passen Sie Avenlo durch Gespräche an. Lassen Sie den Agenten Plugins schreiben, die Funktionen oder Benutzeroberflächen hinzufügen, oder kombinieren Sie Tools und Eingabeaufforderungen, um Ihren eigenen Modus zu erstellen.',

  inUse: 'Neuer Aufgabenstandard',

  noDescription: 'Keine Beschreibung.',
  brokenBadge: 'Laden fehlgeschlagen',

  switchRefused: 'Konnte nicht zu {name} wechseln: {reason}',
  standardUnavailable: 'Der Standardmodus ist nicht verfügbar. Stellen Sie es wieder her oder wählen Sie einen anderen verfügbaren Modus.',

  close: 'Schließen',

  creatorDraft: 'Lassen Sie sich vom Agenten beim Erstellen einer Voreinstellung helfen',
  createPlugin: 'Lassen Sie den Agenten ein Plugin erstellen',
  createPluginDescription: 'Wechseln Sie in den Erstellermodus und erstellen Sie Ihr eigenes Avenlo-Plugin',
  createPluginChecking: 'Prüfen, ob der Creator-Modus verfügbar ist',
  createPluginUnavailable: 'Vorübergehend nicht verfügbar. Öffnen Sie dieses Menü erneut, um es erneut zu versuchen',
  createPluginMissing: 'Der Creator-Modus ist in dieser Konfiguration nicht enthalten',

} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  ...guideRu,
  builtInGroup: 'Встроенный', customGroup: 'Пользовательский',
  sectionIntro: 'Выберите инструменты агента и то, как он работает. Используйте глубокий автономный режим для повседневных задач или режим создателя, чтобы расширить возможности Avenlo.',

  seatHint: 'Выберите пресет агента для вашей новой задачи',
  composerSeatHint: 'Выберите пресет агента, с которым продолжится эта задача',
  composerSeatLabel: 'Пресет агента: {name}',
  composerNoticeTitle: 'Перед началом диалога можно сменить режим',
  composerNoticeBody:
    'Режим определяет инструменты агента и то, как он работает. Используйте глубокий автономный режим для выполнения задач или режим чата для общения и повседневного поиска.',
  headerHint: 'Пресет агента, выбранный при запуске этой задачи',
  nav: 'Пресеты агента',

  setDefault: 'Сделать по умолчанию для новых задач',
  view: 'Посмотреть конфигурацию',

  presetStandardName: 'Стандартный режим',
  presetStandardDescription:
    'Работает с кодом, файлами и информацией. Подходит для большинства задач: поиск, редактирование, команды терминала и другие инструменты доступны по мере необходимости.',
  presetChatName: 'Режим чата',
  presetChatDescription:
    'Легкий диалог с поиском в интернете. Агент при необходимости ищет в сети и читает ссылки; он не читает и не изменяет файлы и не выполняет команды.',
  presetSuperAgentName: 'Глубокий автономный режим',
  presetSuperAgentDescription:
    'Построен на базе стандартного режима для глубокого автономного выполнения. Координирует параллельных субагентов, отдает приоритет пакетному анализу только для чтения, сводит прерывания к минимуму и строго соблюдает границы песочницы и разрешений.',
  presetStudyScaffoldName: 'Режим учёбы с подсказками',
  presetStudyScaffoldDescription:
    'Обучение с 3-ступенчатыми подсказками, полным набором стандартных инструментов для проверки фактами и быстрым переходом к полному ответу и интервальному повторению.',
  presetStudySocraticName: 'Сократовский режим',
  presetStudySocraticDescription:
    'Пошаговые рассуждения через точные вопросы и метод Фейнмана со всеми инструментами, контрпримерами и показом полного ответа по запросу.',
  presetPtcName: 'Режим выполнения кода',
  presetPtcDescription:
    'Включает все возможности стандартного режима. Лучше подходит для задач, которые вызывают инструменты в пакетном режиме, а затем фильтруют, упорядочивают, очищают от дубликатов, подсчитывают или обобщают результаты.',
  presetMinimalName: 'Минимальный режим',
  presetMinimalDescription:
    'Агент использует терминал и чтение изображений, а также поддерживает сжатие контекста. Полезно для тестирования и сравнения его базовой производительности.',
  presetCordisName: 'Режим создателя',
  presetCordisDescription:
    'Позволяет настраивать Avenlo в диалоге. Агент может писать плагины, которые добавляют функции или элементы интерфейса, а также комбинировать инструменты и промпты, чтобы создать ваш собственный режим.',

  inUse: 'По умолчанию для новых задач',

  noDescription: 'Нет описания.',
  brokenBadge: 'Не удалось загрузить',

  switchRefused: 'Не удалось переключиться на {name}: {reason}',
  standardUnavailable: 'Стандартный режим недоступен. Восстановите его или выберите другой доступный режим.',

  close: 'Закрыть',

  creatorDraft: 'Создать пресет с помощью агента',
  createPlugin: 'Создать плагин с помощью агента',
  createPluginDescription: 'Войдите в режим создателя и создайте свой собственный плагин Avenlo',
  createPluginChecking: 'Проверка доступности режима создателя',
  createPluginUnavailable: 'Временно недоступно. Откройте это меню еще раз, чтобы повторить попытку',
  createPluginMissing: 'Режим создателя не включен в эту конфигурацию',

} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  ...guidePt,
  builtInGroup: 'Integrado', customGroup: 'Personalizado',
  sectionIntro: 'Escolha as ferramentas do agente e como funciona. Use o modo autônomo profundo para tarefas diárias ou o modo Criador para adicionar recursos ao Avenlo.',

  seatHint: 'Escolha a predefinição de agente para sua nova tarefa',
  composerSeatHint: 'Escolha a predefinição de agente com a qual esta tarefa continua',
  composerSeatLabel: 'Predefinição de agente: {name}',
  composerNoticeTitle: 'Você pode trocar de modo antes de começar a conversa',
  composerNoticeBody:
    'O modo define as ferramentas do agente e como ele funciona. Use o modo autônomo profundo para executar tarefas ou o modo de conversa para conversar e fazer buscas do dia a dia.',
  headerHint: 'A predefinição do agente escolhida quando esta tarefa foi iniciada',
  nav: 'Predefinições de agente',

  setDefault: 'Definir como nova tarefa padrão',
  view: 'Ver configuração',

  presetStandardName: 'Modo padrão',
  presetStandardDescription:
    'Trabalhe com código, arquivos e informações. Adequado para a maioria das tarefas, com pesquisa, edição, comandos de terminal e outras ferramentas disponíveis conforme necessário.',
  presetChatName: 'Modo de conversa',
  presetChatDescription:
    'Conversa leve com busca na web. O agente pesquisa na web e lê links quando necessário; ele não lê nem altera arquivos e não executa comandos.',
  presetSuperAgentName: 'Modo autônomo profundo',
  presetSuperAgentDescription:
    'Baseado no modo Padrão para execução autônoma profunda. Coordena subagentes em paralelo, prioriza análises em lote somente leitura, minimiza interrupções e respeita rigorosamente os limites de sandbox e permissões.',
  presetStudyScaffoldName: 'Modo Estudo guiado',
  presetStudyScaffoldDescription:
    'Aprenda com dicas progressivas em 3 etapas, todas as ferramentas padrão para verificar com evidências e saída rápida para a resposta completa e revisão espaçada.',
  presetStudySocraticName: 'Modo Estudo socrático',
  presetStudySocraticDescription:
    'Raciocine passo a passo com perguntas direcionadas e explicação Feynman, com ferramentas completas, contraexemplos e opção de ver a resposta.',
  presetPtcName: 'Modo de execução de código',
  presetPtcDescription:
    'Inclui todos os recursos do modo Padrão. Mais adequado para tarefas que chamam ferramentas em lotes e depois filtram, organizam, desduplicam, contam ou resumem os resultados.',
  presetMinimalName: 'Modo mínimo',
  presetMinimalDescription:
    'O agente utiliza terminal e leitura de imagens, com compactação de contexto. Útil para testar e comparar seu desempenho básico.',
  presetCordisName: 'Modo criador',
  presetCordisDescription:
    'Personalize o Avenlo por meio de conversa. Deixe o agente escrever plug-ins que adicionem recursos ou UI, ou combine ferramentas e prompts para criar seu próprio modo.',

  inUse: 'Novo padrão de tarefa',

  noDescription: 'Nenhuma descrição.',
  brokenBadge: 'Falha ao carregar',

  switchRefused: 'Não foi possível mudar para {name}: {reason}',
  standardUnavailable: 'O modo padrão não está disponível. Restaure-o ou escolha outro modo disponível.',

  close: 'Fechar',

  creatorDraft: 'Deixe o agente me ajudar a criar uma predefinição',
  createPlugin: 'Deixe o agente criar um plugin',
  createPluginDescription: 'Entre no modo Criador e crie seu próprio plug-in Avenlo',
  createPluginChecking: 'Verificando se o modo Criador está disponível',
  createPluginUnavailable: 'Temporariamente indisponível. Reabra este menu para tentar novamente',
  createPluginMissing: 'O modo criador não está incluído nesta configuração',

} satisfies Record<keyof typeof en, string>
