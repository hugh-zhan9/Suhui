import { remoteAuthService } from "~/remote/auth"
import { resolveLanAdvertiseUrl } from "~/remote/bonjour"
import { renderQrTerminal } from "~/remote/qr"

import type { SuhuiServerOptions } from "./server"

const help = `Usage: suhui-server [options]

  --host <host>                 Listen host (default 0.0.0.0)
  --port <port>                 Listen port (default 41595, 0 picks a free port)
  --data-dir <path>             Data directory (default ./data)
  --log-dir <path>              Log directory (default <data-dir>/logs)
  --refresh-interval-ms <ms>    Refresh interval (default 1800000, 0 disables it)
  --no-qr                       Disable the startup pairing QR code
  --help                        Show this help

  SUHUI_PUBLIC_URL              Override the server URL encoded in the pairing QR code
`

async function main(args: string[]) {
  const options: SuhuiServerOptions = {}
  let showQr = true
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === "--help") {
      console.log(help)
      return
    }
    if (flag === "--no-qr") {
      showQr = false
      continue
    }
    const value = args[++index]
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`)
    switch (flag) {
      case "--host":
        options.host = value
        break
      case "--port":
        options.port = Number(value)
        break
      case "--data-dir":
        options.dataDir = value
        break
      case "--log-dir":
        options.logsDir = value
        break
      case "--refresh-interval-ms":
        options.refreshIntervalMs = Number(value)
        break
      default:
        throw new Error(`Unknown option: ${flag}`)
    }
  }

  if (import.meta.url.endsWith(".ts")) {
    // Match the main-process database import during tsx development.
    const { registerHooks } = await import("node:module")
    const dbServices = new URL("../../../packages/internal/database/src/services/", import.meta.url)
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier === "../db" || specifier === "../../db") &&
          context.parentURL?.startsWith(dbServices.href)
        ) {
          return nextResolve(`${specifier}.main.ts`, context)
        }
        return nextResolve(specifier, context)
      },
    })
  }

  const { DEFAULT_REFRESH_INTERVAL_MS, startSuhuiServer } = await import("./server")
  const startup = startSuhuiServer(options)
  const shutdown = () => {
    void startup
      .then((server) => server.stop())
      .catch((error) => {
        console.error(error)
        process.exitCode = 1
      })
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)

  const { status, dataDir, dialect } = await startup
  const interval =
    options.refreshIntervalMs ??
    Number(process.env.SUHUI_REFRESH_INTERVAL_MS || DEFAULT_REFRESH_INTERVAL_MS)
  console.log(`Suhui server listening on ${status.baseUrl}`)
  console.log(
    `Database: ${dialect} | Data directory: ${dataDir} | Auto-refresh: ${interval ? `${interval} ms` : "disabled"}`,
  )
  if (showQr) {
    const { code } = remoteAuthService.issuePairingCode()
    const baseUrl = resolveLanAdvertiseUrl(status.host, status.port, process.env.SUHUI_PUBLIC_URL)
    const pairUri = `suhui://pair?url=${encodeURIComponent(baseUrl)}&code=${encodeURIComponent(code)}`
    console.log(`Pairing target: ${baseUrl}`)
    try {
      const qr = renderQrTerminal(pairUri)
      console.log("Pair with Suhui iOS (valid for 120s):")
      console.log(process.stdout.isTTY ? `\x1b[30;47m${qr}\x1b[0m` : qr)
      console.log(`Local QR page: http://127.0.0.1:${status.port}/pair`)
    } catch (error) {
      console.error(`Cannot render the pairing QR code: ${(error as Error).message}`)
    }
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
