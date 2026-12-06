import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyPort, esp32Ports, normalizePortPath, parseWindowsPortList, resolveFirmwareLogPort } from '../dist/serial-ports.js'
import { main } from '../dist/cli.js'
import { fixture } from './helpers.mjs'

const bridge = { path: 'COM5', vid: '1a86', pid: '55d3', description: 'USB-Enhanced-SERIAL CH343' }
const native = { path: 'COM7', vid: '303a', pid: '1001', description: 'USB Serial Device' }
const second = { ...native, path: 'COM9' }
const legacy = { path: 'COM1', vid: '', pid: '', description: 'Communications Port' }

/** A fake machine: the port list can change between polls, and waiting only advances a fake clock. */
function host(lists) {
  let polls = 0, clock = 0
  const ports = () => (typeof lists === 'function' ? lists(polls) : lists)
  return { polls: () => polls, listPorts: () => { polls++; return ports() }, wait: async milliseconds => { clock += milliseconds }, now: () => clock }
}

test('ports are classified by USB vendor, with device node names as the fallback', () => {
  assert.equal(classifyPort(bridge), 'bridge')
  assert.equal(classifyPort(native), 'native')
  assert.equal(classifyPort(legacy), 'other')
  assert.equal(classifyPort({ path: '/dev/cu.usbmodem1101' }), 'native')
  assert.equal(classifyPort({ path: '/dev/cu.wchusbserial1410' }), 'bridge')
  assert.equal(classifyPort({ path: '/dev/ttyACM0' }), 'native')
  assert.equal(classifyPort({ path: '/dev/ttyUSB0' }), 'bridge')
  assert.equal(classifyPort({ path: '/dev/ttyUSB0', vid: '0000' }), 'other')
})

test('Windows port names compare equal across spellings', () => {
  assert.equal(normalizePortPath('com5'), 'COM5')
  assert.equal(normalizePortPath('\\\\.\\COM12'), 'COM12')
  assert.equal(normalizePortPath('/dev/ttyUSB0'), '/dev/ttyUSB0')
})

test('the Windows PnP listing parses for one port, several and none', () => {
  assert.deepEqual(parseWindowsPortList(JSON.stringify({ Name: 'USB-Enhanced-SERIAL CH343 (COM5)', PNPDeviceID: 'USB\\VID_1A86&PID_55D3\\5D33047046' })), [bridge])
  const parsed = parseWindowsPortList(JSON.stringify([
    { Name: 'USB Serial Device (COM7)', PNPDeviceID: 'USB\\VID_303A&PID_1001&MI_00\\8&1A2B3C4D&0&0000' },
    { Name: 'Communications Port (COM1)', PNPDeviceID: 'ACPI\\PNP0501\\0' },
    { Name: 'No port name', PNPDeviceID: 'X' },
  ]))
  assert.deepEqual(parsed.map(entry => [entry.path, entry.vid, entry.pid]), [['COM7', '303a', '1001'], ['COM1', '', '']])
  assert.deepEqual(parseWindowsPortList(''), [])
})

test('a port that is not a UART bridge, an unknown port and --no-auto are returned unchanged', async () => {
  const machine = host([bridge, native, legacy])
  for (const port of ['COM7', 'COM1', 'COM99']) assert.deepEqual(await resolveFirmwareLogPort({ port }, machine), { port, requestedPort: port, detected: false })
  assert.deepEqual(await resolveFirmwareLogPort({ port: 'COM5', auto: false }, machine), { port: 'COM5', requestedPort: 'COM5', detected: false })
})

test('a UART bridge is replaced by the single native port', async () => {
  const logs = []
  assert.deepEqual(await resolveFirmwareLogPort({ port: 'com5' }, host([bridge, native, legacy]), line => logs.push(line)), { port: 'COM7', requestedPort: 'com5', detected: true })
  assert.match(logs.join('\n'), /UART bridge/u)
})

test('the native port is waited for until it enumerates, and only up to the timeout', async () => {
  const late = host(polls => (polls < 4 ? [bridge] : [bridge, native]))
  assert.equal((await resolveFirmwareLogPort({ port: 'COM5', timeoutSeconds: 60 }, late)).port, 'COM7')
  assert.ok(late.polls() >= 4)
  const never = host([bridge])
  await assert.rejects(resolveFirmwareLogPort({ port: 'COM5', timeoutSeconds: 3 }, never), /UART bridge and no native USB serial port.*within 3 s.*second USB-C.*--no-auto/su)
  assert.ok(never.polls() <= 6)
})

test('several native ports are refused instead of guessed', async () => {
  await assert.rejects(resolveFirmwareLogPort({ port: 'COM5' }, host([bridge, native, second])), /Several native USB serial ports.*COM7.*COM9.*--native-port/su)
})

test('an explicit native port is used as given: not searched for, not awaited, and it wins over --no-auto', async () => {
  const machine = host([bridge, native, second])
  assert.deepEqual(await resolveFirmwareLogPort({ port: 'COM5', nativePort: 'COM9' }, machine), { port: 'COM9', requestedPort: 'COM5', detected: false })
  assert.equal(machine.polls(), 1)
  assert.equal((await resolveFirmwareLogPort({ nativePort: 'COM7' }, host([bridge]))).port, 'COM7')
  assert.equal((await resolveFirmwareLogPort({ port: 'COM5', auto: false, nativePort: 'COM7' }, machine)).port, 'COM7')
  await assert.rejects(resolveFirmwareLogPort({ port: 'COM5', nativePort: 'com5' }, host([bridge, native])), /--native-port com5.*not a native USB port/su)
  await assert.rejects(resolveFirmwareLogPort({}, host([])), /--port or --native-port/u)
})

test('esp32 ports lists the ports and chooses the firmware port, as text or JSON', async () => {
  const run = async (flags, machine) => {
    const f = await fixture({ version: 1 }, flags), printed = []
    await esp32Ports(f.ctx, line => printed.push(line), machine)
    return { printed, messages: f.messages }
  }
  const listed = await run({ format: 'json' }, host([bridge, native]))
  assert.deepEqual(JSON.parse(listed.printed[0]).ports.map(entry => [entry.path, entry.kind]), [['COM5', 'bridge'], ['COM7', 'native']])
  assert.match((await run({}, host([bridge, native]))).printed.join('\n'), /COM7 \(native USB/u)
  assert.match((await run({}, host([]))).messages.join('\n'), /No USB serial ports found/u)
  assert.deepEqual((await run({ port: 'COM5' }, host([bridge, native]))).printed, ['COM7'])
  const json = await run({ port: 'COM5', format: 'json' }, host([bridge, native]))
  assert.deepEqual(JSON.parse(json.printed[0]), { port: 'COM7', requestedPort: 'COM5', detected: true })
  await assert.rejects(run({ timeout: '0' }, host([])), /--timeout/u)
  await assert.rejects(run({ 'no-auto': true }, host([])), /--no-auto needs --port/u)
})

test('esp32 ports plans nothing but a line with --dry-run and rejects unknown options', async () => {
  const logs = []
  await main(['esp32', 'ports', '--dry-run', '--port', 'COM5'], async () => { throw new Error('no process') }, line => logs.push(line))
  assert.match(logs.join('\n'), /\[plan\] Choose the firmware serial port/u)
  await assert.rejects(main(['esp32', 'ports', '--bogus'], async () => ({ stdout: '', stderr: '' }), () => undefined), /Unknown option --bogus/u)
})
