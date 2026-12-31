/** Curated help dictionaries for the Guided Study and Socratic Study presets across all 8 locales. */

/** English guide strings for the Guided Study and Socratic Study presets. */
export const studyGuideEn = {
  guideStudyScaffoldIntro: 'Choose Guided Study mode for learning a new topic with progressive hints, real code or knowledge-base checks, and an instant escape hatch to the full answer.',
  guideStudyScaffoldExplanation: [
    '### 3-step hint ladder',
    'Starts with one sentence of core intuition or a guiding question, steps up to a minimal counter-example or single-step hint when stuck, and reveals the full derivation whenever needed.',
    '### Evidence before agreement',
    'Uses the full standard toolset—local files, terminal checks, knowledge base citations, interactive sandboxes, and concept graphs—to gently test wrong assumptions instead of agreeing blindly.',
    '### Escape hatch to spaced review',
    'Ask directly for the answer at any time to see the complete derivation right away and queue the topic for next-day spaced review.',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### Learn a tough concept with hints',
    '> Walk me through why softmax subtracts the maximum logit before exponentiating. Give me intuition first and let me try before showing the proof.',
    'Expected output: a brief intuition cue and guiding question, with full code or interactive verification when you want it.',
  ].join('\n\n'),
  guideStudySocraticIntro: 'Choose Socratic Study mode when you want to reason step by step, predict outcomes, or practice Feynman teach-back before seeing the full derivation.',
  guideStudySocraticExplanation: [
    '### Probing questions first',
    'Invites you to explain your reasoning or predict the result in your own words before revealing complete derivations, adapting each question to your exact sticking point.',
    '### Evidence-backed counter-examples',
    'Keeps the full standard toolset so it can cite local materials or build interactive counter-examples when an intuition breaks down.',
    '### Respects your pace',
    'If you explicitly ask for the full answer, it provides the complete explanation immediately and suggests saving the card for next-day spaced review.',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### Run a Feynman teach-back',
    '> Let me explain how binary search loop invariants work in my own words, then probe any blind spots with one focused question at a time.',
    'Expected output: targeted follow-up questions that expose edge-case gaps before summarizing the rule.',
  ].join('\n\n'),
}

/** Shared dictionary keys for study preset help text across shipped locales. */
export type StudyPresetGuideKey = keyof typeof studyGuideEn

/** Simplified Chinese guide strings for the Guided Study and Socratic Study presets. */
export const studyGuideZh: Record<StudyPresetGuideKey, string> = {
  guideStudyScaffoldIntro: '新建学习任务时选择「引导伴学模式」，获得 3 阶渐进提示、真实代码与知识库查证，以及随时直看完整解析的逃生舱。',
  guideStudyScaffoldExplanation: [
    '### 3 阶渐进提示梯',
    '先给一句核心直觉或引导追问；卡壳时再给最小反例或单步脚手架；需要时随时完整展开推导。',
    '### 先求证再结论 + 完整工具能力',
    '保留完整标准工具（本地文件、终端校验、知识库引用、交互实验台与概念图谱），用真实证据温和证伪错误直觉，绝不盲从附和。',
    '### 优雅逃生舱',
    '只要你主动要求直接看答案，立即给出清晰完整推导，并温和提示一键加入明日间隔复习。',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### 渐进理解核心概念',
    '> 带我理解为什么 softmax 计算前要减去最大 logit。先给我一个直觉提示，让我自己试着推一步。',
    '预期产出：一句直觉提示与引导追问；需要时随时补齐代码验证或交互实验台。',
    '### 结合本地资料分步排错',
    '> 我在练习题里把动态规划的状态转移写错了，先别直接改答案，帮我查一下笔记里的约束并给一个最小反例。',
    '预期产出：引用你笔记中的关键前提，并构造一个能暴露漏洞的最小反例，方便自己修正。',
  ].join('\n\n'),
  guideStudySocraticIntro: '选择「苏格拉底模式」，先用自己的话推理、预测结果或做费曼复述，再在针对性追问中补齐盲区。',
  guideStudySocraticExplanation: [
    '### 追问与复述先行',
    '在揭示完整推导前，先邀请你说出思路、预测输出或用大白话费曼复述，顺着你的真实卡点逐阶追问。',
    '### 证据驱动反例',
    '保留完整标准工具，可查阅本地知识库原文或构建最小交互反例，温和检验错误假设。',
    '### 随时直看解答',
    '若你明确要求查看完整答案，会立即尊重并给出完整推导，同时建议一键加入明日间隔复习。',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### 发起费曼复述',
    '> 我想用自己的话讲一遍二分查找的循环不变量，请一次只问一个问题，帮我揪出边界漏洞。',
    '预期产出：直击边界漏洞的连续追问，并在你理清后再一起提炼结论。',
    '### 先预测结果再核验',
    '> 给我看一段容易踩坑的异步代码，先让我预测打印顺序，再根据我的回答逐步追问并运行验证。',
    '预期产出：根据你的预测定位误区，并在你确认后用真实执行输出对照收束。',
  ].join('\n\n'),
}

/** Japanese guide strings for the Guided Study and Socratic Study presets. */
export const studyGuideJa = {
  guideStudyScaffoldIntro: '段階的なヒント、コードや知識ベースでの検証、すぐ解答を見られるエスケープハッチを備えた学習には「ガイド付き学習モード」を選びます。',
  guideStudyScaffoldExplanation: [
    '### 3段階ヒントラダー',
    'まず直感や問いかけを示し、詰まったら最小の反例や一歩のヒント、必要なら完全な導出を展開します。',
    '### 証拠を優先するフルツール検証',
    '標準の全ツール（ファイル、ターミナル、知識ベース、実験台、グラフ）を活かし、誤った直感に迎合せず証拠で優しく検証します。',
    '### 復習への導線',
    '直接答えを求めたらすぐ完全な解説を返し、翌日の間隔復習への追加を提案します。',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### ヒント付きで理解を深める',
    '> softmax が指数計算前に最大 logit を引く理由を、まず直感のヒントから教えてください。',
    '期待される出力: 短い直感と問いかけ、必要に応じてコード検証や実験台。',
  ].join('\n\n'),
  guideStudySocraticIntro: '完全な解説を見る前に、自分の言葉で推論・予測・ファインマン説明を行いたいときは「ソクラテス学習モード」を選びます。',
  guideStudySocraticExplanation: [
    '### 問いかけと自己説明を優先',
    '導出を明かす前に考え方や予測を尋ね、実際の詰まりポイントに合わせて一歩ずつ問いを重ねます。',
    '### 証拠に基づく反例',
    '知識ベースの引用や対話型サンドボックスで、誤った前提を丁寧に反証します。',
    '### いつでも解答を表示',
    '完全な答えを明示的に求めればすぐ解説し、翌日の間隔復習への追加を提案します。',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### ファインマン説明を練習する',
    '> 二分探索のループ不変条件を自分の言葉で説明するので、抜けを1問ずつ質問してください。',
    '期待される出力: 境界条件の盲点を突く的確な追問。',
  ].join('\n\n'),
} satisfies typeof studyGuideEn

/** Spanish guide strings for the Guided Study and Socratic Study presets. */
export const studyGuideEs = {
  guideStudyScaffoldIntro: 'Elija el modo Estudio guiado para aprender con pistas progresivas, verificación real con herramientas y acceso inmediato a la solución completa.',
  guideStudyScaffoldExplanation: [
    '### Escalera de 3 pistas',
    'Empieza con una intuición breve o una pregunta guía, pasa a un contraejemplo mínimo si te bloqueas y desarrolla la derivación completa cuando haga falta.',
    '### Sin complacencia y con todas las herramientas',
    'Conserva todo el conjunto estándar de herramientas para verificar ideas con código, citas de la base de conocimiento, laboratorios interactivos y grafos.',
    '### Escape hacia repaso espaciado',
    'Si pides la respuesta directamente, la muestra completa al instante y sugiere añadir el tema al repaso espaciado de mañana.',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### Aprender con pistas',
    '> Explícame por qué softmax resta el logit máximo antes de exponenciar. Empieza con una intuición y déjame intentar el primer paso.',
    'Resultado esperado: una pista intuitiva y una pregunta guía, con verificación en código cuando la pidas.',
  ].join('\n\n'),
  guideStudySocraticIntro: 'Elija el modo Estudio socrático para razonar paso a paso, predecir resultados o practicar la técnica Feynman antes de ver la derivación completa.',
  guideStudySocraticExplanation: [
    '### Preguntas y explicación propia primero',
    'Invita a expresar tu razonamiento antes de revelar la solución completa, adaptando cada pregunta al punto exacto donde surge la duda.',
    '### Contraejemplos con evidencia',
    'Usa las herramientas estándar para citar materiales locales o construir contraejemplos interactivos cuando falla una intuición.',
    '### Respeta tu ritmo',
    'Cuando pides explícitamente la respuesta completa, la entrega de inmediato y sugiere guardarla para el repaso espaciado de mañana.',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### Practicar explicación Feynman',
    '> Déjame explicar el invariante de la búsqueda binaria con mis palabras y hazme una pregunta a la vez para detectar huecos.',
    'Resultado esperado: preguntas focalizadas que exponen errores de borde.',
  ].join('\n\n'),
} satisfies typeof studyGuideEn

/** French guide strings for the Guided Study and Socratic Study presets. */
export const studyGuideFr = {
  guideStudyScaffoldIntro: 'Choisissez le mode Étude guidée pour apprendre avec des indices progressifs, des vérifications réelles et un accès immédiat à la solution complète.',
  guideStudyScaffoldExplanation: [
    '### Échelle de 3 indices',
    'Commence par une intuition clé ou une question directrice, propose un contre-exemple minimal en cas de blocage, puis détaille la démonstration complète si besoin.',
    '### Anti-complaisance et outils complets',
    'Conserve tous les outils standard pour tester les idées par le code, citer la base locale, créer des démonstrations interactives ou des graphes.',
    '### Sortie vers la révision espacée',
    'Demandez directement la réponse à tout moment pour obtenir la démonstration complète et l’ajouter à la révision espacée du lendemain.',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### Comprendre par étapes',
    '> Aide-moi à comprendre pourquoi softmax soustrait le logit maximal avant l’exponentielle. Donne-moi d’abord une intuition.',
    'Résultat attendu : une intuition courte et une question, avec vérification par le code si nécessaire.',
  ].join('\n\n'),
  guideStudySocraticIntro: 'Choisissez le mode Étude socratique pour raisonner étape par étape, prédire les résultats ou pratiquer l’explication Feynman avant de voir la réponse complète.',
  guideStudySocraticExplanation: [
    '### Questions ciblées d’abord',
    'Vous invite à formuler votre raisonnement avant de révéler la démonstration, en ciblant précisément votre point de blocage.',
    '### Contre-exemples étayés',
    'Utilise les outils standard pour citer vos sources locales ou créer des contre-exemples interactifs.',
    '### Respecte votre rythme',
    'Si vous demandez explicitement la réponse complète, elle est fournie immédiatement avec une suggestion d’ajout à la révision espacée du lendemain.',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### Explication Feynman',
    '> Laisse-moi expliquer l’invariant de la recherche dichotomique avec mes mots, puis pose une seule question ciblée à la fois.',
    'Résultat attendu : des questions précises révélant les cas limites oubliés.',
  ].join('\n\n'),
} satisfies typeof studyGuideEn

/** German guide strings for the Guided Study and Socratic Study presets. */
export const studyGuideDe = {
  guideStudyScaffoldIntro: 'Wählen Sie den geführten Lernmodus für schrittweise Hinweise, echte Werkzeugprüfungen und jederzeitigen direkten Zugriff auf die vollständige Lösung.',
  guideStudyScaffoldExplanation: [
    '### 3-stufige Hinweistreppe',
    'Startet mit einer Kernintuition oder Leitfrage, ergänzt bei Bedarf ein minimales Gegenbeispiel und zeigt auf Wunsch die vollständige Herleitung.',
    '### Keine Schmeichelei, volle Werkzeuge',
    'Behält alle Standardwerkzeuge bei, um falsche Intuitionen mit Code, Wissensbasis-Zitaten, interaktiven Laboren und Graphen behutsam zu prüfen.',
    '### Direkter Weg in die Wiederholung',
    'Wer direkt nach der Lösung fragt, erhält sie sofort vollständig und kann das Thema für die morgige Wiederholung vormerken.',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### Konzept mit Hinweisen lernen',
    '> Erkläre mir schrittweise, warum softmax vor dem Potenzieren den maximalen Logit abzieht. Gib mir zuerst nur eine Intuition.',
    'Erwartete Ausgabe: kurze Intuition und Leitfrage, bei Bedarf mit Code-Prüfung.',
  ].join('\n\n'),
  guideStudySocraticIntro: 'Wählen Sie den sokratischen Lernmodus, um selbst zu schließen, Ergebnisse vorherzusagen oder per Feynman-Methode zu erklären, bevor die Lösung gezeigt wird.',
  guideStudySocraticExplanation: [
    '### Gezielte Rückfragen zuerst',
    'Lässt dich deinen Gedankengang formulieren, bevor die vollständige Herleitung erscheint, und passt jede Frage an deine genaue Lücke an.',
    '### Belegte Gegenbeispiele',
    'Nutzt lokale Wissensquellen oder interaktive Gegenbeispiele, wenn eine Annahme nicht trägt.',
    '### Dein Tempo zählt',
    'Auf ausdrücklichen Wunsch folgt die vollständige Antwort sofort samt Vorschlag für die morgige Wiederholung.',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### Feynman-Erklärung üben',
    '> Ich erkläre die Schleifeninvariante der binären Suche in eigenen Worten; stelle mir nacheinander gezielte Rückfragen zu Randfällen.',
    'Erwartete Ausgabe: präzise Rückfragen, die Denkfehler bei Grenzfällen sichtbar machen.',
  ].join('\n\n'),
} satisfies typeof studyGuideEn

/** Russian guide strings for the Guided Study and Socratic Study presets. */
export const studyGuideRu = {
  guideStudyScaffoldIntro: 'Выберите режим «Учёба с подсказками» для пошаговых наводок, проверки кодом и базой знаний, а также мгновенного доступа к полному решению.',
  guideStudyScaffoldExplanation: [
    '### 3-ступенчатая лестница подсказок',
    'Сначала даёт ключевую интуицию или наводящий вопрос, при затруднении — минимальный контрпример, а при необходимости — полный вывод.',
    '### Без лести и со всеми инструментами',
    'Сохраняет весь стандартный набор инструментов для проверки гипотез кодом, цитатами из базы знаний, интерактивными лабораториями и графами.',
    '### Быстрый выход к интервальному повторению',
    'Если сразу попросить ответ, режим мгновенно покажет полный разбор и предложит добавить тему в завтрашнее повторение.',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### Разобрать концепцию с подсказками',
    '> Помоги понять, зачем softmax вычитает максимальный logit перед экспонентой. Начни с короткой интуиции и дай мне попробовать.',
    'Ожидаемый результат: краткая подсказка и вопрос с возможностью проверки кодом.',
  ].join('\n\n'),
  guideStudySocraticIntro: 'Выберите «Сократовский режим», чтобы сначала рассуждать самостоятельно, предсказывать результат или объяснять тему по методу Фейнмана.',
  guideStudySocraticExplanation: [
    '### Вопросы и собственный разбор прежде ответа',
    'Просит сформулировать ход мыслей до показа полного вывода и адаптирует каждый вопрос к точному месту затруднения.',
    '### Контрпримеры на основе фактов',
    'Использует локальную базу знаний и интерактивные контрпримеры вместо вежливого согласия с ошибкой.',
    '### Уважение к вашему темпу',
    'По прямому запросу сразу даёт полный разбор и предлагает сохранить карточку на завтрашнее повторение.',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### Тренировка по методу Фейнмана',
    '> Я объясню инвариант бинарного поиска своими словами, а ты задавай по одному точному вопросу о краевых случаях.',
    'Ожидаемый результат: точечные вопросы, выявляющие пробелы в граничных условиях.',
  ].join('\n\n'),
} satisfies typeof studyGuideEn

/** Portuguese guide strings for the Guided Study and Socratic Study presets. */
export const studyGuidePt = {
  guideStudyScaffoldIntro: 'Escolha o modo Estudo guiado para aprender com dicas progressivas, verificação real com ferramentas e acesso imediato à solução completa.',
  guideStudyScaffoldExplanation: [
    '### Escada de 3 dicas',
    'Começa com uma intuição breve ou pergunta guia, avança para um contraexemplo mínimo se travar e expande a derivação completa quando necessário.',
    '### Sem bajulação e com todas as ferramentas',
    'Mantém o conjunto completo de ferramentas padrão para testar ideias com código, citações da base local, laboratórios interativos e grafos.',
    '### Saída rápida para revisão espaçada',
    'Peça a resposta diretamente a qualquer momento para ver a explicação completa e sugerir adicioná-la à revisão espaçada de amanhã.',
  ].join('\n\n'),
  guideStudyScaffoldUsage: [
    '### Aprender com pistas',
    '> Explique por que softmax subtrai o maior logit antes da exponencial. Comece só com uma intuição e deixe-me tentar o próximo passo.',
    'Resultado esperado: uma pista intuitiva e uma pergunta guia, com verificação em código quando desejar.',
  ].join('\n\n'),
  guideStudySocraticIntro: 'Escolha o modo Estudo socrático para raciocinar passo a passo, prever resultados ou praticar a explicação de Feynman antes de ver a solução.',
  guideStudySocraticExplanation: [
    '### Perguntas e explicação própria primeiro',
    'Convida você a articular o raciocínio antes de revelar a derivação completa, adaptando cada pergunta à sua dúvida exata.',
    '### Contraexemplos com evidências',
    'Usa as ferramentas padrão para citar materiais locais ou montar contraexemplos interativos quando uma intuição falha.',
    '### Respeita seu ritmo',
    'Ao pedir explicitamente a resposta completa, entrega a explicação na hora e sugere salvar na revisão espaçada de amanhã.',
  ].join('\n\n'),
  guideStudySocraticUsage: [
    '### Praticar método Feynman',
    '> Deixe-me explicar o invariante da busca binária com minhas palavras e faça uma pergunta focada por vez.',
    'Resultado esperado: perguntas precisas que revelam falhas em casos de borda.',
  ].join('\n\n'),
} satisfies typeof studyGuideEn
