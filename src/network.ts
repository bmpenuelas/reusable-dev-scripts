import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { isIP } from 'node:net'
import { Failure } from './runtime.js'

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>

/** Adapters a phone on the Wi-Fi cannot reach: hypervisor and container bridges, VPNs and tunnels. They rank last, never first. */
const VIRTUAL_NAME = /^(vethernet|vboxnet|vmnet|docker|br-|veth|virbr|utun|tun|tap|ppp|wg|zt|isatap|teredo)|wsl|hyper-v|virtualbox|vmware|loopback|bluetooth|tailscale|zerotier|npcap|vpn|vethernet/iu
const VIRTUAL_MAC = /^(00:15:5d|00:50:56|00:0c:29|00:05:69|08:00:27|0a:00:27|02:42)/iu
const PREFERRED_NAME = /wi-?fi|wlan|wireless|^en\d|^eth|ethernet/iu

/** Private IPv4 ranges only: 10/8, 172.16/12 and 192.168/16. Link-local (169.254) and carrier-grade NAT (100.64, used by VPN overlays) are not LAN addresses. */
function privateRank(address: string): number {
  if (address.startsWith('192.168.')) return 0
  if (address.startsWith('10.')) return 1
  if (/^172\.(1[6-9]|2\d|3[01])\./u.test(address)) return 2
  return -1
}

/**
 * The private IPv4 address of this machine that a phone on the same network most likely reaches: real adapters before
 * virtual ones (WSL, Hyper-V, Docker, VPN), then Wi-Fi/Ethernet names, then 192.168 before 10 before 172 (Docker's default range).
 * Virtual adapters are still returned when nothing else exists, so a single-adapter virtual machine works.
 */
export function pickLanAddress(interfaces: Interfaces): string | undefined {
  const candidates: { address: string; score: number }[] = []
  for (const [name, addresses] of Object.entries(interfaces)) for (const entry of addresses ?? []) {
    if (entry.family !== 'IPv4' || entry.internal) continue
    const rank = privateRank(entry.address)
    if (rank < 0) continue
    const virtual = VIRTUAL_NAME.test(name) || VIRTUAL_MAC.test(entry.mac ?? '')
    candidates.push({ address: entry.address, score: (virtual ? 100 : 0) + (PREFERRED_NAME.test(name) ? 0 : 10) + rank })
  }
  return candidates.sort((a, b) => a.score - b.score)[0]?.address
}

/** `RDS_LAN_ADDRESS` (an IPv4 address) overrides detection, for machines whose adapters cannot be told apart. */
export function lanAddress(env: NodeJS.ProcessEnv = process.env, interfaces: Interfaces = networkInterfaces()): string | undefined {
  const override = env.RDS_LAN_ADDRESS?.trim()
  if (override) {
    if (isIP(override) !== 4) throw new Failure('RDS_LAN_ADDRESS must be an IPv4 address')
    return override
  }
  return pickLanAddress(interfaces)
}

/** Like `lanAddress`, but a failure names what needed it. */
export function requireLanAddress(what: string, env?: NodeJS.ProcessEnv, interfaces?: Interfaces): string {
  const address = lanAddress(env, interfaces)
  if (!address) throw new Failure(`No private IPv4 address was found for ${what}; connect to the network, or set RDS_LAN_ADDRESS`)
  return address
}

/** Replaces `{lan-address}` in a value. The address is only looked up when the value contains the token; none found gives an empty string. */
export function expandLanAddress(value: string): string {
  return value.includes('{lan-address}') ? value.replaceAll('{lan-address}', lanAddress() ?? '') : value
}
