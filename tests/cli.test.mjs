import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cliPath = fileURLToPath(new URL('../bin/dsh-sessions', import.meta.url))
const awkward = ['q=it\'s "$HOME" `id` a=b 中文\nsecond line', 'session=a b', 'session=-x', 'cwd=/tmp/$(touch nope)']

// Echoes each request as one NDJSON line; `mode` selects the stream's two failure framings.
async function fakeStream(t, socketPath, name = 'fake') {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const line = JSON.stringify({ server: name, path: url.pathname, params: [...url.searchParams] }) + '\n'
    const error = JSON.stringify({ error: { code: 'FAKE', message: 'broken' } }) + '\n'
    const mode = url.searchParams.get('mode')
    if (mode === 'fail') return response.writeHead(404).end(error)
    if (mode === 'slow') return setTimeout(() => response.end(line), 3000)
    response.write(line)
    if (mode === 'abort') return response.write(error, () => response.destroy())
    response.end()
  })
  server.listen(socketPath)
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return socketPath
}

async function home(t) {
  const root = await mkdtemp(join(tmpdir(), 'session-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.dsh', 'run'), { recursive: true })
  return { root, run: join(root, '.dsh', 'run'), env: { PATH: process.env.PATH, HOME: root } }
}

function cli(args, env, file = cliPath, argv = args) {
  return new Promise(resolve => {
    execFile(file, argv, { env, timeout: 5000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }))
  })
}

const lines = stdout => stdout.trimEnd().split('\n').map(line => JSON.parse(line))
const pairs = args => args.map(arg => [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)])

test('each name=value becomes one URL-encoded parameter, repeats and awkward values intact', async t => {
  const { root, env } = await home(t)
  const socket = await fakeStream(t, join(root, 'explicit.sock'))
  const result = await cli(['--socket', socket, 'search', ...awkward], env)
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lines(result.stdout), [{ server: 'fake', path: '/search', params: pairs(awkward) }])
})

test('error responses, mid-stream aborts and --max-time exit with the status of the documented raw curl request', async t => {
  const { root, env } = await home(t)
  const socket = await fakeStream(t, join(root, 'explicit.sock'))
  // The raw protocol request from the skill; the CLI must fail the same way it does.
  const raw = (mode, maxTime = '300') => cli(null, env, 'curl', ['-sS', '--fail-with-body', '--max-time', maxTime,
    '--unix-socket', socket, '--get', 'http://localhost/events', '--data-urlencode', 'mode=' + mode])
  const failed = await cli(['--socket', socket, 'events', 'mode=fail'], env)
  assert.equal(failed.code, (await raw('fail')).code)
  assert.notEqual(failed.code, 0)
  assert.deepEqual(lines(failed.stdout), [{ error: { code: 'FAKE', message: 'broken' } }])
  const aborted = await cli(['--socket', socket, 'events', 'mode=abort'], env)
  assert.equal(aborted.code, (await raw('abort')).code)
  assert.notEqual(aborted.code, 0)
  assert.deepEqual(lines(aborted.stdout).map(line => line.error?.code ?? line.path), ['/events', 'FAKE'])
  const [slow, rawSlow] = await Promise.all([cli(['--socket', socket, '--max-time', '1', 'events', 'mode=slow'], env), raw('slow', '1')])
  assert.equal(slow.code, rawSlow.code)
  assert.notEqual(slow.code, 0)
  assert.equal(slow.stdout, '')
})

test('an explicitly empty --socket or --profile fails instead of querying another Host', async t => {
  const { root, env } = await home(t)
  const current = await fakeStream(t, join(root, 'current.sock'))
  for (const option of ['--socket', '--profile']) {
    const result = await cli([option, '', 'sessions'], { ...env, DSH_SESSION_STREAM: current })
    assert.equal(result.code, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, new RegExp(option))
  }
})

test('a missing socket fails before curl runs', async t => {
  const { root, env } = await home(t)
  const missing = join(root, 'missing.sock')
  for (const extra of [{}, { DSH_SESSION_STREAM: missing }]) {
    const result = await cli(extra.DSH_SESSION_STREAM ? ['sessions'] : ['--socket', missing, 'sessions'], { ...env, ...extra })
    assert.equal(result.code, 2)
    assert.equal(result.stdout, '')
    assert.ok(result.stderr.includes(missing), result.stderr)
  }
})

test('socket resolution: --socket, then --profile, then DSH_SESSION_STREAM, then the only socket under DSH_HOME', async t => {
  const { root, run, env } = await home(t)
  const served = async (args, extra = {}) => {
    const result = await cli([...args, 'sessions'], { ...env, ...extra })
    return result.code === 0 ? lines(result.stdout)[0].server : result
  }
  const none = await served([])
  assert.equal(none.code, 2)
  assert.match(none.stderr, /no running session stream here/)
  assert.ok(none.stderr.includes(join(run, 'session-stream-*.sock')))

  await fakeStream(t, join(run, 'session-stream-web.sock'), 'web')
  const current = await fakeStream(t, join(root, 'current.sock'), 'current')
  const explicit = await fakeStream(t, join(root, 'explicit.sock'), 'explicit')
  await writeFile(join(run, 'session-stream-stray.sock'), '')
  assert.equal(await served([]), 'web', 'a regular file named like a socket is not a candidate')
  assert.equal(await served([], { DSH_SESSION_STREAM: current }), 'current')
  assert.equal(await served(['--socket', explicit], { DSH_SESSION_STREAM: current }), 'explicit')

  await fakeStream(t, join(run, 'session-stream-headless.sock'), 'headless')
  const several = await served([])
  assert.equal(several.code, 2)
  assert.match(several.stderr, /--profile/)
  for (const name of ['web', 'headless']) assert.ok(several.stderr.includes(join(run, `session-stream-${name}.sock`)))
  assert.ok(!several.stderr.includes('stray'))
  assert.equal(await served(['--profile', 'headless']), 'headless')
  assert.equal(await served(['--profile', 'headless'], { DSH_SESSION_STREAM: current }), 'headless')

  const other = join(root, 'other-home')
  await mkdir(join(other, 'run'), { recursive: true })
  await fakeStream(t, join(other, 'run', 'session-stream-nas.sock'), 'other-home')
  assert.equal(await served([], { DSH_HOME: other }), 'other-home')
})

test('piped to `bash -s` behind a remote-style shell string, the script discovers the socket and keeps every argument', async t => {
  const { run, env } = await home(t)
  await fakeStream(t, join(run, 'session-stream-web.sock'), 'web')
  // ssh joins its arguments into one string for the remote shell, so the caller quotes them with printf %q.
  const recipe = 'bash -c "bash -s -- $(printf \'%q \' "$@")" < "$CLI"'
  const result = await cli(null, { ...env, CLI: cliPath }, 'bash', ['-c', recipe, 'remote', 'events', ...awkward])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(lines(result.stdout), [{ server: 'web', path: '/events', params: pairs(awkward) }])
})
