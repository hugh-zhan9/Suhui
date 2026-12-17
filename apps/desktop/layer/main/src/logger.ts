import { getMainRuntime } from "./runtime/registry"

export const logger = {
  info: (...args: unknown[]) => getMainRuntime().logger.info(...args),
  warn: (...args: unknown[]) => getMainRuntime().logger.warn(...args),
  error: (...args: unknown[]) => getMainRuntime().logger.error(...args),
  debug: (...args: unknown[]) => getMainRuntime().logger.debug(...args),
  log: (...args: unknown[]) => getMainRuntime().logger.log(...args),
  verbose(...args: unknown[]) {
    const runtimeLogger = getMainRuntime().logger
    if (runtimeLogger.verbose) runtimeLogger.verbose(...args)
    else runtimeLogger.debug(...args)
  },
}

export function getLogFilePath() {
  return getMainRuntime().logger.getLogFilePath()
}

export async function revealLogFile() {
  return getMainRuntime().logger.revealLogFile?.() ?? "This runtime cannot reveal log files"
}
