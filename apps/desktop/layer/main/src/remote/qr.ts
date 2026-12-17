// Version 1–10, level L: data codewords, ECC codewords per block, block count.
const versions = [
  [19, 7, 1],
  [34, 10, 1],
  [55, 15, 1],
  [80, 20, 1],
  [108, 26, 1],
  [136, 18, 2],
  [156, 20, 2],
  [194, 24, 2],
  [232, 30, 2],
  [274, 18, 4],
] as const

const quietZone = 4
const bit = (value: number, index: number) => (value >>> index) & 1

function multiply(a: number, b: number): number {
  let product = 0
  while (b > 0) {
    if (b & 1) product ^= a
    b >>>= 1
    a = (a << 1) ^ (a & 0x80 ? 0x11d : 0)
  }
  return product
}

function interleave(data: number[], eccSize: number, blockCount: number): number[] {
  // Coefficients of the Reed–Solomon generator, omitting the leading 1.
  const generator = new Uint8Array(eccSize)
  generator[eccSize - 1] = 1
  for (let root = 1, i = 0; i < eccSize; i++, root = multiply(root, 2)) {
    for (let j = 0; j < eccSize; j++) {
      generator[j] = multiply(generator[j]!, root) ^ (generator[j + 1] ?? 0)
    }
  }

  const blocks: number[][] = []
  const ecc: Uint8Array[] = []
  const shortSize = Math.floor(data.length / blockCount)
  const shortCount = blockCount - (data.length % blockCount)
  for (let i = 0, offset = 0; i < blockCount; i++) {
    const size = shortSize + Number(i >= shortCount)
    const block = data.slice(offset, offset + size)
    blocks.push(block)
    offset += size
    const remainder = new Uint8Array(eccSize)
    for (const value of block) {
      const factor = value ^ remainder[0]!
      remainder.copyWithin(0, 1)
      remainder[eccSize - 1] = 0
      for (let j = 0; j < eccSize; j++)
        remainder[j] = remainder[j]! ^ multiply(generator[j]!, factor)
    }
    ecc.push(remainder)
  }

  const codewords: number[] = []
  for (const group of [blocks, ecc]) {
    for (let i = 0; i < group.at(-1)!.length; i++) {
      for (const block of group) {
        if (i < block.length) codewords.push(block[i]!)
      }
    }
  }
  return codewords
}

function bch(value: number, polynomial: number, degree: number): number {
  const shifted = value << degree
  let remainder = shifted
  for (let i = 31 - Math.clz32(shifted); i >= degree; i--) {
    if (bit(remainder, i)) remainder ^= polynomial << (i - degree)
  }
  return shifted | remainder
}

function drawFormat(
  size: number,
  mask: number,
  set: (x: number, y: number, dark: boolean) => void,
) {
  const format = bch(0b01000 | mask, 0x537, 10) ^ 0x5412 // Level L is 01.
  for (let i = 0; i < 15; i++) {
    const dark = bit(format, i) === 1
    if (i <= 7) set(8, i < 6 ? i : i + 1, dark)
    else set(i === 8 ? 7 : 14 - i, 8, dark)
    if (i < 8) set(size - 1 - i, 8, dark)
    else set(8, size - 15 + i, dark)
  }
  set(8, size - 8, true)
}

const masks = [
  (x: number, y: number) => (x + y) % 2 === 0,
  (_x: number, y: number) => y % 2 === 0,
  (x: number) => x % 3 === 0,
  (x: number, y: number) => (x + y) % 3 === 0,
  (x: number, y: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

function linePenalty(line: boolean[]): number {
  let score = 0
  const runs = [0] // Runs alternate light and dark, starting with light.
  let dark = false
  for (const module of line) {
    if (module !== dark) {
      runs.push(0)
      dark = module
    }
    runs[runs.length - 1]!++
  }
  for (const length of runs) {
    if (length >= 5) score += length - 2
  }

  // Count finder-like runs and treat the area outside the symbol as light.
  runs[0]! += line.length
  if (dark) runs.push(0)
  runs[runs.length - 1]! += line.length
  for (let i = 0; i + 6 < runs.length; i += 2) {
    const [before, unit, light, center, gap, end, after] = runs.slice(i, i + 7) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    if (light === unit && center === 3 * unit && gap === unit && end === unit) {
      if (before >= 4 * unit && after >= unit) score += 40
      if (after >= 4 * unit && before >= unit) score += 40
    }
  }
  return score
}

function penalty(matrix: boolean[][]): number {
  const size = matrix.length
  let score = 0
  let dark = 0
  for (let y = 0; y < size; y++) {
    const row = matrix[y]!
    score += linePenalty(row) + linePenalty(matrix.map((other) => other[y]!))
    for (let x = 0; x < size; x++) {
      const value = row[x]!
      dark += Number(value)
      if (
        x > 0 &&
        y > 0 &&
        value === row[x - 1] &&
        value === matrix[y - 1]![x] &&
        value === matrix[y - 1]![x - 1]
      ) {
        score += 3
      }
    }
  }
  const total = size * size
  return score + 10 * Math.floor(Math.abs(dark * 20 - total * 10) / total)
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const utf8 = bytes.some((byte) => byte >= 0x80)
  const index = versions.findIndex(
    ([capacity], i) => 4 + (i < 9 ? 8 : 16) + bytes.length * 8 + (utf8 ? 12 : 0) <= capacity * 8,
  )
  if (index === -1) throw new Error("QR input is too long for version 10-L")

  const [capacity, eccSize, blockCount] = versions[index]!
  const bits: number[] = []
  const append = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push(bit(value, i))
  }
  if (utf8) {
    append(0b0111, 4) // ECI designator for UTF-8.
    append(26, 8)
  }
  append(0b0100, 4) // Byte mode.
  append(bytes.length, index < 9 ? 8 : 16)
  for (const byte of bytes) append(byte, 8)
  append(0, Math.min(4, capacity * 8 - bits.length))
  append(0, (8 - (bits.length % 8)) % 8)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((value, next) => (value << 1) | next, 0))
  }
  for (let pad = 0; data.length < capacity; pad++) data.push(pad % 2 === 0 ? 0xec : 0x11)
  const codewords = interleave(data, eccSize, blockCount)

  const version = index + 1
  const size = 17 + 4 * version
  const matrix = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const reserved = matrix.map((row) => row.slice())
  const set = (x: number, y: number, dark: boolean) => {
    matrix[y]![x] = dark
    reserved[y]![x] = true
  }

  for (let i = 0; i < size; i++) {
    set(i, 6, i % 2 === 0)
    set(6, i, i % 2 === 0)
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let y = Math.max(0, cy - 4); y <= Math.min(size - 1, cy + 4); y++) {
      for (let x = Math.max(0, cx - 4); x <= Math.min(size - 1, cx + 4); x++) {
        const distance = Math.max(Math.abs(x - cx), Math.abs(y - cy))
        set(x, y, distance !== 2 && distance !== 4)
      }
    }
  }
  if (version >= 2) {
    const last = size - 7
    const centers = version < 7 ? [6, last] : [6, size >>> 1, last]
    for (const y of centers) {
      for (const x of centers) {
        if ((x === 6 && (y === 6 || y === last)) || (x === last && y === 6)) continue
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
          }
        }
      }
    }
  }
  drawFormat(size, 0, set)
  if (version >= 7) {
    const info = bch(version, 0x1f25, 12)
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + (i % 3)
      const y = Math.floor(i / 3)
      set(x, y, bit(info, i) === 1)
      set(y, x, bit(info, i) === 1)
    }
  }

  // Fill pairs of columns from the bottom right, skipping the timing column.
  let offset = 0
  let upwards = true
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--
    for (let i = 0; i < size; i++) {
      const y = upwards ? size - 1 - i : i
      for (let x = right; x >= right - 1; x--) {
        if (!reserved[y]![x] && offset < codewords.length * 8) {
          matrix[y]![x] = bit(codewords[offset >>> 3]!, 7 - (offset % 8)) === 1
          offset++
        }
      }
    }
    upwards = !upwards
  }

  let best = matrix
  let bestScore = Infinity
  for (const [mask, invert] of masks.entries()) {
    const candidate = matrix.map((row, y) =>
      row.map((dark, x) => dark !== (!reserved[y]![x] && invert(x, y))),
    )
    drawFormat(size, mask, (x, y, dark) => {
      candidate[y]![x] = dark
    })
    const score = penalty(candidate)
    if (score < bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return best
}

export function renderQrTerminal(text: string): string {
  const matrix = encodeQrMatrix(text)
  const rows: string[] = []
  const limit = matrix.length + quietZone
  for (let y = -quietZone; y < limit; y += 2) {
    let row = ""
    for (let x = -quietZone; x < limit; x++) {
      const top = matrix[y]?.[x]
      const bottom = matrix[y + 1]?.[x]
      row += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " "
    }
    rows.push(row)
  }
  return rows.join("\n")
}

export function renderQrSvg(text: string, moduleSize = 5): string {
  const matrix = encodeQrMatrix(text)
  const size = matrix.length + 2 * quietZone
  const path = matrix
    .map((row, y) =>
      row.map((dark, x) => (dark ? `M${x + quietZone} ${y + quietZone}h1v1h-1z` : "")).join(""),
    )
    .join("")
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size * moduleSize}" height="${size * moduleSize}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="Pairing QR code"><rect width="${size}" height="${size}" fill="white"/><path fill="black" d="${path}"/></svg>`
}
