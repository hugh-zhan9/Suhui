import { APP_PROTOCOL, LEGACY_APP_PROTOCOL } from "@suhui/shared/constants"
import { dialog, shell } from "electron"
import type { IpcContext } from "electron-ipc-decorator"
import { IpcMethod, IpcService } from "electron-ipc-decorator"

import { t } from "~/lib/i18n"
import { logger } from "~/logger"

interface CustomFetchInput {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  timeout?: number
}

// Protocols shipped as custom URL scheme examples. These open without an
// extra prompt because the user picked a well-known note/app protocol.
const BUILT_IN_URL_SCHEME_PROTOCOLS = new Set<string>([
  "http",
  "https",
  "mailto",
  "obsidian",
  "bear",
  "drafts",
  "things",
  "notion",
  "x-devonthink",
])

// Protocols that must never reach `shell.openExternal`, even after user
// confirmation: each has a documented abuse chain (local file disclosure,
// NTLM credential theft over SMB, MSDT/Follina-style RCE, script execution).
// Matches are exact, so a custom protocol such as `file-helper` stays usable.
const DISALLOWED_URL_SCHEME_PROTOCOLS = new Set<string>([
  "data",
  "file",
  "jar",
  "javascript",
  "ms-msdt",
  "res",
  "search-ms",
  "smb",
  "vbscript",
  // Our own protocols. `app://` is the privileged scheme that serves local
  // files into the renderer, and APP_PROTOCOL is registered with the OS via
  // `setAsDefaultProtocolClient`. Neither is ever a third-party integration
  // target, so untrusted content must not be able to re-enter the app.
  "app",
  APP_PROTOCOL.toLowerCase(),
  LEGACY_APP_PROTOCOL.toLowerCase(),
])

function parseURLSchemeProtocol(scheme: string): string | null {
  try {
    return new URL(scheme).protocol.replace(/:$/, "").toLowerCase() || null
  } catch {
    return null
  }
}

async function confirmUserDefinedURLScheme(protocol: string): Promise<boolean> {
  const result = await dialog.showMessageBox({
    type: "warning",
    title: t("dialog.openExternalApp.title"),
    message: t("dialog.openExternalApp.message", {
      url: `${protocol}://`,
      interpolation: { escapeValue: false },
    }),
    buttons: [t("dialog.open"), t("dialog.cancel")],
    defaultId: 1,
    cancelId: 1,
  })

  return result.response === 0
}

export class IntegrationService extends IpcService {
  static override readonly groupName = "integration"

  @IpcMethod()
  async customFetch(context: IpcContext, input: CustomFetchInput) {
    const requestId = Math.random().toString(36).slice(2, 8)
    const { url, method, headers, body, timeout = 10_000 } = input

    // Log request start
    logger.info(`[CustomFetch:${requestId}] Starting request`, {
      url: url.replaceAll(/(\?|&)([^=]+)=([^&]+)/g, (_, prefix, key, value) =>
        // Mask potential sensitive query parameters
        key.toLowerCase().includes("token") ||
        key.toLowerCase().includes("key") ||
        key.toLowerCase().includes("password")
          ? `${prefix}${key}=***`
          : `${prefix}${key}=${value}`,
      ),
      method,
      timeout,
      hasBody: !!body,
      bodyLength: body?.length || 0,
      headerCount: Object.keys(headers || {}).length,
    })

    // Log request headers (mask sensitive headers)
    const safeHeaders = { ...headers }
    Object.keys(safeHeaders).forEach((key) => {
      if (
        key.toLowerCase().includes("authorization") ||
        key.toLowerCase().includes("token") ||
        key.toLowerCase().includes("key")
      ) {
        safeHeaders[key] = "***"
      }
    })
    logger.debug(`[CustomFetch:${requestId}] Request headers`, { headers: safeHeaders })

    // Log request body (truncated for large bodies)
    if (body) {
      const truncatedBody =
        body.length > 500
          ? `${body.slice(0, 500)}... [truncated, total: ${body.length} chars]`
          : body
      logger.debug(`[CustomFetch:${requestId}] Request body`, { body: truncatedBody })
    }

    const startTime = Date.now()

    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => {
        logger.warn(`[CustomFetch:${requestId}] Request timeout triggered after ${timeout}ms`)
        controller.abort()
      }, timeout)

      logger.debug(`[CustomFetch:${requestId}] Sending request...`)

      const response = await fetch(url, {
        method,
        headers,
        body: body && ["POST", "PUT", "PATCH"].includes(method.toUpperCase()) ? body : undefined,
        signal: controller.signal,
      })

      clearTimeout(timeoutId)
      const duration = Date.now() - startTime

      // Log response info
      logger.info(`[CustomFetch:${requestId}] Request completed`, {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        duration: `${duration}ms`,
      })

      // Convert response headers to plain object
      const responseHeaders: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value
      })

      logger.debug(`[CustomFetch:${requestId}] Response headers`, {
        headers: responseHeaders,
        contentType: responseHeaders["content-type"],
        contentLength: responseHeaders["content-length"],
      })

      // Get response text
      const text = await response.text()
      const responseSize = text.length

      logger.debug(`[CustomFetch:${requestId}] Response body received`, {
        size: `${responseSize} chars`,
        preview: text.length > 200 ? `${text.slice(0, 200)}...` : text,
      })

      // Try to parse as JSON, fallback to text
      let data: any
      try {
        data = JSON.parse(text)
        logger.debug(`[CustomFetch:${requestId}] Response successfully parsed as JSON`)
      } catch {
        data = text
        logger.debug(`[CustomFetch:${requestId}] Response kept as text (not valid JSON)`)
      }

      const result = {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        data,
        text,
      }

      logger.info(`[CustomFetch:${requestId}] Request successful`, {
        finalStatus: result.ok ? "success" : "http_error",
        responseSize: `${responseSize} chars`,
        totalDuration: `${Date.now() - startTime}ms`,
      })

      return result
    } catch (error) {
      const duration = Date.now() - startTime

      if (error instanceof Error && error.name === "AbortError") {
        logger.error(`[CustomFetch:${requestId}] Request timeout`, {
          duration: `${duration}ms`,
          timeout: `${timeout}ms`,
          url: url.split("?")[0], // Remove query params for privacy
        })
        throw new Error(`Request timeout after ${timeout}ms`)
      }

      logger.error(`[CustomFetch:${requestId}] Request failed`, {
        error: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : "Unknown",
        duration: `${duration}ms`,
        url: url.split("?")[0], // Remove query params for privacy
      })

      throw error
    }
  }

  @IpcMethod()
  async openURLScheme(context: IpcContext, scheme: string) {
    const requestId = Math.random().toString(36).slice(2, 8)

    try {
      // `shell.openExternal` dispatches any scheme the OS has a handler for, and
      // this IPC is reachable from renderer code that renders untrusted feed
      // content. Parse the protocol first, block the known-dangerous ones, and
      // confirm anything outside our own built-in integration list.
      const protocol = parseURLSchemeProtocol(scheme)
      if (!protocol) {
        throw new Error("Invalid URL scheme format. Must include protocol (e.g., 'obsidian://')")
      }

      if (DISALLOWED_URL_SCHEME_PROTOCOLS.has(protocol)) {
        throw new Error(`URL scheme "${protocol}://" is not allowed.`)
      }

      if (
        !BUILT_IN_URL_SCHEME_PROTOCOLS.has(protocol) &&
        !(await confirmUserDefinedURLScheme(protocol))
      ) {
        throw new Error(`URL scheme "${protocol}://" was not opened.`)
      }

      // Log URL scheme execution (mask sensitive data)
      const safeScheme = scheme.replaceAll(/(\?|&)([^=]+)=([^&]+)/g, (_, prefix, key, value) =>
        // Mask potential sensitive query parameters
        key.toLowerCase().includes("token") ||
        key.toLowerCase().includes("key") ||
        key.toLowerCase().includes("password")
          ? `${prefix}${key}=***`
          : `${prefix}${key}=${value}`,
      )

      logger.info(`[URLScheme:${requestId}] Opening URL scheme`, {
        scheme: safeScheme,
        protocol,
      })

      // Use Electron's shell.openExternal to open URL scheme
      // This will trigger the system's default handler for the scheme
      await shell.openExternal(scheme)

      logger.info(`[URLScheme:${requestId}] URL scheme opened successfully`)

      return { success: true }
    } catch (error) {
      logger.error(`[URLScheme:${requestId}] Failed to open URL scheme`, {
        error: error instanceof Error ? error.message : String(error),
        scheme: parseURLSchemeProtocol(scheme) ?? "unknown", // Only log protocol for privacy
      })

      throw error
    }
  }
}
