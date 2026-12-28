import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { verifyCapacity } from './verify-avenlo-ragflow-capacity.mjs'

function startRagFlowFixture(t, behavior = {}) {
  const datasets = new Map()
  const requests = { upload: 0, parse: 0, downloads: 0, crossDownloads: 0, listing: [], parsedIds: new Set() }
  const envelope = (response, data, code = 0) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ code, message: code === 0 ? 'success' : 'Resource not found', data }))
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1')
      const match = url.pathname.match(/^\/api\/v1\/datasets\/([a-f0-9]+)\/(documents|chunks)(?:\/([a-f0-9]+))?$/)
      const method = request.method
      const dataset = match && datasets.get(match[1])
      const parts = []
      for await (const part of request) parts.push(part)
      const body = Buffer.concat(parts)
      const headers = new Headers(request.headers)
      const json = () => JSON.parse(body.toString())

      if (url.pathname === '/api/v1/system/healthz') {
        assert.equal(headers.get('authorization'), null)
        return envelope(response, { ok: true })
      }
      if (url.pathname === '/api/v1/system/version') {
        assert.equal(headers.get('authorization'), null)
        return envelope(response, { version: behavior.version ?? 'v1.0.0' })
      }
      assert.equal(headers.get('authorization'), 'Bearer protocol-fixture')
      if (url.pathname === '/api/v1/datasets' && method === 'GET') {
        return envelope(response, [...datasets.values()].filter(entry => entry.name === url.searchParams.get('name')))
      }
      if (url.pathname === '/api/v1/datasets' && method === 'POST') {
        const value = json()
        assert.equal(value.parse_type, 1)
        assert.equal(value.parser_id, 'general')
        assert.equal(value.permission, 'me')
        assert.equal(value.embedding_model, 'protocol-embedding@fixture')
        assert.match(value.name, /^avenlo-capacity-[a-f0-9]{32}-(primary|control)$/)
        const id = String(datasets.size + 1).padStart(32, '0')
        const entry = { id, ...value, docs: new Map() }
        datasets.set(id, entry)
        return envelope(response, entry)
      }
      if (dataset && match[2] === 'documents' && method === 'POST') {
        const form = await new Response(body, { headers }).formData()
        const files = form.getAll('file')
        assert.ok(files.length > 0 && files.length <= 25)
        requests.upload++
        const uploaded = []
        for (const file of files) {
          assert.ok(![...dataset.docs.values()].some(doc => doc.name === file.name), 'duplicate upload')
          const id = dataset.id.slice(-2) + String(dataset.docs.size + 1).padStart(30, '0')
          const doc = {
            id, name: file.name, dataset_id: dataset.id, size: file.size,
            ingestion_status: 'UNSTART', chunk_count: 0, progress: 0,
            content: await file.text(),
          }
          dataset.docs.set(id, doc)
          uploaded.push(doc)
        }
        if (behavior.afterUpload?.(dataset.name, uploaded) === 'lost-response') {
          return response.destroy()
        }
        return envelope(response, uploaded)
      }
      if (dataset && match[2] === 'chunks' && method === 'POST') {
        const { document_ids: ids } = json()
        assert.ok(ids.length > 0 && ids.length <= 25)
        requests.parse++
        for (const id of ids) {
          assert.ok(!requests.parsedIds.has(id), 'duplicate parse')
          requests.parsedIds.add(id)
          const doc = dataset.docs.get(id)
          assert.equal(doc.ingestion_status, 'UNSTART')
          doc.ingestion_status = 'COMPLETED'
          doc.chunk_count = 1
          doc.progress = 1
        }
        return envelope(response)
      }
      if (dataset && match[2] === 'documents' && method === 'GET' && match[3]) {
        const doc = dataset.docs.get(match[3])
        if (!doc) {
          requests.crossDownloads++
          return envelope(response, undefined, 404)
        }
        requests.downloads++
        response.writeHead(200, { 'content-type': 'text/plain' })
        return response.end(doc.content)
      }
      if (dataset && match[2] === 'documents' && method === 'GET') {
        const page = Number(url.searchParams.get('page'))
        const size = Number(url.searchParams.get('page_size'))
        const ids = url.searchParams.get('ids')?.split(',')
        assert.ok(page > 0 && size > 0 && size <= 100)
        assert.equal(url.searchParams.get('orderby'), 'name')
        assert.equal(url.searchParams.get('desc'), 'false')
        const sorted = [...dataset.docs.values()]
          .filter(doc => !ids || ids.includes(doc.id))
          .sort((left, right) => left.name.localeCompare(right.name))
        requests.listing.push({ ids, page, size, dataset: dataset.name })
        let docs = sorted.slice((page - 1) * size, page * size)
        if (behavior.duplicatePage && !ids && page === 2) docs = sorted.slice(0, size)
        return envelope(response, { docs, total: sorted.length })
      }
      if (url.pathname === '/api/v1/retrieval' && method === 'POST') {
        const query = json()
        assert.equal(query.dataset_ids.length, 1)
        assert.equal(query.document_ids, undefined)
        const allowed = datasets.get(query.dataset_ids[0])
        const corpus = behavior.leak ? [...datasets.values()] : [allowed]
        const chunks = corpus.flatMap(entry => [...entry.docs.values()]
          .filter(doc => doc.ingestion_status === 'COMPLETED' && doc.content.includes(query.question))
          .map(doc => ({ id: doc.id + '-chunk', content: doc.content, document_id: doc.id, dataset_id: doc.dataset_id })))
        return envelope(response, { chunks, total: chunks.length, doc_aggs: [] })
      }
      assert.fail(`Unexpected fixture request ${method} ${url.pathname}`)
    } catch (error) {
      t.diagnostic(error.message)
      envelope(response, undefined, 500)
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise(done => server.close(done)))
      resolve({ baseUrl: `http://127.0.0.1:${server.address().port}`, requests })
    })
  })
}

async function fixtureOptions(t, behavior, count) {
  const fixture = await startRagFlowFixture(t, behavior)
  const artifacts = count === 10_000 && process.env.AVENLO_RAGFLOW_TEST_ARTIFACTS
  const root = resolve(artifacts || tmpdir())
  await mkdir(root, { recursive: true })
  const runDirectory = await mkdtemp(join(root, 'ragflow-capacity-'))
  if (!artifacts) {
    t.after(async () => {
      assert.equal(dirname(resolve(runDirectory)), root)
      await rm(runDirectory, { recursive: true, force: true })
    })
  }
  return {
    fixture,
    options: {
      baseUrl: fixture.baseUrl, apiKey: 'protocol-fixture', runDirectory, count,
      embeddingModel: 'protocol-embedding@fixture', mode: 'protocol-simulation',
    },
  }
}

test('uploads and parses 10,000 independent files and checks all pages, searches, and original bytes', async t => {
  const { fixture, options } = await fixtureOptions(t, {}, 10_000)
  const result = await verifyCapacity(options)
  assert.equal(result.mode, 'protocol-simulation')
  assert.equal(result.primary.documentCount, 10_000)
  assert.equal(result.primary.parsedDocumentCount, 10_000)
  assert.equal(result.primary.pages, 100)
  assert.equal(result.samples.length, 4)
  assert.equal(fixture.requests.upload, 401)
  assert.equal(fixture.requests.parse, 401)
  assert.equal(fixture.requests.downloads, 4)
  assert.equal(fixture.requests.crossDownloads, 4)
  const files = await readdir(join(options.runDirectory, 'primary'))
  assert.equal(files.length, 10_000)
  assert.equal(new Set(files).size, 10_000)
  const evidence = JSON.parse(await readFile(join(options.runDirectory, 'evidence.json'), 'utf8'))
  assert.equal(evidence.primary.inventorySha256, result.primary.inventorySha256)
  assert.equal(JSON.stringify(evidence).includes(options.apiKey), false)
})

test('an interrupted upload resumes with no duplicate uploads or parsing', async t => {
  const abort = new AbortController()
  const { fixture, options } = await fixtureOptions(t, {
    afterUpload: name => {
      if (name.endsWith('-primary')) abort.abort()
    },
  }, 27)
  await assert.rejects(verifyCapacity({ ...options, signal: abort.signal }), { name: 'AbortError' })
  assert.equal(fixture.requests.upload, 2)
  assert.equal(fixture.requests.parse, 1)
  const result = await verifyCapacity(options)
  assert.equal(result.primary.parsedDocumentCount, 27)
  assert.equal(fixture.requests.upload, 3)
  const resumed = await verifyCapacity(options)
  assert.equal(resumed.primary.inventorySha256, result.primary.inventorySha256)
  assert.equal(fixture.requests.upload, 3)
  assert.equal(fixture.requests.parse, 3)
})

test('reconciles an acknowledged-by-server upload whose response was lost', async t => {
  let disconnect = true
  const { fixture, options } = await fixtureOptions(t, {
    afterUpload: name => {
      if (disconnect && name.endsWith('-primary')) {
        disconnect = false
        return 'lost-response'
      }
    },
  }, 27)
  await assert.rejects(verifyCapacity(options), /transport failed/)
  assert.equal(fixture.requests.upload, 2)
  await assert.rejects(verifyCapacity(options), /outcome is unknown/)
  assert.equal(fixture.requests.upload, 2)
  const result = await verifyCapacity({ ...options, resumeAmbiguous: true })
  assert.equal(result.primary.parsedDocumentCount, 27)
  assert.equal(fixture.requests.upload, 3)
})

test('rejects duplicate pages even when the backend count is correct', async t => {
  const { options } = await fixtureOptions(t, { duplicatePage: true }, 101)
  await assert.rejects(verifyCapacity(options), /duplicate document/)
})

test('rejects a foreign dataset chunk and refuses unsupported server versions before writing', async t => {
  const { options } = await fixtureOptions(t, { leak: true }, 3)
  await assert.rejects(verifyCapacity(options), /out-of-scope chunk/)
  const older = await fixtureOptions(t, { version: 'v0.27.3' }, 3)
  await assert.rejects(verifyCapacity(older.options), /requires RAGFlow v1\.0\.0/)
  assert.equal(older.fixture.requests.upload, 0)
})
