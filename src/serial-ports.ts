import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { platform as currentPlatform } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireValue } from './runtime.js'
import type { Context } from './context.js'

/** Espressif's USB vendor ID: the chip's own USB-Serial/JTAG (and TinyUSB) interface. */
export const ESPRESSIF_USB_VID = '303a'
/** WCH (CH340/CH343), Silicon Labs (CP210x), FTDI and Prolific: the USB-UART bridges boards put on their UART pins. */
const bridgeVendors = new Set(['1a86', '10c4', '0403', '067b'])

export interface SerialPort { path: string; vid: string; pid: string; description: string }
export type SerialPortKind = 'native' | 'bridge' | 'other'
export interface ResolvedLogPort { port: string; requestedPort: string; detected: boolean }

/** What port discovery needs from the machine; replaceable in tests. */
export interface SerialPortHost {
  listPorts(): SerialPort[] | Promise<SerialPort[]>
  wait(milliseconds: number): Promise<void>
  now(): number
}
export function realSerialPortHost(): SerialPortHost {
  return { listPorts: () => listSerialPorts(), wait: milliseconds => sleep(milliseconds), now: () => Date.now() }
}

/** Drops the Windows device-namespace prefix and upper-cases COM names so two spellings of one port compare equal. */
export function normalizePortPath(path: string): string {
  const text = String(path || '').trim().replace(/^\\\\\.\\/u, '')
  return /^com\d+$/iu.test(text) ? text.toUpperCase() : text
}

/**
 * `native` is the chip's own USB (Espressif VID 303A), `bridge` a USB-UART adapter and `other` anything else. Without a
 * vendor ID (macOS, minimal Linux) the device node name decides.
 */
export function classifyPort(port: Partial<SerialPort> | undefined): SerialPortKind {
  const vid = String(port?.vid ?? '').toLowerCase()
  if (vid === ESPRESSIF_USB_VID) return 'native'
  if (bridgeVendors.has(vid)) return 'bridge'
  if (vid) return 'other'
  const path = String(port?.path ?? '')
  if (/(^|[/\\])(cu|tty)\.usbmodem|ttyACM\d+$/iu.test(path)) return 'native'
  if (/(^|[/\\])(cu|tty)\.(usbserial|wchusbserial|SLAB_USBtoUART)|ttyUSB\d+$/iu.test(path)) return 'bridge'
  return 'other'
}

export function describePort(port: SerialPort): string {
  const kind = classifyPort(port)
  const label = kind === 'native' ? 'native USB' : kind === 'bridge' ? 'USB-UART bridge' : 'serial port'
  const detail = port.description ? ` "${port.description}"` : ''
  const id = port.vid ? ` [${port.vid.toUpperCase()}:${(port.pid || '????').toUpperCase()}]` : ''
  return `${port.path} (${label}${detail}${id})`
}

function vidPid(text: unknown) {
  const match = /VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/iu.exec(String(text ?? ''))
  return match ? { vid: match[1]!.toLowerCase(), pid: match[2]!.toLowerCase() } : { vid: '', pid: '' }
}

/** Parses the JSON of the Windows PnP query: one object, an array or nothing. Entries without a `(COMn)` name are skipped. */
export function parseWindowsPortList(stdout: string): SerialPort[] {
  const text = String(stdout || '').trim()
  if (!text) return []
  const parsed: unknown = JSON.parse(text)
  const entries = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ Name?: unknown; PNPDeviceID?: unknown } | null>
  const ports: SerialPort[] = []
  for (const entry of entries) {
    const name = String(entry?.Name ?? ''), match = /\((COM\d+)\)\s*$/iu.exec(name)
    if (!match) continue
    ports.push({ path: normalizePortPath(match[1]!), description: name.replace(/\s*\(COM\d+\)\s*$/iu, ''), ...vidPid(entry?.PNPDeviceID) })
  }
  return ports
}

function listWindowsPorts(): SerialPort[] {
  const script = "Get-CimInstance Win32_PnPEntity -Filter \"Name like '%(COM%'\" | Select-Object Name,PNPDeviceID | ConvertTo-Json -Compress"
  for (const shell of ['powershell.exe', 'pwsh']) {
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (result.error || result.status !== 0) continue
    try { return parseWindowsPortList(result.stdout) } catch { continue }
  }
  return []
}

function sysfsUsbId(tty: string): Omit<SerialPort, 'path'> {
  try {
    let directory = realpathSync(join('/sys/class/tty', tty, 'device'))
    for (let depth = 0; depth < 6; depth++) {
      if (existsSync(join(directory, 'idVendor'))) {
        const read = (name: string) => { try { return readFileSync(join(directory, name), 'utf8').trim().toLowerCase() } catch { return '' } }
        return { description: read('product'), pid: read('idProduct'), vid: read('idVendor') }
      }
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  } catch { /* the name decides */ }
  return { description: '', pid: '', vid: '' }
}

function names(directory: string): string[] { try { return readdirSync(directory) } catch { return [] } }

/** USB serial ports of this machine. Best effort: an enumeration that fails reports no ports instead of throwing. */
export function listSerialPorts(platform: string = currentPlatform()): SerialPort[] {
  try {
    if (platform === 'win32') return listWindowsPorts()
    if (platform === 'linux') return names('/sys/class/tty').filter(name => /^tty(ACM|USB)\d+$/u.test(name)).map(name => ({ path: `/dev/${name}`, ...sysfsUsbId(name) }))
    if (platform === 'darwin') return names('/dev').filter(name => /^cu\.(usbmodem|usbserial|wchusbserial|SLAB_USBtoUART)/u.test(name)).map(name => ({ path: `/dev/${name}`, description: '', pid: '', vid: '' }))
  } catch { /* enumeration is advisory */ }
  return []
}

export interface ResolveOptions {
  /** The port the board is flashed through, often a UART bridge. */
  port?: string
  /** An explicit native USB port. Used as given; refused only when it is currently listed as a UART bridge. */
  nativePort?: string
  /** False keeps `port` whatever it is. */
  auto?: boolean
  timeoutSeconds?: number
  intervalMs?: number
}

/**
 * Chooses the port a firmware's own serial output (USB-Serial/JTAG, `Serial` over native USB) arrives on. Boards with two
 * USB connectors flash through a UART bridge, which carries only the ROM and IDF console, never the application's lines.
 *
 * - `nativePort` wins and is never searched for: it may not be listed yet, because the native port only enumerates once
 *   the freshly flashed firmware runs.
 * - A `port` that is not a known UART bridge is returned unchanged.
 * - A bridge `port` waits up to `timeoutSeconds` for exactly one other native port. Several candidates are refused instead
 *   of guessed, so a second board on the bench is never picked by mistake.
 */
export async function resolveFirmwareLogPort(options: ResolveOptions, host: SerialPortHost = realSerialPortHost(), log: (message: string) => void = () => undefined): Promise<ResolvedLogPort> {
  const { port = '', nativePort = '', auto = true, timeoutSeconds = 30, intervalMs = 1000 } = options
  requireValue(port || nativePort, 'Name the board\'s port with --port or --native-port')
  if (nativePort) {
    const wanted = normalizePortPath(nativePort)
    const listed = (await host.listPorts()).find(entry => normalizePortPath(entry.path) === wanted)
    requireValue(!listed || classifyPort(listed) !== 'bridge', `--native-port ${nativePort} is ${listed ? describePort(listed) : ''}, not a native USB port. Pass the board's native USB port (Espressif VID 303A), or use --port with --no-auto to keep a UART bridge.`)
    return { port: nativePort, requestedPort: port || nativePort, detected: false }
  }
  const requested = normalizePortPath(port)
  const unchanged = { port, requestedPort: port, detected: false }
  if (!auto) return unchanged
  const known = (await host.listPorts()).find(entry => normalizePortPath(entry.path) === requested)
  if (!known || classifyPort(known) !== 'bridge') return unchanged
  log(`${describePort(known)} is a UART bridge. The firmware's own output arrives on the chip's native USB port, so looking for it (connect the board's second USB-C connector, or pass --no-auto to keep this port)...`)
  const deadline = host.now() + timeoutSeconds * 1000
  for (;;) {
    const candidates = (await host.listPorts()).filter(entry => classifyPort(entry) === 'native' && normalizePortPath(entry.path) !== requested)
    if (candidates.length === 1) {
      log(`Using ${describePort(candidates[0]!)}.`)
      return { port: candidates[0]!.path, requestedPort: port, detected: true }
    }
    requireValue(candidates.length === 0, `Several native USB serial ports are connected: ${candidates.map(describePort).join(', ')}. Choose the board's own with --native-port.`)
    if (host.now() >= deadline) break
    await host.wait(intervalMs)
  }
  throw new Error(`${describePort(known)} is a UART bridge and no native USB serial port (Espressif VID 303A) appeared within ${Math.round(timeoutSeconds)} s. Connect the board's second USB-C connector (usually the one labelled USB, not UART/COM) and run again, or pass --no-auto to keep this port.`)
}

/** `rds esp32 ports`: list the USB serial ports, or with --port / --native-port choose the one the firmware's output arrives on. */
export async function esp32Ports(ctx: Context, print: (message: string) => void = ctx.log, host: SerialPortHost = realSerialPortHost()) {
  const format = ctx.choice('format', ['text', 'json'], 'text')
  const port = ctx.string('port'), nativePort = ctx.string('native-port')
  const timeout = Number(ctx.string('timeout', '30'))
  requireValue(Number.isFinite(timeout) && timeout > 0 && timeout <= 3600, '--timeout must be a number of seconds from 1 to 3600')
  if (ctx.dryRun) { ctx.log(`[plan] ${port || nativePort ? 'Choose the firmware serial port' : 'List USB serial ports'}`); return }
  if (!port && !nativePort) {
    requireValue(!ctx.boolean('no-auto'), '--no-auto needs --port')
    const ports = (await host.listPorts()).map(entry => ({ ...entry, kind: classifyPort(entry) }))
    if (format === 'json') print(JSON.stringify({ ports }, null, 2))
    else if (ports.length === 0) ctx.log('[rds] No USB serial ports found')
    else for (const entry of ports) print(describePort(entry))
    return
  }
  const resolved = await resolveFirmwareLogPort({ port, nativePort, auto: !ctx.boolean('no-auto'), timeoutSeconds: timeout }, host, ctx.log)
  if (format === 'json') print(JSON.stringify(resolved, null, 2))
  else print(resolved.port)
}
