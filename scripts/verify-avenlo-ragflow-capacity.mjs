import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const PAGE_SIZE = 100
const BATCH_SIZE = 25
const SOURCE_COMMIT = 'db1cd5929a7885a3074547791f5ecc4d2f891739'
const SHA256 = bytes => createHash('sha256').update(bytes).digest('hex')

function canonicalOrigin(baseUrl) {
  const url = new URL(baseUrl)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  assert(url.protocol === 'https:' || (url.protocol === 'http:' && loopback), 'Use HTTPS or loopback HTTP')
  assert(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/', 'Use the service origin only')
  return url.origin
}

function makeClient(origin, apiKey, signal) {
  async function request(method, endpoint, { body, auth = true, mutate = false } = {}) {
    signal.throwIfAborted()
    const headers = new Headers()
    if (auth) headers.set('authorization', `Bearer ${apiKey}`)
    if (body && !(body instanceof FormData)) {
      headers.set('content-type', 'application/json')
      body = JSON.stringify(body)
    }
    const deadline = AbortSignal.timeout(mutate ? 120_000 : 60_000)
    try {
      return await fetch(new URL(`/api/v1/${endpoint}`, origin), {
        method, headers, body, redirect: 'error',
        // Let one in-flight write settle before honoring Ctrl+C.
        signal: mutate ? deadline : AbortSignal.any([signal, deadline]),
      })
    } catch {
      signal.throwIfAborted()
      throw new Error(`${method} ${endpoint.split('?')[0]} transport failed`)
    }
  }

  async function json(method, endpoint, options) {
    const response = await request(method, endpoint, options)
    const label = `${method} ${endpoint.split('?')[0]}`
    assert(response.ok, `${label} returned HTTP ${response.status}`)
    const envelope = await response.json().catch(() => null)
    assert(envelope?.code === 0, `${label} returned API code ${Number.isInteger(envelope?.code) ? envelope.code : 'invalid'}`)
    return envelope.data
  }

  return { request, json }
}

async function readJsonIfPresent(path) {
  const text = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return text === null ? null : JSON.parse(text)
}

async function openRun(runDirectory, parameters) {
  const planPath = join(runDirectory, 'manifest.json')
  const existing = await readJsonIfPresent(planPath)
  if (existing) {
    assert(/^[a-f0-9]{32}$/.test(existing.runId), 'Existing manifest has an invalid run ID')
    for (const [key, value] of Object.entries(parameters)) {
      assert(existing[key] === value, `Existing manifest differs in ${key}`)
    }
    return existing
  }
  const manifest = { ...parameters, runId: randomUUID().replaceAll('-', '') }
  await writeFile(planPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  return manifest
}

function datasetPath(dataset, suffix) {
  return `datasets/${dataset.id}/${suffix}`
}

function determineStatus(row) {
  const status = String(row.ingestion_status ?? row.run).toUpperCase()
  if (['COMPLETED', 'DONE', '3'].includes(status)) return 'done'
  if (['SCHEDULED', 'SCHEDULE', 'QUEUED', 'RUNNING', 'STOPPING', '1', '5'].includes(status)) return 'pending'
  if (['UNSTART', '0'].includes(status)) return 'new'
  throw new Error(`Document ${row.id} is failed, stopped, or has an unrecognized ingestion status`)
}

function verifyDocument(row, dataset, spec) {
  assert(spec && /^[a-f0-9]{32}$/.test(row.id), 'Unexpected document name or ID in the test dataset')
  assert((row.dataset_id ?? row.knowledgebase_id) === dataset.id, `Out-of-scope document ${row.id}`)
  assert(row.size === spec.size, `Original size differs for ${spec.name}`)
  if (determineStatus(row) === 'done') {
    assert(Number.isSafeInteger(row.chunk_count) && row.chunk_count > 0, `Parsed document has no chunks: ${spec.name}`)
  }
}

async function scanDocuments(client, dataset, expected, ids) {
  const docs = new Map()
  const visitedIds = new Set()
  let total
  let pages = 0
  const limit = ids?.length ?? expected.size
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ page, page_size: PAGE_SIZE, orderby: 'name', desc: 'false' })
    if (ids) params.set('ids', ids.join(','))
    const payload = await client.json('GET', datasetPath(dataset, `documents?${params}`))
    const pageTotal = payload?.total ?? payload?.total_datasets
    total ??= pageTotal
    assert(Number.isSafeInteger(total) && total >= 0 && total <= limit && pageTotal === total, 'Document count changed or exceeds the expected corpus')
    assert(Array.isArray(payload.docs) && payload.docs.length <= PAGE_SIZE, 'Invalid document page')
    for (const row of payload.docs) {
      assert(!docs.has(row.name) && !visitedIds.has(row.id), 'duplicate document across listed pages')
      verifyDocument(row, dataset, expected.get(row.name))
      docs.set(row.name, row)
      visitedIds.add(row.id)
    }
    const required = Math.min(PAGE_SIZE, Math.max(0, total - (page - 1) * PAGE_SIZE))
    assert(payload.docs.length === required, 'Document page size disagrees with the server count')
    if (payload.docs.length) pages++
    if (payload.docs.length < PAGE_SIZE) break
  }
  if (ids) {
    assert(docs.size === ids.length && ids.every(id => visitedIds.has(id)), 'Pending document IDs changed during ingestion')
  }
  return { docs, pages }
}

async function createOriginals(runDirectory, manifest, corpus, count, signal) {
  const directory = join(runDirectory, corpus)
  await mkdir(directory, { recursive: true })
  const expected = new Map()
  for (let start = 1; start <= count; start += PAGE_SIZE) {
    signal.throwIfAborted()
    const end = Math.min(count, start + PAGE_SIZE - 1)
    const writes = []
    for (let number = start; number <= end; number++) {
      const name = `avenlo-${corpus}-${String(number).padStart(5, '0')}.txt`
      const marker = 'avenlorecord' + SHA256(`${manifest.runId}/${corpus}/${number}`).slice(0, 16)
        .replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)))
      const bytes = Buffer.from(`Inspection record ${number}. Evidence reference ${marker}.\nRecorded room ${number} was inspected and signed off.\n`)
      const path = join(directory, name)
      expected.set(name, { name, path, marker, size: bytes.length, sha256: SHA256(bytes) })
      writes.push(writeFile(path, bytes, { flag: 'wx' }).catch(async error => {
        if (error.code !== 'EEXIST') throw error
        assert(SHA256(await readFile(path)) === SHA256(bytes), `Local original differs: ${name}`)
      }))
    }
    const writesResults = await Promise.allSettled(writes)
    for (const result of writesResults) {
      if (result.status === 'rejected') throw result.reason
    }
  }
  return expected
}

async function ensureDataset(client, manifest, corpus, mutate) {
  const name = `avenlo-capacity-${manifest.runId}-${corpus}`
  const query = new URLSearchParams({ name, page: 1, page_size: 2 })
  const matches = await client.json('GET', `datasets?${query}`)
  assert(Array.isArray(matches) && matches.length <= 1, 'Dataset name is ambiguous')
  const body = { name, parse_type: 1, parser_id: 'general', permission: 'me', language: 'English', embedding_model: manifest.embeddingModel }
  const dataset = matches[0] ?? await mutate(`create ${corpus} dataset`, () =>
    client.json('POST', 'datasets', { body, mutate: true }))
  assert(dataset?.name === name && /^[a-f0-9]{32}$/.test(dataset.id), 'Unexpected test dataset identity')
  assert(dataset.permission === body.permission && dataset.parser_id === body.parser_id && !dataset.pipeline_id, 'Test dataset parser or permission differs')
  assert(dataset.embedding_model === manifest.embeddingModel, 'Test dataset embedding model differs')
  return dataset
}

async function uploadMissing(client, dataset, missing, mutate) {
  for (let offset = 0; offset < missing.length; offset += BATCH_SIZE) {
    const batch = missing.slice(offset, offset + BATCH_SIZE)
    const form = new FormData()
    for (const spec of batch) {
      const bytes = await readFile(spec.path)
      assert(SHA256(bytes) === spec.sha256, `Local original differs: ${spec.name}`)
      form.append('file', new Blob([bytes], { type: 'text/plain' }), spec.name)
    }
    await mutate(`upload starting at ${batch[0].name}`, async () => {
      const result = await client.json('POST', datasetPath(dataset, 'documents?type=local'), { body: form, mutate: true })
      assert(Array.isArray(result) && result.length === batch.length, 'Incomplete upload response')
      const expected = new Map(batch.map(spec => [spec.name, spec]))
      for (const row of result) {
        assert(expected.has(row.name) && /^[a-f0-9]{32}$/.test(row.id) && row.size === expected.get(row.name).size, 'Unexpected upload result')
        expected.delete(row.name)
      }
    })
  }
}

async function parseDocuments(client, dataset, expected, rows, mutate, waitMs, deadline, signal) {
  const pending = [...rows.values()].filter(row => determineStatus(row) !== 'done')
  for (let offset = 0; offset < pending.length; offset += PAGE_SIZE) {
    const group = pending.slice(offset, offset + PAGE_SIZE)
    const toParse = group.filter(row => determineStatus(row) === 'new')
    for (let start = 0; start < toParse.length; start += BATCH_SIZE) {
      const document_ids = toParse.slice(start, start + BATCH_SIZE).map(row => row.id)
      assert(Date.now() < deadline, 'Timed out waiting to dispatch parsing')
      await mutate(`parse starting at ${document_ids[0]}`, () =>
        client.json('POST', datasetPath(dataset, 'chunks'), { body: { document_ids }, mutate: true }))
    }
    const ids = group.map(row => row.id)
    for (;;) {
      assert(Date.now() < deadline, 'Timed out waiting for every document to parse')
      const { docs } = await scanDocuments(client, dataset, expected, ids)
      if ([...docs.values()].every(row => determineStatus(row) === 'done')) break
      await wait(waitMs, undefined, { signal })
    }
  }
}

async function verifyCorpus(client, dataset, expected, mutate, waitMs, timeoutMs, signal) {
  const initial = await scanDocuments(client, dataset, expected)
  const missing = [...expected.values()].filter(spec => !initial.docs.has(spec.name))
  if (missing.length) await uploadMissing(client, dataset, missing, mutate)
  const uploaded = missing.length ? await scanDocuments(client, dataset, expected) : initial
  assert(uploaded.docs.size === expected.size, 'Some independent originals are missing')
  await parseDocuments(client, dataset, expected, uploaded.docs, mutate, waitMs, Date.now() + timeoutMs, signal)
  const { docs, pages } = await scanDocuments(client, dataset, expected)
  assert(docs.size === expected.size && [...docs.values()].every(row => determineStatus(row) === 'done'), 'The complete corpus is not successfully parsed')
  const inventory = createHash('sha256')
  let chunkCount = 0
  for (const spec of expected.values()) {
    const row = docs.get(spec.name)
    inventory.update(`${spec.name} ${spec.sha256} ${row.id} ${row.chunk_count}\n`)
    chunkCount += row.chunk_count
  }
  return {
    docs,
    evidence: {
      datasetId: dataset.id, datasetName: dataset.name, pages,
      documentCount: docs.size, parsedDocumentCount: docs.size, chunkCount,
      inventorySha256: inventory.digest('hex'),
    },
  }
}

async function scopedSearch(client, dataset, corpus, question) {
  const payload = await client.json('POST', 'retrieval', {
    body: {
      question, dataset_ids: [dataset.id], page: 1, page_size: 8,
      similarity_threshold: 0.1, keywords_similarity_weight: 0.9, highlight: false,
      include_knowledge_compilation: false,
    },
  })
  const chunks = payload?.chunks
  assert(Array.isArray(chunks), 'Invalid retrieval response')
  const knownDocuments = new Set([...corpus.docs.values()].map(row => row.id))
  for (const chunk of chunks) {
    assert(chunk.dataset_id === dataset.id && knownDocuments.has(chunk.document_id), 'out-of-scope chunk returned')
    assert(typeof chunk.content === 'string' && typeof chunk.id === 'string' && chunk.id.length > 0, 'Invalid retrieval chunk')
  }
  return chunks
}

async function verifySample(client, spec, ownDataset, ownCorpus, otherDataset, otherCorpus) {
  const expected = ownCorpus.docs.get(spec.name)
  const hits = await scopedSearch(client, ownDataset, ownCorpus, spec.marker)
  const hitIndex = hits.findIndex(chunk => chunk.document_id === expected.id && chunk.content.includes(spec.marker))
  assert(hitIndex >= 0, `Missing expected retrieval hit: ${spec.name}`)
  const suffix = `documents/${expected.id}`
  const response = await client.request('GET', datasetPath(ownDataset, suffix))
  assert(response.ok, `Download failed: ${spec.name}`)
  const originalHash = SHA256(Buffer.from(await response.arrayBuffer()))
  assert(originalHash === spec.sha256, `Original byte readback differs: ${spec.name}`)

  const unmatched = await scopedSearch(client, otherDataset, otherCorpus, spec.marker)
  assert(!unmatched.some(chunk => chunk.content.includes(spec.marker)), `Foreign dataset contains the sample marker: ${spec.name}`)
  const otherResponse = await client.request('GET', datasetPath(otherDataset, suffix))
  const denial = await otherResponse.json().catch(() => null)
  assert(denial?.code === 404 || otherResponse.status === 404, `Cross-dataset raw download was not denied: ${spec.name}`)
  return {
    documentName: spec.name, documentId: expected.id, datasetId: ownDataset.id,
    retrievalRank: hitIndex + 1, chunkId: hits[hitIndex].id, originalSha256: originalHash,
    isolatedFromDatasetId: otherDataset.id, crossDatasetDownloadDenied: true,
  }
}

export async function verifyCapacity({
  baseUrl, apiKey, runDirectory, count = 10_000, embeddingModel,
  mode, waitMs = 5000, timeoutMs = 14_400_000, signal = new AbortController().signal,
  resumeAmbiguous = false, reportProgress = () => {},
}) {
  assert(mode === 'live' || mode === 'protocol-simulation', 'Specify live or protocol simulation')
  assert(Number.isSafeInteger(count) && count >= 1 && count <= 10_000, 'Count must be 1–10000')
  assert(typeof apiKey === 'string' && apiKey.length > 0 && !/[\r\n]/.test(apiKey), 'Set RAGFLOW_API_KEY for the isolated RAGFlow tenant')
  assert(typeof embeddingModel === 'string' && /^[^\s@]+(?:@[^\s@]+){1,2}$/.test(embeddingModel), 'Set the registered dataset embedding model')
  assert(typeof runDirectory === 'string' && runDirectory.length > 0, 'Set a dedicated run directory')
  assert(Number.isSafeInteger(waitMs) && waitMs > 0 && Number.isSafeInteger(timeoutMs) && timeoutMs >= waitMs, 'Invalid polling interval or timeout')
  const origin = canonicalOrigin(baseUrl)
  const client = makeClient(origin, apiKey, signal)
  const health = await client.request('GET', 'system/healthz', { auth: false })
  assert(health.ok, `RAGFlow health check failed with HTTP ${health.status}`)
  await health.arrayBuffer()
  const version = await client.json('GET', 'system/version', { auth: false })
  assert(/^v?1\.0\.0$/.test(version?.version), 'This acceptance requires RAGFlow v1.0.0')

  const startedAt = new Date().toISOString()
  await mkdir(runDirectory, { recursive: true })
  const lock = join(runDirectory, 'run.lock')
  await writeFile(lock, `${process.pid}\n`, { flag: 'wx' })
  const pending = join(runDirectory, 'pending.json')
  async function mutate(operation, action) {
    signal.throwIfAborted()
    await writeFile(pending, JSON.stringify({ operation, startedAt: new Date().toISOString() }) + '\n', { flag: 'wx' })
    // A rejected response can still leave an upload or parse partially committed.
    const result = await action()
    await unlink(pending)
    signal.throwIfAborted()
    return result
  }

  try {
    const manifest = await openRun(runDirectory, { schema: 1, origin, count, embeddingModel, mode })
    if (await readJsonIfPresent(pending)) {
      assert(resumeAmbiguous, 'Earlier mutation outcome is unknown. Verify the server request settled, then use --resume-ambiguous.')
      await unlink(pending)
    }
    const primaryOriginals = await createOriginals(runDirectory, manifest, 'primary', count, signal)
    const controlOriginals = await createOriginals(runDirectory, manifest, 'control', 1, signal)
    const controlDataset = await ensureDataset(client, manifest, 'control', mutate)
    reportProgress('Checking the independent control dataset')
    const control = await verifyCorpus(client, controlDataset, controlOriginals, mutate, waitMs, timeoutMs, signal)
    const primaryDataset = await ensureDataset(client, manifest, 'primary', mutate)
    assert(primaryDataset.id !== controlDataset.id, 'Test datasets must be distinct')
    reportProgress(`Uploading and verifying ${count} independent primary originals`)
    const primary = await verifyCorpus(client, primaryDataset, primaryOriginals, mutate, waitMs, timeoutMs, signal)

    const mainSpecs = [...primaryOriginals.values()]
    const indices = new Set([0, Math.floor(mainSpecs.length / 2), mainSpecs.length - 1])
    const samples = []
    for (const index of indices) {
      samples.push(await verifySample(client, mainSpecs[index], primaryDataset, primary, controlDataset, control))
    }
    samples.push(await verifySample(client, controlOriginals.values().next().value, controlDataset, control, primaryDataset, primary))
    const evidence = {
      mode, runId: manifest.runId, startedAt, completedAt: new Date().toISOString(),
      reportedServerVersion: version.version, referenceCommit: SOURCE_COMMIT, embeddingModel,
      primary: primary.evidence, control: control.evidence, samples,
    }
    const temporaryEvidence = join(runDirectory, `evidence-${randomUUID()}.tmp`)
    await writeFile(temporaryEvidence, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
    await rename(temporaryEvidence, join(runDirectory, 'evidence.json'))
    return evidence
  } finally {
    await unlink(lock)
  }
}

const usage = `RAGFlow v1.0.0 isolated text corpus acceptance
node dsh/scripts/verify-avenlo-ragflow-capacity.mjs --live --base-url <origin> --embedding-model <registered-model> --run-dir <directory>

Set RAGFLOW_API_KEY in the environment for a dedicated test tenant. Use --count
to rehearse with fewer documents. The default is 10000 primary files plus one
control file. Rerun the same directory and model to resume. Ctrl+C stops after
the current write settles. A pending journal after a failed write requires
reconciling the server state and passing --resume-ambiguous. After a forced
process termination, verify the recorded PID is gone before removing run.lock.
The program retains the datasets and originals for inspection.
`

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean' },
      live: { type: 'boolean' },
      'base-url': { type: 'string' },
      'embedding-model': { type: 'string' },
      'run-dir': { type: 'string' },
      count: { type: 'string', default: '10000' },
      'resume-ambiguous': { type: 'boolean' },
    },
  })
  if (values.help) {
    console.log(usage)
    return
  }
  assert(values.live, 'Pass --live to create and parse the isolated synthetic corpora')
  assert(values['base-url'] && values['embedding-model'] && values['run-dir'], 'See --help for required options')
  const abort = new AbortController()
  const stop = () => abort.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const evidence = await verifyCapacity({
      baseUrl: values['base-url'], apiKey: process.env.RAGFLOW_API_KEY,
      runDirectory: resolve(values['run-dir']), count: Number(values.count),
      embeddingModel: values['embedding-model'], mode: 'live',
      signal: abort.signal, resumeAmbiguous: values['resume-ambiguous'],
      reportProgress: console.log,
    })
    console.log(JSON.stringify(evidence, null, 2))
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.name === 'AbortError' ? 'Acceptance canceled. Reuse the run directory to resume.' : error.message)
    process.exitCode = error.name === 'AbortError' ? 130 : 1
  })
}
