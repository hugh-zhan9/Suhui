export type LocalWriteIpcLike = {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
}

// Keep this in a zero-dependency leaf module so store modules never form a
// circular import with `runtime/client.ts` (which causes Vite/Rollup TDZ crashes).
export const getLocalWriteIpc = (): LocalWriteIpcLike | null => {
  if (typeof window === "undefined") return null
  const ipc = (window as { electron?: { ipcRenderer?: LocalWriteIpcLike } }).electron?.ipcRenderer
  if (!ipc) {
    throw new Error("Electron IPC is not available in this runtime")
  }
  return ipc
}
