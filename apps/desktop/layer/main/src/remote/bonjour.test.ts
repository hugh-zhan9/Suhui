import { spawn } from "node:child_process"
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os"

import { afterEach, expect, it, vi } from "vitest"

import {
  resolveAdvertisedEndpoints,
  resolveLanAdvertiseUrl,
  startBonjourAdvertiser,
} from "./bonjour"

vi.mock("node:child_process", () => ({ spawn: vi.fn() }))
vi.mock("node:os", () => ({ networkInterfaces: vi.fn() }))

const ipv4 = (address: string, internal = false): NetworkInterfaceInfo => ({
  address,
  internal,
  family: "IPv4",
  netmask: "255.255.255.0",
  mac: "00:00:00:00:00:00",
  cidr: `${address}/24`,
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

it("prefers a valid SUHUI_PUBLIC_URL override and removes trailing slashes", () => {
  vi.stubEnv("SUHUI_PUBLIC_URL", "https://example.test/reader///")
  expect(resolveLanAdvertiseUrl("server.local", 41595, process.env.SUHUI_PUBLIC_URL)).toBe(
    "https://example.test/reader",
  )
  expect(networkInterfaces).not.toHaveBeenCalled()
})

it("uses the specified host when no valid public URL is supplied", () => {
  expect(resolveLanAdvertiseUrl("server.local", 41595, "file:///tmp")).toBe(
    "http://server.local:41595",
  )
  expect(resolveLanAdvertiseUrl("fd00::8", 41595)).toBe("http://[fd00::8]:41595")
  expect(resolveLanAdvertiseUrl("127.0.0.1", 41595)).toBe("http://127.0.0.1:41595")
  expect(resolveLanAdvertiseUrl("localhost", 41595)).toBe("http://localhost:41595")
  expect(resolveLanAdvertiseUrl("::1", 41595)).toBe("http://[::1]:41595")
  expect(networkInterfaces).not.toHaveBeenCalled()
})

it("prefers a primary interface, then a private LAN IPv4 address", () => {
  const interfaces = {
    lo0: [ipv4("127.0.0.1", true)],
    utun0: [ipv4("100.64.0.2")],
    wlan0: [ipv4("192.168.0.5")],
  }
  vi.mocked(networkInterfaces).mockReturnValue({ ...interfaces, en0: [ipv4("10.0.0.2")] })
  expect(resolveLanAdvertiseUrl("0.0.0.0", 41595)).toBe("http://10.0.0.2:41595")
  vi.mocked(networkInterfaces).mockReturnValue(interfaces)
  expect(resolveLanAdvertiseUrl("::", 41595)).toBe("http://192.168.0.5:41595")
})

it("falls back to loopback without an external IPv4 interface", () => {
  vi.mocked(networkInterfaces).mockReturnValue({ lo0: [ipv4("127.0.0.1", true)] })
  expect(resolveLanAdvertiseUrl("0.0.0.0", 41595)).toBe("http://127.0.0.1:41595")
})

it("advertises physical LAN and macOS Tailscale IPv4 addresses", () => {
  vi.mocked(networkInterfaces).mockReturnValue({
    en0: [ipv4("192.168.1.22")],
    utun20: [ipv4("100.64.10.20")],
    bridge100: [ipv4("192.168.64.1")],
    utun9: [ipv4("10.100.253.127")],
    utun32: [ipv4("172.31.240.1")],
    lo0: [ipv4("127.0.0.1", true)],
  })

  expect(resolveAdvertisedEndpoints("0.0.0.0", 41595)).toEqual([
    "http://192.168.1.22:41595",
    "http://100.64.10.20:41595",
  ])
})

it("prioritizes the public URL and primary LAN interfaces, and deduplicates endpoints", () => {
  vi.stubEnv("SUHUI_PUBLIC_URL", "http://100.127.0.2:41595///")
  vi.mocked(networkInterfaces).mockReturnValue({
    enp3s0: [ipv4("10.0.0.2")],
    tailscale0: [ipv4("100.127.0.2"), ipv4("100.64.0.2"), ipv4("100.128.0.2")],
    eth1: [ipv4("172.16.0.2")],
    eth0: [ipv4("192.168.0.2")],
    wlp1s0: [ipv4("192.168.1.2"), ipv4("192.168.0.2")],
  })

  expect(resolveAdvertisedEndpoints("::", 41595, process.env.SUHUI_PUBLIC_URL)).toEqual([
    "http://100.127.0.2:41595",
    "http://172.16.0.2:41595",
    "http://192.168.0.2:41595",
    "http://10.0.0.2:41595",
    "http://192.168.1.2:41595",
    "http://100.64.0.2:41595",
  ])
})

it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost", "LOCALHOST"])(
  "advertises only a valid public URL when bound to %s",
  (host) => {
    expect(resolveAdvertisedEndpoints(host, 41595)).toEqual([])
    expect(resolveAdvertisedEndpoints(host, 41595, "https://example.test/")).toEqual([
      "https://example.test",
    ])
    expect(networkInterfaces).not.toHaveBeenCalled()
  },
)

it.each([
  ["192.168.1.10", "http://192.168.1.10:41595"],
  ["fd00::8", "http://[fd00::8]:41595"],
])("advertises the specified non-loopback host %s", (host, endpoint) => {
  expect(resolveAdvertisedEndpoints(host, 41595, "file:///tmp")).toEqual([endpoint])
  expect(networkInterfaces).not.toHaveBeenCalled()
})

it("advertises only a valid public URL when the port is not assigned", () => {
  expect(resolveAdvertisedEndpoints("0.0.0.0", 0)).toEqual([])
  expect(resolveAdvertisedEndpoints("0.0.0.0", 0, "https://example.test/")).toEqual([
    "https://example.test",
  ])
  expect(networkInterfaces).not.toHaveBeenCalled()
})

it("skips publishing when SUHUI_BONJOUR is disabled", () => {
  vi.stubEnv("VITEST", undefined)
  vi.stubEnv("SUHUI_BONJOUR", "0")
  startBonjourAdvertiser({ serviceName: "Suhui", port: 41595, authRequired: true }).stop()
  expect(spawn).not.toHaveBeenCalled()
})
