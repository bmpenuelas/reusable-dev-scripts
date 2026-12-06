import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { METRO_DEFAULT_PORT, describeMetro, probeMetro, sameProject } from '../dist/metro.js'

async function serve(handler) {
  const server = createServer(handler)
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return { port: server.address().port, close: () => new Promise(done => { server.close(done); server.closeAllConnections() }) }
}

test('probeMetro recognizes a Metro dev server and reads the project it serves', async () => {
  const metro = await serve((request, response) => {
    if (request.url !== '/status') { response.writeHead(404).end(); return }
    response.writeHead(200, { 'X-React-Native-Project-Root': encodeURI('/work/my app') }).end('packager-status:running')
  })
  try {
    assert.deepEqual(await probeMetro(metro.port), { running: true, projectRoot: '/work/my app' })
  } finally { await metro.close() }
})

test('probeMetro does not take another server, a failing Metro or a closed port for a running Metro', async () => {
  const other = await serve((request, response) => response.writeHead(200).end('<html>hello</html>'))
  const failing = await serve((request, response) => response.writeHead(500).end('packager-status:running'))
  const silent = await serve(() => undefined)
  const unnamed = await serve((request, response) => response.writeHead(200).end('packager-status:running'))
  try {
    assert.deepEqual(await probeMetro(other.port), { running: false })
    assert.deepEqual(await probeMetro(failing.port), { running: false })
    assert.deepEqual(await probeMetro(silent.port, fetch, 100), { running: false }, 'a server that never answers is given up on')
    assert.deepEqual(await probeMetro(unnamed.port), { running: true }, 'a Metro that names no project reports none')
  } finally { await Promise.all([other.close(), failing.close(), silent.close(), unnamed.close()]) }
  assert.deepEqual(await probeMetro(other.port, fetch, 500), { running: false }, 'a closed port')
})

test('probeMetro asks only the loopback addresses of this machine', async () => {
  const urls = []
  await probeMetro(8081, async url => { urls.push(String(url)); throw new Error('refused') })
  assert.deepEqual(urls, ['http://127.0.0.1:8081/status', 'http://[::1]:8081/status'])
  assert.equal(METRO_DEFAULT_PORT, 8081)
})

test('sameProject compares real folders, not spellings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reusable-dev-scripts-'))
  await mkdir(join(root, 'app'))
  const app = join(root, 'app')
  assert.equal(sameProject(app, app), true)
  assert.equal(sameProject(`${app}${sep}`, app), true, 'a trailing separator')
  assert.equal(sameProject(join(app, '..', 'app'), app), true, 'a dotted path')
  assert.equal(sameProject(join(root, 'other'), app), false)
  assert.equal(sameProject(undefined, app), false, 'a server that names no project is not assumed to be this one')
})

test('describeMetro says what answers on the port', () => {
  const root = join(tmpdir(), 'reusable-dev-scripts-describe')
  assert.match(describeMetro({ running: false }, 8081, root), /No Metro dev server answers on port 8081/)
  assert.match(describeMetro({ running: true, projectRoot: root }, 8081, root), /Metro for this app is running on port 8081/)
  assert.match(describeMetro({ running: true, projectRoot: join(root, 'x') }, 8082, root), /Port 8082 is held by a Metro dev server for .*x, not for this app/)
  assert.match(describeMetro({ running: true }, 8082, root), /for another project/)
})
