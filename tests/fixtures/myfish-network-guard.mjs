/**
 * R1 网络护栏：在应用代码加载前安装，非 loopback 网络目标失败关闭。
 *
 * 用法：隔离宿主 fixture 与 crash child 必须先 import 本模块，再加载任何应用代码。
 * 审计默认写到 <batchRoot>/logs/net-audit.jsonl；可用 MYFISH_NET_AUDIT 覆盖。
 * 只允许明确的 loopback 地址与 localhost（不解析任意域名）；审计失败也会阻止请求。
 * 这是被测进程的可观察请求审计，不是全机网络隔离证明。
 */
import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixtureDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(fixtureDir, '../..')
const batchRoot = resolve(repoRoot, '../..')
const auditPath = resolve(process.env.MYFISH_NET_AUDIT || `${batchRoot}/logs/net-audit.jsonl`)
const attempts = []
let auditInitialized = false

function stripBrackets(value) {
  const host = String(value ?? '').trim().toLowerCase()
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function ipv6Words(host) {
  if (net.isIP(host) !== 6 || host.includes('%')) return null
  const halves = host.toLowerCase().split('::')
  if (halves.length > 2) return null
  const parseHalf = half => {
    if (!half) return []
    const result = []
    for (const piece of half.split(':')) {
      if (piece.includes('.')) {
        const ipv4 = piece.split('.').map(part => Number(part))
        if (ipv4.length !== 4 || ipv4.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null
        result.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(piece)) return null
        result.push(Number.parseInt(piece, 16))
      }
    }
    return result
  }
  const left = parseHalf(halves[0])
  const right = parseHalf(halves[1] ?? '')
  if (left === null || right === null) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const zeroCount = 8 - left.length - right.length
  if (zeroCount < 1) return null
  return [...left, ...Array(zeroCount).fill(0), ...right]
}

function normalizedHost(value) {
  if (value === undefined || value === null) return null
  let host = stripBrackets(value)
  if (net.isIP(host)) return host
  // Host option strings may include an IPv4/domain port. Do not mistake an
  // unbracketed IPv6 literal for host:port.
  if (!host.includes(':') || (host.match(/:/g) ?? []).length === 1) host = host.replace(/:\d+$/, '')
  return host || null
}

function isAllowedHost(value) {
  const host = normalizedHost(value)
  if (host === null) return false
  if (host === 'localhost') return true
  if (net.isIP(host) === 4) return Number(host.split('.')[0]) === 127
  const words = ipv6Words(host)
  if (!words) return false
  if (words.slice(0, 7).every(word => word === 0) && words[7] === 1) return true
  // Explicit IPv4-mapped IPv6 loopback is loopback too; 0.0.0.0 is excluded.
  return words.slice(0, 5).every(word => word === 0)
    && words[5] === 0xffff
    && (words[6] >> 8) === 127
}

function formatTarget(host, port) {
  const value = normalizedHost(host)
  if (value === null) return '<missing-target>'
  const displayHost = net.isIP(value) === 6 ? `[${value}]` : value
  return port === undefined || port === null || port === '' ? displayHost : `${displayHost}:${port}`
}

function makeBlockedError(api, target, reason = 'non-loopback-target') {
  const error = new Error(`myfish network guard: ${api} blocked ${target} (${reason})`)
  error.code = 'MYFISH_NETWORK_BLOCKED'
  error.api = api
  error.target = target
  return error
}

function record(api, target, allowed, reason) {
  const entry = { at: new Date().toISOString(), api, target: String(target), allowed, reason }
  attempts.push(entry)
  try {
    if (!auditInitialized) {
      mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 })
      appendFileSync(auditPath, '', { encoding: 'utf8', mode: 0o600 })
      auditInitialized = true
    }
    appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch (cause) {
    const error = new Error(`myfish network guard: failed to persist ${api} audit row at ${auditPath}`, { cause })
    error.code = 'MYFISH_NETWORK_AUDIT_FAILED'
    error.api = api
    error.target = String(target)
    throw error
  }
  return entry
}

function guardHost(api, host, target = formatTarget(host)) {
  const normalized = normalizedHost(host)
  const allowed = normalized !== null && isAllowedHost(normalized)
  const reason = allowed ? (normalized === 'localhost' ? 'loopback-localhost' : 'loopback-address')
    : (normalized === null ? 'missing-or-invalid-target' : 'non-loopback-target')
  record(api, target, allowed, reason)
  if (!allowed) throw makeBlockedError(api, target, reason)
  return normalized
}

function requestOptions(args) {
  const input = args[0]
  const override = args[1] && typeof args[1] === 'object' ? args[1] : {}
  if (input instanceof URL) return { url: input, options: override }
  if (typeof input === 'string') {
    try {
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) return { url: new URL(input), options: override }
    } catch { /* invalid absolute URL will be rejected as an invalid host below */ }
    return { url: null, options: override, rawHost: input.startsWith('/') ? null : input }
  }
  if (input && typeof input === 'object') return { url: null, options: { ...input, ...override } }
  return { url: null, options: override }
}

function requestTarget(args, defaultPort) {
  const { url, options, rawHost } = requestOptions(args)
  const host = options.hostname ?? options.host ?? url?.hostname ?? rawHost ?? 'localhost'
  const port = options.port ?? (url?.port || defaultPort)
  return { host, target: formatTarget(host, port) }
}

const originalNetConnect = net.connect
const originalNetCreateConnection = net.createConnection
const originalSocketConnect = net.Socket.prototype.connect
const originalTlsConnect = tls.connect
const originalHttpRequest = http.request
const originalHttpGet = http.get
const originalHttpsRequest = https.request
const originalHttpsGet = https.get
const originalDnsLookup = dns.lookup

function socketTarget(args, api, tlsMode = false) {
  const first = args[0]
  const second = args[1]
  if (typeof first === 'number') {
    const host = typeof second === 'string' ? second : 'localhost'
    return { host, target: formatTarget(host, first) }
  }
  if (typeof first === 'string') {
    // net.connect('/path') is a local IPC socket, not an IP network request.
    if (!tlsMode && first.startsWith('/')) return { ipcPath: first, target: first }
    const host = first
    const port = typeof second === 'number' ? second : undefined
    return { host, target: formatTarget(host, port) }
  }
  const options = first && typeof first === 'object' ? first : {}
  if (!tlsMode && options.path && options.host == null && options.hostname == null) {
    return { ipcPath: String(options.path), target: String(options.path) }
  }
  let host = options.hostname ?? options.host ?? options.servername
  if (host == null && tlsMode && options.socket) host = options.socket.remoteAddress
  if (host == null) host = 'localhost'
  return { host, target: formatTarget(host, options.port) }
}

function guardedSocketConnect(original, api, thisArg, args, allowIpc = false) {
  const { host, target, ipcPath } = socketTarget(args, api)
  if (ipcPath !== undefined && allowIpc) {
    record(api, target, true, 'local-ipc-socket')
    return original.apply(thisArg, args)
  }
  guardHost(api, host, target)
  return original.apply(thisArg, args)
}

net.connect = function guardedNetConnect(...args) {
  return guardedSocketConnect(originalNetConnect, 'net.connect', net, args, true)
}
net.createConnection = function guardedNetCreateConnection(...args) {
  return guardedSocketConnect(originalNetCreateConnection, 'net.createConnection', net, args, true)
}
// Covers libraries (including undici implementations) that construct Socket
// directly instead of calling the exported net.connect helper.
net.Socket.prototype.connect = function guardedSocketPrototypeConnect(...args) {
  return guardedSocketConnect(originalSocketConnect, 'net.Socket.connect', this, args, true)
}
tls.connect = function guardedTlsConnect(...args) {
  const { host, target } = socketTarget(args, 'tls.connect', true)
  guardHost('tls.connect', host, target)
  return originalTlsConnect.apply(tls, args)
}

for (const [api, module, original, defaultPort] of [
  ['http.request', http, originalHttpRequest, 80],
  ['http.get', http, originalHttpGet, 80],
  ['https.request', https, originalHttpsRequest, 443],
  ['https.get', https, originalHttpsGet, 443],
]) {
  module[api.split('.')[1]] = function guardedHttpApi(...args) {
    const { host, target } = requestTarget(args, defaultPort)
    guardHost(api, host, target)
    return original.apply(module, args)
  }
}

function callbackIndex(args) {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    if (typeof args[index] === 'function') return index
  }
  return -1
}

function guardDnsCallback(api, original, receiver) {
  return function guardedDnsCallback(host, ...args) {
    try {
      guardHost(api, host, String(host ?? '<missing-target>'))
    } catch (error) {
      const index = callbackIndex(args)
      if (index >= 0) {
        const callback = args[index]
        process.nextTick(() => callback(error))
        return undefined
      }
      throw error
    }
    return original.call(this ?? receiver, host, ...args)
  }
}

dns.lookup = guardDnsCallback('dns.lookup', originalDnsLookup, dns)
const originalDnsPromises = dns.promises
for (const api of Object.keys(originalDnsPromises).filter(name => name === 'lookup' || name === 'lookupService' || name === 'reverse' || (name !== 'Resolver' && /^resolve/i.test(name)))) {
  const original = originalDnsPromises[api]
  if (typeof original !== 'function') continue
  originalDnsPromises[api] = function guardedDnsPromise(host, ...args) {
    try {
      guardHost(`dns.promises.${api}`, host, String(host ?? '<missing-target>'))
    } catch (error) {
      return Promise.reject(error)
    }
    return original.call(originalDnsPromises, host, ...args)
  }
}
for (const api of Object.getOwnPropertyNames(dns).filter(name => name === 'lookupService' || name === 'reverse' || (name !== 'Resolver' && /^resolve/i.test(name)))) {
  const original = dns[api]
  if (typeof original !== 'function') continue
  dns[api] = guardDnsCallback(`dns.${api}`, original, dns)
}
for (const api of Object.getOwnPropertyNames(dns.Resolver.prototype).filter(name => name === 'reverse' || /^resolve/i.test(name))) {
  const original = dns.Resolver.prototype[api]
  if (typeof original !== 'function') continue
  dns.Resolver.prototype[api] = guardDnsCallback(`dns.Resolver.${api}`, original, dns.Resolver.prototype)
}
for (const api of Object.getOwnPropertyNames(dns.promises.Resolver.prototype).filter(name => name === 'reverse' || /^resolve/i.test(name))) {
  const original = dns.promises.Resolver.prototype[api]
  if (typeof original !== 'function') continue
  dns.promises.Resolver.prototype[api] = function guardedResolverPromise(host, ...args) {
    try {
      guardHost(`dns.promises.Resolver.${api}`, host, String(host ?? '<missing-target>'))
    } catch (error) {
      return Promise.reject(error)
    }
    return original.call(this, host, ...args)
  }
}

if (globalThis.fetch !== undefined) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async function guardedFetch(input, init) {
    const inputUrl = input instanceof URL ? input.href
      : typeof input === 'string' ? input
        : typeof input?.url === 'string' ? input.url : String(input)
    let url
    try { url = new URL(inputUrl) } catch {
      guardHost('fetch', null, inputUrl.slice(0, 120))
      throw new Error('unreachable')
    }
    const host = url.hostname
    const target = formatTarget(host, url.port || (url.protocol === 'https:' ? 443 : 80))
    guardHost('fetch', host, target)

    // Disable undici's automatic redirect follow so an allowed local endpoint
    // cannot redirect the request to a non-loopback network target unseen.
    const response = await originalFetch.call(globalThis, input, { ...init, redirect: 'manual' })
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      const redirected = new URL(location, response.url || url.href)
      const redirectedTarget = formatTarget(redirected.hostname, redirected.port || (redirected.protocol === 'https:' ? 443 : 80))
      if (!isAllowedHost(redirected.hostname)) {
        record('fetch.redirect', redirectedTarget, false, 'non-loopback-redirect')
        throw makeBlockedError('fetch.redirect', redirectedTarget, 'non-loopback-redirect')
      }
      record('fetch.redirect', redirectedTarget, true, 'loopback-redirect-not-followed')
    }
    return response
  }
}

export const networkGuard = {
  attempts,
  auditPath,
  isAllowedHost,
  get blocked() { return attempts.filter(entry => !entry.allowed) },
}
