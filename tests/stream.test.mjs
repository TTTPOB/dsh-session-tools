import assert from 'node:assert/strict'
import { once } from 'node:events'
import { link, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startSessionStream } from '../dist/stream.js'

function record(id, cwd = '/one', parentSession) {
  return { header: { id, cwd, parentSession, createdAt: 1 }, live: true, persisted: false }
}
function event(seq, type, data = {}) { return { seq, type, data, time: seq * 10 } }

async function serve(t, query) {
  const dir = await mkdtemp(join(tmpdir(), 'session-stream-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 's.sock')
  const stream = await startSessionStream(socketPath, query, true)
  t.after(stream.dispose)
  await stream.ready
  return socketPath
}

async function request(socketPath, path, method = 'GET') {
  const [response] = await once(get({ socketPath, path, method, agent: false }), 'response')
  let body = ''
  let completed = true
  try { for await (const chunk of response.setEncoding('utf8')) body += chunk }
  catch (error) {
    assert.equal(error.code, 'ECONNRESET')
    completed = false
  }
  assert.match(response.headers['content-type'], /^application\/x-ndjson/)
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(response.headers['x-dsh-session-tools-version'], pkg.version)
  if (body) assert.ok(body.endsWith('\n'))
  return { status: response.statusCode, completed, items: body.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
}

function observation(events, dispose = () => {}) {
  return { cursor: events.at(-1)?.seq ?? -1, data: { readEvents: async (from, to) => events.slice(from, to) }, [Symbol.dispose]: dispose }
}

function queryForHistory(history) {
  return {
    async filterSessions([{ values }]) { return values.filter(id => id in history).map(id => record(id)) },
    async observeSession(id) { return observation(history[id]) },
  }
}

test('events preserve raw payloads and order for multiple sessions, excluding defaults only when types is omitted', async t => {
  const history = {
    'live-α': [event(0, 'system/message'), event(1, 'request/header'), event(2, 'user/message', { text: 'line 1\n行２🦀' })],
    'other': [event(0, 'user/message', { text: 'other workspace' })],
  }
  const socket = await serve(t, queryForHistory(history))
  const prefix = '/events?session=live-%CE%B1&session=other'
  const result = await request(socket, prefix)
  assert.deepEqual(result, { status: 200, completed: true, items: [
    { ...history['live-α'][2], session_id: 'live-α' }, { ...history.other[0], session_id: 'other' },
  ] })
  const explicit = await request(socket, prefix + '&types=system%2Fmessage,request%2Fheader')
  assert.deepEqual(explicit.items, history['live-α'].slice(0, 2).map(item => ({ ...item, session_id: 'live-α' })))
})

test('events apply exclusive after_seq and inclusive until_seq without dropping seq zero', async t => {
  const history = { one: Array.from({ length: 4 }, (_, seq) => event(seq, 'user/message')) }
  const socket = await serve(t, queryForHistory(history))
  const getSeqs = async (range) => (await request(socket, '/events?session=one&' + range)).items.map(x => x.seq)
  assert.deepEqual(await getSeqs('after_seq=0&until_seq=2'), [1, 2])
  assert.deepEqual(await getSeqs('until_seq=0'), [0])
  assert.deepEqual(await getSeqs('after_seq=2&until_seq=2'), [])
})

test('validates parameters and every explicit ID before emitting; exactly fifty sessions are accepted', async t => {
  const ids = Array.from({ length: 50 }, (_, i) => `id${i}`)
  let observed = 0
  const query = queryForHistory(Object.fromEntries(ids.map(id => [id, []])))
  const rawObserve = query.observeSession
  query.observeSession = (...args) => { observed++; return rawObserve(...args) }
  const socket = await serve(t, query)
  const path = '/events?' + ids.map(id => `session=${id}`).join('&')
  assert.deepEqual(await request(socket, path), { status: 200, completed: true, items: [] })
  assert.equal(observed, ids.length)
  observed = 0
  for (const invalid of [path + '&session=extra', '/events', '/events?session=id0&foo=ignored', '/events?session=id0&after_seq=1.5', '/events?session=id0&types=']) {
    const { status, items, completed } = await request(socket, invalid)
    assert.equal(status, 400, invalid)
    assert.equal(completed, true)
    assert.equal(items.length, 1)
    assert.deepEqual(Object.keys(items[0]), ['error'])
    assert.equal(items[0].error.code, 'SESSION_STREAM_INVALID_PARAMETER')
    assert.ok(items[0].error.message)
  }
  assert.deepEqual(await request(socket, '/events?session=id0&session=missing&session=also-missing'), {
    status: 404, completed: true, items: [{ error: { code: 'SESSION_QUERY_SESSION_NOT_FOUND', message: 'Sessions not found: missing, also-missing' } }],
  })
  assert.equal(observed, 0)
  assert.equal((await request(socket, '/events?session=id0', 'POST')).status, 405)
})

test('backpressure stops reading more batches; disconnect releases the observation and skips later sessions', { timeout: 5000 }, async t => {
  const payload = 'x'.repeat(512 * 1024)
  let reads = 0
  let opened = 0
  const { promise: released, resolve: release } = Promise.withResolvers()
  const socket = await serve(t, {
    async filterSessions() { return [record('one'), record('two')] },
    async observeSession(_, { signal }) {
      opened++
      return {
        cursor: 10000,
        data: { async readEvents(from) { reads++; return [event(from, 'user/message', { payload })] } },
        [Symbol.dispose]() { release(signal.aborted) },
      }
    },
  })
  const [response] = await once(get({ socketPath: socket, path: '/events?session=one&session=two', agent: false }), 'response')
  response.pause()
  await delay(60)
  assert.equal(reads, 1, 'paused client must retain the current batch')
  response.destroy()
  assert.equal(await released, true)
  assert.equal(reads, 1)
  assert.equal(opened, 1)
})

test('a slow reader receives every multi-byte event without the stream stalling', { timeout: 20000 }, async t => {
  // Node 24.22 never emitted 'drain' for chunked string writes containing multi-byte characters.
  const payload = '会话事件流'.repeat(2000)
  const events = Array.from({ length: 2000 }, (_, seq) => event(seq, 'assistant/message', { payload }))
  const socket = await serve(t, queryForHistory({ one: events }))
  const [response] = await once(get({ socketPath: socket, path: '/events?session=one', agent: false }), 'response')
  let body = ''
  for await (const chunk of response.setEncoding('utf8')) {
    body += chunk
    await delay(1)
  }
  const items = body.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(items.length, events.length)
  assert.ok(items.every((item, seq) => item.seq === seq && item.data.payload === payload))
})

test('before-first and mid-stream provider failures have distinct HTTP framing', async t => {
  const socket = await serve(t, {
    async filterSessions() { return [record('one'), record('broken')] },
    async observeSession(id) {
      if (id === 'broken') throw Object.assign(new Error('damaged log'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
      return observation([event(0, 'user/message')])
    },
  })
  const failure = { error: { code: 'SESSION_QUERY_CORRUPT_SESSION', message: 'damaged log' } }
  assert.deepEqual(await request(socket, '/events?session=broken'), { status: 500, completed: true, items: [failure] })
  const late = await request(socket, '/events?session=one&session=broken')
  assert.deepEqual(late, { status: 200, completed: false, items: [{ ...event(0, 'user/message'), session_id: 'one' }, failure] })
})

test('reads only the captured cut when a live data view advances between batches', async t => {
  const history = Array.from({ length: 500 }, (_, seq) => event(seq, 'user/message'))
  const before = history.length
  const ranges = []
  let released = false
  const socket = await serve(t, {
    ...queryForHistory({ one: history }),
    async observeSession() {
      return {
        cursor: before - 1,
        data: { async readEvents(from, to) {
          ranges.push([from, to])
          history.push(event(history.length, 'user/message'))
          return history.slice(from, to)
        } },
        [Symbol.dispose]() { released = true },
      }
    },
  })
  const response = await request(socket, '/events?session=one')
  assert.deepEqual(response.items.map(item => item.seq), history.slice(0, before).map(item => item.seq))
  assert.ok(ranges.length > 1)
  assert.equal(ranges.at(-1)[1], before)
  assert.ok(released)
})

test('reports unsupported metadata paging without issuing an unscoped event search', async t => {
  let searched = false
  const socket = await serve(t, { async searchEvents() { searched = true; return { items: [] } } })
  for (const url of ['/sessions', '/search?q=words&group=event']) {
    const response = await request(socket, url)
    assert.equal(response.status, 503)
    assert.equal(response.items[0].error.code, 'SESSION_STREAM_QUERY_UNAVAILABLE')
  }
  assert.equal(searched, false)
})

test('activity candidates skip idle histories and titles, preserve live and resumed sessions and count only own events', async t => {
  const records = Array.from({ length: 1000 }, (_, i) => ({
    ...record(String(i), '/one', i === 999 ? '998' : undefined),
    live: i === 980, persisted: true, modifiedAt: i > 980 ? 100 + (i - 981) : 99,
  }))
  const opened = []
  const titles = []
  const socket = await serve(t, {
    async pageSessions({ cursor = 0, limit, filters }) {
      const items = records.filter(r => filters.every(f => f.kind === 'created-at' && r.header.createdAt >= f.from && r.header.createdAt <= f.to))
      const next = cursor + limit
      return { items: items.slice(cursor, next), nextCursor: next < items.length ? next : undefined }
    },
    async readTitleSnapshots(ids) {
      titles.push(...ids)
      return ids.map(() => ({ status: 'fulfilled', value: {} }))
    },
    async filterSessions([{ values }]) { return records.filter(r => values.includes(r.header.id)) },
    async observeSession(id) {
      opened.push(id)
      const times = [100, 99, 100, 110, 109]
      return { ...observation(times.map((time, seq) => ({ ...event(seq, 'step/start'), time }))), inheritedEventCount: 1 }
    },
  })
  const result = await request(socket, '/sessions?fields=header&modified_from=100&created_from=1&created_before=110')
  assert.equal(result.status, 200)
  const ids = result.items.map(item => item.header.id)
  assert.deepEqual(ids, records.slice(980).map(r => r.header.id))
  assert.equal(result.items.at(-1).header.parentSession, '998')
  assert.equal('title' in result.items[0], false)
  assert.deepEqual(titles, [])
  const raw = await request(socket, '/events?from_time=100&before_time=110&own_only=true&types=step/start&' + ids.map(id => `session=${id}`).join('&'))
  assert.deepEqual(opened, ids)
  assert.deepEqual(raw.items.map(e => [e.session_id, e.seq]), ids.flatMap(id => [[id, 2], [id, 4]]))
  const limited = await request(socket, '/sessions?modified_from=100&modified_before=102&limit=3')
  assert.deepEqual(limited.items.map(r => r.header.id), ids.slice(0, 3))
  assert.deepEqual(titles, ids.slice(0, 3))
  assert.deepEqual((await request(socket, '/sessions?modified_before=100&modified_from=99&fields=header')).items.map(r => r.header.id), records.slice(0, 981).map(r => r.header.id))
})

test('missing persisted mtimes cannot silently turn a date request into an unrestricted list', async t => {
  const socket = await serve(t, { async pageSessions() { return { items: [{ ...record('old'), persisted: true, live: false }] } } })
  const failure = await request(socket, '/sessions?modified_from=1&fields=header')
  assert.equal(failure.status, 503)
  assert.equal(failure.items[0].error.code, 'SESSION_STREAM_MTIME_UNAVAILABLE')
  for (const url of ['/sessions?created_from=5&created_before=5', '/sessions?fields=body', '/sessions?modified_from=-1',
    '/events?session=a&from_time=3&before_time=1', '/events?session=a&own_only=maybe', '/search?group=event&q=a&before_time=oops']) {
    assert.equal((await request(socket, url)).status, 400, url)
  }
})

test('session list pages internally, pushes cwd into the provider and joins each latest title', async t => {
  const first = record('first', '/two', 'parent')
  const second = record('second', '/two')
  const socket = await serve(t, {
    async pageSessions({ cursor, filters, limit }) {
      assert.deepEqual(filters, [{ kind: 'cwd', values: ['/two'] }])
      if (cursor === undefined) { assert.equal(limit, 2); return { items: [first], nextCursor: 'keep-going' } }
      assert.equal(cursor, 'keep-going')
      assert.equal(limit, 1)
      return { items: [second], nextCursor: 'do-not-fetch' }
    },
    async readTitleSnapshots(ids) {
      return ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: sessionId === 'first' ? { title: { title: 'Latest title' } } : {} }))
    },
    async traceSession(id) { assert.equal(id, 'first'); return { target: first, ancestors: [record('parent')], descendants: [], complete: true } },
  })
  const listed = await request(socket, '/sessions?cwd=%2Ftwo&limit=2')
  assert.deepEqual(listed.items, [{ ...first, title: 'Latest title' }, { ...second, title: null }].map(x => JSON.parse(JSON.stringify(x))))
  const trace = await request(socket, '/trace?session=first')
  assert.equal(trace.items[0].target.header.parentSession, trace.items[0].ancestors[0].header.id)
})

test('session list by ID pushes the ID filter into the provider and rejects unknown IDs before listing', async t => {
  const records = [record('a', '/one'), record('b', '/two'), record('c', '/one')]
  let paged = 0
  const socket = await serve(t, {
    async filterSessions([{ values }]) { return records.filter(r => values.includes(r.header.id)) },
    async pageSessions({ filters, limit }) {
      paged++
      let items = records
      for (const filter of filters) {
        items = items.filter(r => filter.values.includes(filter.kind === 'id' ? r.header.id : r.header.cwd))
      }
      return { items: items.slice(0, limit) }
    },
    async readTitleSnapshots(ids) { return ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: { title: { title: `T-${sessionId}` } } })) },
  })
  const listed = await request(socket, '/sessions?session=c&session=a')
  assert.deepEqual(listed.items.map(x => [x.header.id, x.title]), [['a', 'T-a'], ['c', 'T-c']])
  const scoped = await request(socket, '/sessions?session=a&session=b&cwd=%2Ftwo')
  assert.deepEqual(scoped.items.map(x => x.header.id), ['b'])
  paged = 0
  assert.deepEqual(await request(socket, '/sessions?session=a&session=missing'), {
    status: 404, completed: true, items: [{ error: { code: 'SESSION_QUERY_SESSION_NOT_FOUND', message: 'Sessions not found: missing' } }],
  })
  assert.equal(paged, 0)
  assert.equal((await request(socket, '/sessions?session=')).status, 400)
})

test('search waits on index warmup then streams ranked pages with exact provider filters', async t => {
  let calls = 0
  const ready = { header: { id: 'one' }, bestMatch: { seq: 9, snippet: 'the first ranked event' } }
  const next = { header: { id: 'two' }, bestMatch: { seq: 0, snippet: 'the second ranked event' } }
  const socket = await serve(t, {
    async filterSessions([{ values }]) { return values.filter(id => id === 'one' || id === 'two').map(id => record(id)) },
    async searchSessions({ query, sessionFilters, eventFilters, cursor }) {
      assert.deepEqual(eventFilters, [{ kind: 'time', from: 10, to: 19 }])
      calls++
      assert.equal(query, '"connection refused" -obsolete')
      assert.deepEqual(sessionFilters, [{ kind: 'cwd', values: ['/one'] }, { kind: 'id', values: ['two', 'one'] }])
      if (calls === 1) throw Object.assign(new Error('warming'), { code: 'SESSION_QUERY_INDEX_WARMING' })
      if (cursor === undefined) return { items: [ready], nextCursor: 'p2' }
      assert.equal(cursor, 'p2')
      return { items: [next], nextCursor: 'must-not-fetch' }
    },
    pageSessions() { throw new Error('event search must not list sessions') },
    async searchEvents({ sessionFilters, filters }) {
      assert.deepEqual(filters, [{ kind: 'time', from: 10, to: 19 }])
      assert.deepEqual(sessionFilters, [])
      return { items: [{ sessionId: 'two', session: record('two').header, seq: 4 }] }
    },
  })
  const path = '/search?group=session&q=%22connection+refused%22+-obsolete&session=two&session=one&cwd=%2Fone&limit=2&from_time=10&before_time=20'
  assert.deepEqual(await request(socket, path), { status: 200, completed: true, items: [ready, next] })
  assert.equal(calls, 3)
  assert.equal((await request(socket, path + '&session=unknown')).status, 404)
  assert.equal(calls, 3, 'unknown session IDs must not run an indexed search')
  assert.equal((await request(socket, '/search?q=words&group=event&from_time=10&before_time=20')).items[0].sessionId, 'two')
  for (const invalid of ['/search?q=words&group=other', '/search?q=%20&group=event', '/search?q=words&group=event&limit=0']) {
    assert.equal((await request(socket, invalid)).status, 400)
  }
})

test('only index warming retries; warmup deadline returns a single 503 error line', async t => {
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', () => timeout(50))
  let calls = 0
  const socket = await serve(t, {
    pageSessions() { throw new Error('event search must not list sessions') },
    async searchEvents({ query }) {
      calls++
      throw Object.assign(new Error(query), { code: query === 'warming' ? 'SESSION_QUERY_INDEX_WARMING' : 'SESSION_QUERY_INDEX_FAILED' })
    },
  })
  const warm = await request(socket, '/search?group=event&q=warming')
  assert.equal(warm.status, 503)
  assert.equal(warm.completed, true)
  assert.equal(warm.items.length, 1)
  assert.equal(warm.items[0].error.code, 'SESSION_QUERY_INDEX_WARMING')
  const before = calls
  const failed = await request(socket, '/search?group=event&q=failed')
  assert.deepEqual(failed, { status: 500, completed: true, items: [{ error: { code: 'SESSION_QUERY_INDEX_FAILED', message: 'failed' } }] })
  assert.equal(calls, before + 1)
})

test('one warmup deadline covers every page of a search; exclusion-only queries are bad requests', async t => {
  const timeout = AbortSignal.timeout
  let budgets = 0
  t.mock.method(AbortSignal, 'timeout', () => { budgets++; return timeout(80) })
  const socket = await serve(t, {
    pageSessions() { throw new Error('event search must not list sessions') },
    async searchEvents({ query, cursor }) {
      if (query === '-only') throw Object.assign(new Error('exclusion-only'), { code: 'SESSION_QUERY_EXCLUSION_ONLY' })
      if (cursor === undefined) return { items: [{ sessionId: 'one', seq: 1 }], nextCursor: 'p2' }
      throw Object.assign(new Error('warming'), { code: 'SESSION_QUERY_INDEX_WARMING' })
    },
  })
  const paged = await request(socket, '/search?group=event&q=words')
  assert.equal(paged.completed, false)
  assert.deepEqual(paged.items.map(item => item.error?.code ?? item.seq), [1, 'SESSION_QUERY_INDEX_WARMING'])
  assert.equal(budgets, 1)
  assert.deepEqual(await request(socket, '/search?group=event&q=-only'), {
    status: 400, completed: true, items: [{ error: { code: 'SESSION_QUERY_EXCLUSION_ONLY', message: 'exclusion-only' } }],
  })
})

test('binding refuses a socket another server still accepts on and replaces a refused stale socket', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'session-stream-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 's.sock')
  const query = { async pageSessions() { return { items: [] } }, async readTitleSnapshots() { return [] } }
  const first = await startSessionStream(socketPath, query, true)
  t.after(first.dispose)
  await first.ready
  await assert.rejects(startSessionStream(socketPath, query, true), /in use by another server/)
  assert.equal((await request(socketPath, '/sessions')).status, 200)

  // A hard link keeps the socket file after its server closes, leaving a path that refuses connections.
  const stalePath = join(dir, 'stale.sock')
  await link(socketPath, stalePath)
  await first.dispose()
  await assert.rejects(stat(socketPath), { code: 'ENOENT' })
  const second = await startSessionStream(stalePath, query, true)
  t.after(second.dispose)
  await second.ready
  assert.ok((await stat(stalePath)).isSocket())
  assert.equal((await request(stalePath, '/sessions')).status, 200)
})
