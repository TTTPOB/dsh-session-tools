import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SqliteSessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import Skills from '@deepseek-ai/dsh-skill'
import * as plugin from '../dist/index.js'

const run = promisify(execFile)
const cliPath = fileURLToPath(new URL('../bin/dsh-sessions', import.meta.url))
// Stand-in for ssh: drop options and the host, then run the joined command string the way a remote login shell
// would, on a "machine" whose Bash has no DSH_SESSION_STREAM.
const fakeSsh = `#!/usr/bin/env bash
while [[ $1 == -* ]]; do [[ $1 == -o ]] && shift; shift; done
shift
exec env -u DSH_SESSION_STREAM -u DSH_SESSION_CLI DSH_HOME="$REMOTE_DSH_HOME" bash -c "$*"
`
const bashBlocks = markdown => [...markdown.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(match => match[1])
const words = 'connection refused'
const transport = { code: 'TRANSPORT', message: 'Connection error.: other side closed (UND_ERR_SOCKET)' }
const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

function history(session, text, isError, nested = false) {
  const callId = 'invoke-' + session.id
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const user = session.append('user/message', message(text), { surfaceOp: 'append' })
  if (isError) {
    session.append('assistant/attempt', { turn: 1, step: 1, stream: [
      { type: 'chunk', time: 5, chunk: { type: 'finish', reason: { kind: 'error', failure: transport } } },
    ] })
    session.append('llm/retry', { retryId: 'retry-1', turn: 1, step: 1, provider: 'fixture', mode: 'normal',
      retry: 1, maxRetries: 5, delayMs: 477.8, failure: transport })
    session.append('llm/retry-started', { retryId: 'retry-1', turn: 1, step: 1, retry: 1 })
  }
  session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
    { type: 'reasoning', text: 'Run the build.' },
    { type: 'text', text: 'Building now.' },
    { type: 'tool-call', id: callId, name: 'bash', arguments: '{"command":"make"}' },
  ] } }, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, name: 'bash', callId, arguments: '{"command":"make"}' })
  if (nested) {
    const child = { rootCallId: callId, parentCallId: callId, subCallId: callId + ':ptc:1', name: 'read', arguments: { path: 'fixture.txt' } }
    session.append('tool/ptc-dispatch-start', child)
    session.append('tool/ptc-dispatch', { ...child, isError: true, content: [{ type: 'text', text: 'File missing' }] })
  }
  session.append('tool/result', {
    turn: 1, step: 1,
    message: createToolResultMessage({ callId, content: [{ type: 'text', text: isError ? 'Build failed' : 'Built' }], isError }),
    ...(isError ? { error: { name: 'ToolError', code: 'BUILD_ERROR', reason: 'make failed' } } : {}),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: isError ? { kind: 'error', error: transport } : { kind: 'completed' } })
  return user
}

test('all bundled examples run against real synthetic SQLite-backed sessions', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-skill-'))
  const socket = join(root, 'run', 'session-stream-fixture.sock')
  await mkdir(join(root, 'bin'))
  await writeFile(join(root, 'bin', 'ssh'), fakeSsh)
  await chmod(join(root, 'bin', 'ssh'), 0o755)
  const ctx = new Context()
  try {
    ctx.provide('profileContext', { home: root, name: 'fixture' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionData)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SqliteSessionQuery, { path: join(root, 'index.db') })
    await ctx.plugin(ShellEnv, { dshHome: root })
    await ctx.plugin(Skills)
    await ctx.plugin(plugin)
    const main = await createLiveSession(ctx, { id: 'fixture-main', meta: { cwd: '/workspace', createdAt: 1 } })
    const second = await createLiveSession(ctx, { id: 'fixture-second', meta: { cwd: '/second', createdAt: 2 } })
    await createLiveSession(ctx, { id: 'fixture-child', meta: { cwd: '/workspace', createdAt: 3, parentSession: main.id, origin: 'subagent' } })
    const user = history(main, words, true, true)
    history(second, 'successful build', false)
    const skill = await ctx.skills.get('session-stream')
    const [, remoteLink] = skill.content.match(/\[remote\.md\]\(([^)]+)\)/)
    const remote = await readFile(join(skill.resourceBase.path, remoteLink), 'utf8')
    // The remote recipe gets a bare multi-word query so that losing its quoting splits the argument.
    const scripts = [...bashBlocks(skill.content).map(script => [script]), ...bashBlocks(remote).map(script => [script, { QUERY: words }])]
    const env = { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, DSH_SESSION_STREAM: socket, DSH_SESSION_CLI: cliPath,
      HOST: 'fixture-host', REMOTE_DSH_HOME: root, SESSION: main.id, SECOND_SESSION: second.id, QUERY: '"' + words + '"', TURN: '1', SEQ: String(user.seq), PATTERN: 'COMMAND' }
    const outputs = []
    for (const [script, overrides] of scripts) {
      const { stdout } = await run('bash', ['-c', script], { env: { ...env, ...overrides }, timeout: 5000 })
      // The examples return either one pretty-printed JSON value or compact NDJSON lines.
      outputs.push(stdout.trim().startsWith('[\n') || stdout.trim().startsWith('{\n')
        ? [JSON.parse(stdout)] : stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
    }
    const candidates = outputs.shift()
    assert.deepEqual(new Set(candidates.map(row => row.id)), new Set([main.id, second.id, 'fixture-child']))
    assert.equal(candidates.find(row => row.id === 'fixture-child').parent, main.id)
    assert.equal(outputs.length, 15)
    const [search, users, failures, calls, raw, around, [rates], [tree], [survey], written, matches, requests, known, rawUsers, remoteSearch] = outputs
    assert.deepEqual(search.map(hit => hit.session_id), [main.id])
    assert.deepEqual(users.map(event => event.content), [user.data.content])
    assert.deepEqual(failures.map(err => [err.name, err.arguments, err.content[0].text]), [
      ['read', { path: 'fixture.txt' }, 'File missing'], ['bash', '{"command":"make"}', 'Build failed'],
    ])
    assert.equal(failures[1].error.reason, 'make failed')
    assert.deepEqual(calls.map(call => [call.name, call.arguments]), [['bash', { command: 'make' }], ['read', { path: 'fixture.txt' }]])
    assert.deepEqual(raw, [{ ...user, session_id: main.id }])
    assert.ok(around.some(event => event.seq === user.seq && event.data.content[0].text === words))
    assert.deepEqual(rates, [
      { name: 'bash', calls: 2, settled: 2, errors: 1, error_rate: 0.5 },
      { name: 'read', calls: 1, settled: 1, errors: 1, error_rate: 1 },
    ])
    assert.equal(tree.target, main.id)
    assert.deepEqual(tree.children, [{ id: 'fixture-child', children: [] }])
    assert.equal(survey.types['tool/call'], 1)
    assert.deepEqual(survey.user_message_kinds, { user: 1 })
    assert.deepEqual(written.map(event => event.blocks), [[{ type: 'text', text: 'Building now.' }]])
    assert.deepEqual(matches.map(hit => hit.type), ['assistant/message', 'tool/call'])
    assert.ok(matches.every(hit => /command/i.test(hit.excerpt)))
    assert.deepEqual(requests.map(row => [row.type, row.failure]), [
      ['assistant/attempt', transport], ['llm/retry', transport], ['turn/end', transport],
    ])
    assert.equal(requests[1].retry, '1/5')
    assert.deepEqual(known.map(row => [row.id, row.cwd]), [[main.id, '/workspace']])
    // Both recipes accept several sessions, so every row must say which session it came from.
    for (const rows of [matches, requests]) assert.ok(rows.every(row => row.session_id === main.id))
    assert.deepEqual(rawUsers, users)
    assert.deepEqual(remoteSearch, search)

    for (const group of ['event', 'session']) {
      const hits = async (start, end) => {
        const { stdout } = await run(cliPath, ['search', 'q=' + words, 'group=' + group, `from_time=${start}`, `before_time=${end}`], { env })
        return stdout.trim().split('\n').filter(Boolean).map(JSON.parse)
      }
      assert.equal((await hits(user.time, user.time + 1)).length, 1)
      assert.deepEqual(await hits(0, user.time), [])
      assert.deepEqual(await hits(user.time + 1, user.time + 2), [])
    }
    const searchEvents = async (...filters) => {
      const { stdout } = await run('curl', ['-sS', '--fail-with-body', '--unix-socket', socket, '--get',
        'http://localhost/search', '--data-urlencode', 'q=build', '--data-urlencode', 'group=event',
        ...filters.flatMap(filter => ['--data-urlencode', filter]),
      ])
      return new Set(stdout.trim().split('\n').map(line => JSON.parse(line).sessionId))
    }
    assert.deepEqual(await searchEvents(), new Set([main.id, second.id]))
    assert.deepEqual(await searchEvents('session=' + main.id), new Set([main.id]))
    assert.deepEqual(await searchEvents('session=' + main.id, 'session=' + second.id, 'cwd=/second'), new Set([second.id]))
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
