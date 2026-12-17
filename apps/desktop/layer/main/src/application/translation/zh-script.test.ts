import { describe, expect, it } from "vitest"

import { convertTraditionalToSimplified } from "./zh-script"

describe("convertTraditionalToSimplified", () => {
  it("converts Traditional Chinese characters and HK/TW technical terms into Mainland Simplified Chinese", () => {
    expect(convertTraditionalToSimplified("或許不該去的 BOCHK")).toBe("或许不该去的 BOCHK")
    expect(
      convertTraditionalToSimplified("好在 BOCHK 門口的 WiFi 不會要求「獲取驗證碼後訪問網絡」"),
    ).toBe("好在 BOCHK 门口的 WiFi 不会要求「获取验证码后访问网络」")
    expect(
      convertTraditionalToSimplified("軟體開發、硬體架構、人工智慧、伺服器與資料庫記憶體螢幕"),
    ).toBe("软件开发、硬件架构、人工智能、服务器与数据库内存屏幕")
  })

  it("preserves Mainland Simplified Chinese homographs without false conversions", () => {
    const simplified =
      "著名的俱乐部位于大阪，哪吒与乾隆皇帝在乾坤殿瞭望台互相慰藉，摔跤姊妹一应俱全。"
    expect(convertTraditionalToSimplified(simplified)).toBe(simplified)
  })

  it("handles contextual Traditional words cleanly", () => {
    expect(
      convertTraditionalToSimplified("隨著時間推移，他看著餅乾，一目瞭然地答覆了這個藉口。"),
    ).toBe("随着时间推移，他看着饼干，一目了然地答复了这个借口。")
    expect(convertTraditionalToSimplified("乾隆皇帝在乾燥的環境中保持乾淨。")).toBe(
      "乾隆皇帝在干燥的环境中保持干净。",
    )
  })

  it("returns ASCII and already-simplified text unchanged", () => {
    expect(convertTraditionalToSimplified("")).toBe("")
    expect(convertTraditionalToSimplified("Hello world 123")).toBe("Hello world 123")
    expect(convertTraditionalToSimplified("已经是简体中文：头发、发现、里面、公里")).toBe(
      "已经是简体中文：头发、发现、里面、公里",
    )
  })
})
