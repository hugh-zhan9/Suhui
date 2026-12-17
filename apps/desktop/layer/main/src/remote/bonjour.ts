import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { isIP } from "node:net"
import { networkInterfaces } from "node:os"
import { debuglog } from "node:util"

const debug = debuglog("suhui-bonjour")

function normalizeHttpUrl(value?: string): string | null {
  if (value && URL.canParse(value)) {
    const url = new URL(value)
    if (url.protocol === "http:" || url.protocol === "https:") return url.href.replace(/\/+$/, "")
  }
  return null
}

function formatHostUrl(host: string, port: number): string {
  return `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`
}

function isLoopbackHost(host: string): boolean {
  return (
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "::ffff:127.0.0.1" ||
    host.toLowerCase() === "localhost"
  )
}

function isValidIpv4Octets(parts: string[]): boolean {
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function isCgnatIpv4(address: string): boolean {
  const parts = address.split(".")
  const second = Number(parts[1])
  return parts[0] === "100" && second >= 64 && second <= 127 && isValidIpv4Octets(parts)
}

function isPrivateLanIpv4(address: string): boolean {
  const parts = address.split(".")
  const second = Number(parts[1])
  return (
    isValidIpv4Octets(parts) &&
    (parts[0] === "10" ||
      (parts[0] === "192" && second === 168) ||
      (parts[0] === "172" && second >= 16 && second <= 31))
  )
}

function isVirtualOrTunnelInterface(name: string): boolean {
  return /^(lo|bridge|docker|veth|vmnet|br-|utun|tun|tap|awdl|llw|anpi|ap|p2p|gif|stf|tailscale|wg)/i.test(
    name,
  )
}

export function resolveLanAdvertiseUrl(host: string, port: number, publicUrl?: string): string {
  const normalized = normalizeHttpUrl(publicUrl)
  if (normalized !== null) return normalized
  if (host !== "0.0.0.0" && host !== "::") {
    return formatHostUrl(host, port)
  }

  const addresses = Object.entries(networkInterfaces()).flatMap(([name, interfaces]) =>
    (interfaces ?? [])
      .filter((entry) => !entry.internal && entry.family === "IPv4")
      .map(({ address }) => ({ name, address })),
  )
  const preferred =
    addresses.find(({ name }) => name === "en0" || name === "eth0") ??
    addresses.find(({ address }) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) ??
    addresses[0]
  return `http://${preferred?.address ?? "127.0.0.1"}:${port}`
}

export function resolveAdvertisedEndpoints(
  host: string,
  port: number,
  publicUrl?: string,
): string[] {
  const endpoints = new Set<string>()
  const normalized = normalizeHttpUrl(publicUrl)
  if (normalized !== null) endpoints.add(normalized)
  if (port <= 0) return [...endpoints]

  if (host !== "0.0.0.0" && host !== "::") {
    if (!isLoopbackHost(host)) endpoints.add(formatHostUrl(host, port))
    return [...endpoints]
  }

  const addresses = Object.entries(networkInterfaces()).flatMap(([name, interfaces]) =>
    (interfaces ?? [])
      .filter((entry) => !entry.internal && entry.family === "IPv4")
      .map(({ address }) => ({ name, address })),
  )
  const primaryInterface = /^(en0|en1|eth0|eth1|wlan0)$/
  const lanAddresses = addresses
    .filter(({ name, address }) => !isVirtualOrTunnelInterface(name) && isPrivateLanIpv4(address))
    .sort((a, b) => Number(primaryInterface.test(b.name)) - Number(primaryInterface.test(a.name)))

  for (const { address } of lanAddresses) {
    endpoints.add(formatHostUrl(address, port))
  }
  for (const { address } of addresses) {
    if (isCgnatIpv4(address)) endpoints.add(formatHostUrl(address, port))
  }
  return [...endpoints]
}

export function startBonjourAdvertiser({
  serviceName,
  port,
  authRequired,
}: {
  serviceName: string
  port: number
  authRequired: boolean
}): { stop: () => void } {
  if (process.env.VITEST !== undefined || process.env.SUHUI_BONJOUR === "0" || port <= 0) {
    return { stop() {} }
  }

  const txt = ["path=/", `auth=${authRequired ? "1" : "0"}`]
  let child
  if (process.platform === "darwin" && existsSync("/usr/bin/dns-sd")) {
    child = spawn(
      "/usr/bin/dns-sd",
      ["-R", serviceName, "_suhui._tcp", "local", String(port), ...txt],
      { stdio: "ignore" },
    )
  } else if (process.platform === "linux") {
    child = spawn("avahi-publish-service", [serviceName, "_suhui._tcp", String(port), ...txt], {
      stdio: "ignore",
    })
  } else {
    return { stop() {} }
  }

  child.on("error", (error) => debug("Discovery publisher failed: %s", error.message))
  return {
    stop: () => {
      child.kill("SIGTERM")
    },
  }
}
