import test from 'node:test'
import assert from 'node:assert/strict'
import { pickLanAddress, lanAddress, expandLanAddress } from '../dist/network.js'
import { Failure } from '../dist/runtime.js'
import { commands, main } from '../dist/cli.js'
import { expoInstall, expoStart } from '../dist/expo.js'
import { androidInstall } from '../dist/android.js'
import { waitHttp } from '../dist/wait.js'
import { fixture } from './helpers.mjs'

for (const key of ['CI', 'RDS_NON_INTERACTIVE', 'RDS_LAN_ADDRESS', 'REACT_NATIVE_PACKAGER_HOSTNAME']) delete process.env[key]

const nic = (address, mac = 'aa:bb:cc:00:00:01', extra = {}) => ({ address, family: 'IPv4', internal: false, mac, netmask: '255.255.255.0', cidr: null, ...extra })

test('real adapters beat WSL, Hyper-V, Docker and VPN adapters, whatever the order', () => {
  const interfaces = {
    'vEthernet (WSL)': [nic('172.28.0.1', '00:15:5d:01:02:03')],
    'Ethernet 3': [nic('172.17.0.1', '02:42:ac:11:00:01')],
    'Tailscale': [nic('100.100.1.2')],
    'Loopback Pseudo-Interface 1': [nic('127.0.0.1', '00:00:00:00:00:00', { internal: true })],
    'Wi-Fi': [nic('fe80::1', 'aa:bb:cc:00:00:02', { family: 'IPv6' }), nic('192.168.1.199', 'aa:bb:cc:00:00:03')]
  }
  assert.equal(pickLanAddress(interfaces), '192.168.1.199')
  const reversed = Object.fromEntries(Object.entries(interfaces).reverse())
  assert.equal(pickLanAddress(reversed), '192.168.1.199')
})

test('a virtual adapter is still used when nothing else exists, and public or link-local addresses never are', () => {
  assert.equal(pickLanAddress({ eth0: [nic('172.20.0.5', '00:50:56:aa:bb:cc')] }), '172.20.0.5')
  assert.equal(pickLanAddress({ eth0: [nic('169.254.3.4')], wlan0: [nic('8.8.8.8')], tun0: [nic('100.64.0.1')] }), undefined)
  assert.equal(pickLanAddress({}), undefined)
})

test('Wi-Fi and Ethernet names, then 192.168 before 10 before 172, order the real adapters', () => {
  assert.equal(pickLanAddress({ 'Some Adapter': [nic('192.168.5.5')], 'Ethernet': [nic('10.0.0.8')] }), '10.0.0.8')
  assert.equal(pickLanAddress({ en0: [nic('10.0.0.8')], en1: [nic('192.168.5.5')] }), '192.168.5.5')
  assert.equal(pickLanAddress({ en0: [nic('172.16.0.8')], en1: [nic('10.1.1.1')] }), '10.1.1.1')
})

test('RDS_LAN_ADDRESS overrides detection and must be an IPv4 address', () => {
  assert.equal(lanAddress({ RDS_LAN_ADDRESS: '192.168.9.9' }, {}), '192.168.9.9')
  assert.throws(() => lanAddress({ RDS_LAN_ADDRESS: 'my-pc.local' }, {}), Failure)
})

test('{lan-address} is only looked up when present, and becomes empty when the machine has no network', () => {
  process.env.RDS_LAN_ADDRESS = '192.168.7.7'
  try { assert.equal(expandLanAddress('http://{lan-address}:3000/{lan-address}'), 'http://192.168.7.7:3000/192.168.7.7') } finally { delete process.env.RDS_LAN_ADDRESS }
  assert.equal(expandLanAddress('no token'), 'no token')
})

test('environment values expand {lan-address} next to the existing tokens', async () => {
  process.env.RDS_LAN_ADDRESS = '192.168.7.7'
  try {
    const f = await fixture({ version: 1, expo: { root: 'app', environment: { APP_ENV: '{env}', APP_LAN: '{lan-address}' } } }, { platform: 'android', 'dry-run': true })
    await expoStart(f.ctx)
    const env = f.ctx.plan.find(step => step.command === 'expo').env
    assert.equal(env.APP_LAN, '192.168.7.7')
    assert.equal(env.REACT_NATIVE_PACKAGER_HOSTNAME, '192.168.7.7', 'Metro advertises the LAN address, not a virtual adapter')
    const local = await fixture({ version: 1, expo: { root: 'app' } }, { host: 'localhost', 'dry-run': true })
    await expoStart(local.ctx)
    assert.equal(local.ctx.plan.find(step => step.command === 'expo').env.REACT_NATIVE_PACKAGER_HOSTNAME, undefined)
  } finally { delete process.env.RDS_LAN_ADDRESS }
})

test('net address prints the address and is a registered command', async () => {
  assert.ok(commands['net address'])
  process.env.RDS_LAN_ADDRESS = '192.168.7.8'
  try {
    const lines = []
    await main(['net', 'address', '--cwd', (await fixture()).root], undefined, line => lines.push(line))
    assert.deepEqual(lines, ['192.168.7.8'])
  } finally { delete process.env.RDS_LAN_ADDRESS }
})

test('a wait target URL can use {lan-address}', async () => {
  process.env.RDS_LAN_ADDRESS = '192.168.7.9'
  try {
    const f = await fixture({ version: 1, wait: { targets: { api: { url: 'http://{lan-address}:3000/health', timeout: 2 } } } }, {})
    const seen = []
    await waitHttp(f.ctx, async url => { seen.push(String(url)); return new Response('ok', { status: 200 }) })
    assert.deepEqual(seen, ['http://192.168.7.9:3000/health'])
  } finally { delete process.env.RDS_LAN_ADDRESS }
})

const expoConfig = { version: 1, expo: { root: 'app', environment: { APP_ENV: '{env}' } }, android: { appIdByEnv: { development: 'com.example.app.development', production: 'com.example.app' } } }

test('expo install prebuilds, assembles an APK with the environment variables and installs it on the physical device', async () => {
  const f = await fixture(expoConfig, { platform: 'android', physical: true, launch: true })
  await f.file('app/android/gradlew.bat', ''); await f.file('app/android/gradlew', '')
  await f.file('app/android/app/build/outputs/apk/debug/app-debug.apk', 'synthetic APK')
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.args[0] === 'devices') return { stdout: 'emulator-5554\tdevice\nphone-1\tdevice\n', stderr: '' }
    if (step.args.includes('path')) return { stdout: 'package:/fixture/base.apk\n', stderr: '' }
    return { stdout: 'Success\n', stderr: '' }
  }
  await expoInstall(f.ctx, async () => ({ running: false }))
  assert.ok(f.messages.some(line => /Warning: No Metro dev server answers on port 8081.*rds expo start/u.test(line)), 'a debug build without Metro is called out')
  const expo = f.calls.find(step => step.command === 'expo'), gradle = f.calls.find(step => /gradlew/u.test(step.command))
  assert.deepEqual(expo.args.slice(0, 3), ['prebuild', '--platform', 'android'])
  assert.ok(gradle.args.includes(':app:assembleDebug'))
  assert.equal(gradle.env.APP_ENV, 'development')
  const adbCalls = f.calls.filter(step => /adb/u.test(step.command))
  assert.deepEqual(adbCalls.map(step => step.label), ['List Android devices', 'Install Android APK', 'Verify installed Android package', 'Launch Android app'])
  assert.ok(adbCalls.every(step => step.args[0] === 'devices' || step.args[1] === 'phone-1'), 'the emulator is skipped with --physical')
  assert.equal(adbCalls[2].args.at(-1), 'com.example.app.development')
  assert.deepEqual(adbCalls[3].args, ['-s', 'phone-1', 'shell', 'monkey', '-p', 'com.example.app.development', '-c', 'android.intent.category.LAUNCHER', '1'])
})

test('expo install --configuration release builds the release APK, and a protected environment still needs approval', async () => {
  const f = await fixture(expoConfig, { platform: 'android', configuration: 'release', device: 'phone-1', 'dry-run': true })
  await expoInstall(f.ctx, async () => { throw new Error('a release build embeds its JavaScript and needs no Metro') })
  assert.ok(f.ctx.plan.some(step => step.args.includes(':app:assembleRelease')))
  await assert.rejects(expoInstall((await fixture(expoConfig, { platform: 'android', env: 'production' })).ctx), /--allow-production/)
  await assert.rejects(expoInstall((await fixture(expoConfig, { platform: 'ios', 'dry-run': true })).ctx), /installs an APK on Android/)
  await assert.rejects(expoInstall((await fixture(expoConfig, { platform: 'android', format: 'aab', 'dry-run': true })).ctx), /always builds an APK/)
})

test('android install --launch needs the application ID of the selected environment', async () => {
  const f = await fixture({ version: 1, android: { root: 'android', appIdByEnv: { staging: 'com.example.app.staging' } } }, { physical: true, launch: true, 'dry-run': true })
  await assert.rejects(androidInstall(f.ctx), /Configure android.appId/)
  const staging = await fixture({ version: 1, android: { root: 'android', appIdByEnv: { staging: 'com.example.app.staging' } } }, { physical: true, launch: true, env: 'staging', 'dry-run': true })
  await androidInstall(staging.ctx)
  assert.ok(staging.ctx.plan.some(step => step.args.includes('monkey') && step.args.includes('com.example.app.staging')))
})
