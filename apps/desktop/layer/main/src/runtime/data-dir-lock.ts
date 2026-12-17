import { randomUUID } from "node:crypto"
import { linkSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { join, resolve } from "node:path"

type LockInfo = {
  mode: "server" | "desktop"
  host?: string | null
  port?: number | null
}

type LockOwner = LockInfo & {
  pid: number
  hostname?: string
  startedAt: string
}

type DataDirLock =
  | { acquired: true; lockPath: string; release: () => void }
  | { acquired: false; owner: LockOwner | null }

const heldLocks = new Set<string>()

export function acquireDataDirLock(dataDir: string, info: LockInfo): DataDirLock {
  const lockPath = join(dataDir, ".suhui-server.lock")
  const resolvedLockPath = resolve(lockPath)
  const localHostname = hostname()
  const readOwner = (): LockOwner | null => {
    try {
      const owner = JSON.parse(readFileSync(lockPath, "utf8")) as LockOwner | null
      return owner && Number.isInteger(owner.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff
        ? owner
        : null
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") {
        return null
      }
      throw error
    }
  }

  let retried = false
  while (true) {
    const tmpPath = join(dataDir, `.suhui-server.lock.${process.pid}.${randomUUID()}.tmp`)
    try {
      writeFileSync(
        tmpPath,
        JSON.stringify({
          pid: process.pid,
          hostname: localHostname,
          mode: info.mode,
          host: info.host ?? null,
          port: info.port ?? null,
          startedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )
      linkSync(tmpPath, lockPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const owner = readOwner()
      if (heldLocks.has(resolvedLockPath) || retried) return { acquired: false, owner }
      if (owner) {
        if (owner.pid !== process.pid || owner.hostname !== localHostname) {
          try {
            process.kill(owner.pid, 0)
            return { acquired: false, owner }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") return { acquired: false, owner }
          }
        }
      } else {
        const stat = statSync(lockPath, { throwIfNoEntry: false })
        if (stat && Date.now() - stat.mtimeMs <= 1000) return { acquired: false, owner }
      }
      rmSync(lockPath, { force: true })
      retried = true
      continue
    } finally {
      rmSync(tmpPath, { force: true })
    }

    heldLocks.add(resolvedLockPath)
    let released = false
    return {
      acquired: true,
      lockPath,
      release() {
        if (released) return
        if (readOwner()?.pid === process.pid) rmSync(lockPath, { force: true })
        heldLocks.delete(resolvedLockPath)
        released = true
      },
    }
  }
}
