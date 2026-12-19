import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const LOCAL_SECRET_PREFIX = "v1:"

export function isLocalSecretCipher(cipher: string): boolean {
  return cipher.startsWith(LOCAL_SECRET_PREFIX)
}

/**
 * Encrypts secrets using a per-app-data-directory 256-bit key stored in
 * `<dataDir>/.secret-key` (mode 0600). Shared by both Electron desktop and
 * standalone Node server so translation API keys live inside app data without
 * invoking OS Keychain prompts (which otherwise re-trigger on every ad-hoc
 * macOS rebuild) and remain portable across desktop and server runs.
 */
export function createLocalSecretCipher(options: {
  getDataDir?: () => string | undefined
  secretKey?: string
}) {
  let cachedKey: Buffer | undefined

  const readOrCreateKeyMaterial = () => {
    if (options.secretKey) return options.secretKey
    const dataDir = options.getDataDir?.()
    if (!dataDir) {
      // Partial test mocks without `app.getPath` get an isolated in-memory key.
      return randomBytes(32).toString("hex")
    }
    mkdirSync(dataDir, { recursive: true })
    const secretKeyPath = join(dataDir, ".secret-key")
    try {
      return readFileSync(secretKeyPath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const secret = randomBytes(32).toString("hex")
    try {
      writeFileSync(secretKeyPath, secret, { mode: 0o600, flag: "wx" })
      return secret
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      return readFileSync(secretKeyPath, "utf8")
    }
  }

  const getKey = () =>
    (cachedKey ??= createHash("sha256").update(readOrCreateKeyMaterial()).digest())

  return {
    encryptSecret(plain: string): string {
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", getKey(), iv)
      const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
      return `${LOCAL_SECRET_PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")}`
    },

    decryptSecret(cipher: string): string {
      const encoded = cipher.slice(LOCAL_SECRET_PREFIX.length)
      const data = Buffer.from(encoded, "base64")
      if (!isLocalSecretCipher(cipher) || data.length < 28 || data.toString("base64") !== encoded) {
        throw new Error("Invalid encrypted secret")
      }

      const decipher = createDecipheriv("aes-256-gcm", getKey(), data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")
    },
  }
}
