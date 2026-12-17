import Foundation

public enum ChineseScriptConverter {
    // Simplified Chinese homographs on the left side of ICU Traditional-Simplified.
    // Preserved verbatim outside explicit contextual phrases so words like 著名/俱乐部/大阪/哪吒/乾隆/摔跤/慰藉 stay intact.
    private static let protectedCharacters: Set<Character> = [
        "著", "俱", "藉", "乾", "瞭", "阪", "吒", "跤", "姊", "苎", "麴", "箝",
    ]

    private static let phraseTable: (map: [String: String], maxLengthByPrefix: [Character: Int]) = {
        let pairs: [(String, String)] = [
            // HK/TW -> Mainland technical & everyday terms
            ("人工智慧", "人工智能"),
            ("作業系統", "操作系统"),
            ("程式設計", "程序设计"),
            ("程式碼", "代码"),
            ("資料庫", "数据库"),
            ("伺服器", "服务器"),
            ("記憶體", "内存"),
            ("部落格", "博客"),
            ("瀏覽器", "浏览器"),
            ("驗證碼", "验证码"),
            ("軟體", "软件"),
            ("硬體", "硬件"),
            ("螢幕", "屏幕"),
            ("網路", "网络"),
            ("網絡", "网络"),
            ("資訊", "信息"),
            ("預設", "默认"),
            ("專案", "项目"),
            ("介面", "界面"),
            ("連結", "链接"),
            ("音訊", "音频"),
            ("視訊", "视频"),
            // Contextual disambiguation for homographs excluded from single-char transform
            ("一目瞭然", "一目了然"),
            ("瞭解", "了解"),
            ("明瞭", "明了"),
            ("答覆", "答复"),
            ("回覆", "回复"),
            ("反覆", "反复"),
            ("重複", "重复"),
            ("覆蓋", "覆盖"),
            ("顛覆", "颠覆"),
            ("乾電池", "干电池"),
            ("乾燥", "干燥"),
            ("乾淨", "干净"),
            ("乾脆", "干脆"),
            ("餅乾", "饼干"),
            ("乾旱", "干旱"),
            ("乾枯", "干枯"),
            ("乾杯", "干杯"),
            ("乾糧", "干粮"),
            ("乾貨", "干货"),
            ("乾洗", "干洗"),
            ("乾冰", "干冰"),
            ("風乾", "风干"),
            ("晾乾", "晾干"),
            ("曬乾", "晒干"),
            ("擦乾", "擦干"),
            ("烘乾", "烘干"),
            ("藉口", "借口"),
            ("藉此", "借此"),
            ("藉由", "借由"),
            ("藉助", "借助"),
            ("藉機", "借机"),
            ("藉著", "借着"),
            ("憑藉", "凭借"),
            ("執著", "执着"),
            ("沉著", "沉着"),
            ("著急", "着急"),
            ("著迷", "着迷"),
            ("著手", "着手"),
            ("著陸", "着陆"),
            ("著重", "着重"),
            ("著想", "着想"),
            ("著涼", "着凉"),
            ("著火", "着火"),
            ("找不著", "找不着"),
            ("睡著", "睡着"),
            ("看著", "看着"),
            ("帶著", "带着"),
            ("隨著", "随着"),
            ("沿著", "沿着"),
            ("接著", "接着"),
            ("忙著", "忙着"),
            ("等著", "等着"),
            ("寫著", "写着"),
            ("說著", "说着"),
            ("有著", "有着"),
            ("對著", "对着"),
            ("朝著", "朝着"),
            ("向著", "向着"),
            ("靠著", "靠着"),
            ("拿著", "拿着"),
            ("試著", "试着"),
            ("想著", "想着"),
            ("活著", "活着"),
            ("站著", "站着"),
            ("坐著", "坐着"),
            ("走著", "走着"),
            ("跑著", "跑着"),
            ("笑著", "笑着"),
            ("聽著", "听着"),
            ("讀著", "读着"),
            ("開著", "开着"),
            ("關著", "关着"),
            ("放著", "放着"),
            ("留著", "留着"),
            ("藏著", "藏着"),
            ("趁著", "趁着"),
            ("順著", "顺着"),
            ("繞著", "绕着"),
            ("圍著", "围着"),
            ("跟著", "跟着"),
            ("盯著", "盯着"),
            ("指著", "指着"),
            ("望著", "望着"),
            ("照著", "照着"),
            ("學著", "学着"),
            ("問著", "问着"),
            ("連著", "连着"),
            ("做著", "做着"),
            ("打著", "打着"),
            ("穿著", "穿着"),
            ("戴著", "戴着"),
        ]
        var map: [String: String] = [:]
        var maxLen: [Character: Int] = [:]
        map.reserveCapacity(pairs.count)
        for (source, target) in pairs {
            map[source] = target
            if let first = source.first {
                maxLen[first] = max(maxLen[first] ?? 0, source.count)
            }
        }
        return (map, maxLen)
    }()

    public static func toSimplified(_ text: String) -> String {
        guard !text.isEmpty, containsCJK(text) else { return text }

        let chars = Array(text)
        let count = chars.count
        var output = String()
        output.reserveCapacity(text.utf8.count)
        var pending = String()

        func flushPending() {
            guard !pending.isEmpty else { return }
            output.append(transformChunk(pending))
            pending.removeAll(keepingCapacity: true)
        }

        var index = 0
        while index < count {
            let ch = chars[index]
            if let maxLen = phraseTable.maxLengthByPrefix[ch] {
                var matched = false
                let upper = min(maxLen, count - index)
                if upper >= 2 {
                    for length in stride(from: upper, through: 2, by: -1) {
                        let candidate = String(chars[index..<(index + length)])
                        if let replacement = phraseTable.map[candidate] {
                            flushPending()
                            output.append(replacement)
                            index += length
                            matched = true
                            break
                        }
                    }
                }
                if matched { continue }
            }

            if protectedCharacters.contains(ch) {
                flushPending()
                output.append(ch)
            } else {
                pending.append(ch)
            }
            index += 1
        }

        flushPending()
        return output
    }

    private static func containsCJK(_ text: String) -> Bool {
        for scalar in text.unicodeScalars {
            let v = scalar.value
            if (0x3400...0x9FFF).contains(v) || (0xF900...0xFAFF).contains(v) {
                return true
            }
        }
        return false
    }

    private static func transformChunk(_ text: String) -> String {
        let mutable = NSMutableString(string: text)
        CFStringTransform(mutable, nil, "Traditional-Simplified" as CFString, false)
        return mutable as String
    }
}
