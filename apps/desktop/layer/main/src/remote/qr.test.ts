import { expect, it } from "vitest"

import { encodeQrMatrix, renderQrSvg, renderQrTerminal } from "./qr"

const url = "https://suhui.example.test/reader/remote/device-pairs"
const pairUri = `suhui://pair?url=${encodeURIComponent(url)}&code=shp_${"a".repeat(48)}`

it.each([
  [1, "short text"],
  [7, pairUri],
  [10, "a".repeat(271)],
] as const)("encodes a version %i sized matrix for its input", (version, input) => {
  const size = 21 + 4 * (version - 1)
  const matrix = encodeQrMatrix(input)
  expect(matrix).toHaveLength(size)
  expect(matrix.every((row) => row.length === size)).toBe(true)

  const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"]
  for (const [x, y] of [
    [0, 0],
    [size - 7, 0],
    [0, size - 7],
  ] as const) {
    const rows = matrix.slice(y, y + 7).map((row) =>
      row
        .slice(x, x + 7)
        .map(Number)
        .join(""),
    )
    expect(rows).toEqual(finder)
  }
  for (let i = 8; i < 13; i++) {
    expect(matrix[6]![i]).toBe(i % 2 === 0)
    expect(matrix[i]![6]).toBe(i % 2 === 0)
  }
  expect(matrix[size - 8]![8]).toBe(true)
})

it("writes the version 7 BCH information in both locations", () => {
  const matrix = encodeQrMatrix(pairUri)
  const size = matrix.length
  for (let i = 0; i < 18; i++) {
    const x = size - 11 + (i % 3)
    const y = Math.floor(i / 3)
    const expected = ((0x07c94 >>> i) & 1) === 1
    expect(matrix[y]![x]).toBe(expected)
    expect(matrix[x]![y]).toBe(expected)
  }
})

it("renders terminal half blocks and a crisp SVG with four light modules on each side", () => {
  const terminal = renderQrTerminal("hello")
  const rows = terminal.split("\n")
  expect(rows).toHaveLength(15)
  expect(rows[0]).toBe(" ".repeat(29))
  expect(rows[1]).toBe(" ".repeat(29))
  expect(rows[2]).toMatch(/^ {4}█▀{5}█/)
  expect(rows.every((row) => /^ {4}[▀▄█ ]{21} {4}$/.test(row))).toBe(true)

  const svg = renderQrSvg("hello", 3)
  expect(svg).toMatch(/^<svg .*width="87" height="87" viewBox="0 0 29 29".*<\/svg>$/)
  expect(svg).toContain('<rect width="29" height="29" fill="white"/>')
  expect(svg).toContain('d="M4 4h1v1h-1z')
})

it("rejects input longer than a version 10-L symbol can hold", () => {
  expect(() => encodeQrMatrix("a".repeat(272))).toThrow("QR input is too long for version 10-L")
})
