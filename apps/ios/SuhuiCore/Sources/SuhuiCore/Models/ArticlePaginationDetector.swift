import Foundation

private let pageKeys: Set<String> = ["page", "paged", "p_page", "pagenum"]
private let commentKeys: Set<String> = ["cpage", "replytocom", "comment_page", "comments"]
private let navigationTokens: Set<String> = [
    "next", "prev", "previous", "first", "last", "下一页", "上一页", "下页", "上页", "首页", "末页", "尾页",
    "»", "«", "›", "‹", "→", "←", ">>", "<<", ">", "<",
]

private func canonicalArticleHost(_ host: String?) -> String? {
    guard let lower = host?.lowercased(), !lower.isEmpty else { return nil }
    if lower.hasPrefix("www."), lower.count > 4 {
        return String(lower.dropFirst(4))
    }
    return lower
}

private func articleAddress(_ raw: String, relativeTo base: URL? = nil) -> URLComponents? {
    guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines), relativeTo: base),
          var address = URLComponents(url: url, resolvingAgainstBaseURL: true),
          let scheme = address.scheme?.lowercased(), ["http", "https"].contains(scheme),
          address.host?.isEmpty == false else { return nil }
    if address.port == (scheme == "https" ? 443 : 80) { address.port = nil }
    address.queryItems = address.queryItems?.filter {
        $0.name.wholeMatch(of: #/(?i)utm_[a-z0-9_]+|fbclid|gclid|yclid|msclkid|mc_cid|mc_eid|igshid|mkt_tok|spm|from|ref|source/#) == nil
    }
    return address
}

// Page one may itself be linked. Every other link must identify a subpage of this article.
private func articlePage(_ href: String, of base: URLComponents) -> Int? {
    guard let link = articleAddress(href, relativeTo: base.url),
          canonicalArticleHost(link.host) == canonicalArticleHost(base.host),
          link.port == base.port else { return nil }
    let path = base.percentEncodedPath.replacing(#//+$/#, with: "")
    let target = link.percentEncodedPath.replacing(#//+$/#, with: "")
    let query = base.queryItems ?? []
    let items = link.queryItems ?? []
    guard !items.contains(where: { commentKeys.contains($0.name.lowercased()) }) else { return nil }

    if target == path {
        if items == query { return link.fragment == nil ? 1 : nil }
        let pages = items.filter { pageKeys.contains($0.name.lowercased()) }
        let article = query.filter { !pageKeys.contains($0.name.lowercased()) }
        let other = items.filter { !pageKeys.contains($0.name.lowercased()) }
        guard pages.count <= 1, Set(article) == Set(other) else { return nil }
        guard let page = pages.first else { return link.fragment == nil ? 1 : nil }
        guard let value = page.value, value.wholeMatch(of: #/[1-9][0-9]{0,2}/#) != nil else { return nil }
        return value == "1" && link.fragment != nil ? nil : Int(value)
    }

    guard !path.isEmpty, items == query else { return nil }
    if target.hasPrefix(path + "/"),
       let match = target.dropFirst(path.count + 1).wholeMatch(of: #/(?i)(?:page/)?([1-9][0-9]{0,2})/#) {
        return match.1 == "1" && link.fragment != nil ? nil : Int(match.1)
    }
    guard let file = path.wholeMatch(of: #/(?i)(.+?)(?:_1)?\.(s?html?)/#),
          target.hasPrefix(file.1),
          let suffix = target.dropFirst(file.1.count).wholeMatch(of: #/(?i)(?:[_/-]([1-9][0-9]{0,2}))?\.(s?html?)/#),
          suffix.2.lowercased() == file.2.lowercased() else { return nil }
    let page = suffix.1 ?? "1"
    return page == "1" && link.fragment != nil ? nil : Int(page)
}

private func isPaginationBar(_ html: Substring, attributes: Substring = "", base: URLComponents?) -> Bool {
    guard html.utf16.count <= 12_000, html.contains(#/(?i)<a\b/#),
          !html.contains(#/(?i)<(?:article|main|table|pre|blockquote|figure|img|video|iframe)\b/#) else { return false }

    let text = collapseArticleWhitespace(decodeHTMLEntities(String(html.replacing(#/<[^>]+>/#, with: " ")), maxDepth: 1))
    guard text.utf16.count <= 360 else { return false }
    let label = text.prefixMatch(
        of: #/(?i)(?:(?:page\s+\d+\s+of\s+\d+|第\s*\d+\s*(?:[/／]\s*\d+\s*)?页|共\s*\d+\s*页)\s*[:：]?|(?:pages?|分页|页码|页|ページ)\s*[:：]?)\s*/#
    )
    let rest = text[(label?.range.upperBound ?? text.startIndex)...].lowercased()
        .replacing(#/\b(next|prev|previous|first|last) page\b/#) { String($0.1) }
        .replacing(#/&(raquo|laquo|rsaquo|lsaquo|rarr|larr);/#, with: " next ")
        .replacing("&middot;", with: " ")
    let tokens = rest.split(whereSeparator: { " |,·•/／-–—[]()".contains($0) })
    guard !tokens.isEmpty, tokens.count <= 120 else { return false }
    var numbers = Set<Int>()
    var hasNavigation = false
    for raw in tokens {
        let token = raw.trimmingCharacters(in: CharacterSet(charactersIn: ".:："))
        if token.isEmpty || token == "…" { continue }
        if token.wholeMatch(of: #/[1-9][0-9]{0,2}/#) != nil, let number = Int(token) {
            numbers.insert(number)
        } else if navigationTokens.contains(token) {
            hasNavigation = true
        } else {
            return false
        }
    }
    guard hasNavigation || !numbers.isEmpty else { return false }

    let links = html.matches(of: #/(?i)<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/#)
    guard !links.isEmpty, links.count <= 100 else { return false }
    var subpages = Set<Int>()
    var hasPageLink = false
    for link in links {
        guard let attr = link.1.firstMatch(of: #/(?i)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/#),
              let value = attr.1 ?? attr.2 ?? attr.3 else { return false }
        let href = decodeHTMLEntities(String(value), maxDepth: 1).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !href.isEmpty, !href.hasPrefix("#"), !href.lowercased().hasPrefix("javascript:") else { return false }
        if let base {
            guard let page = articlePage(href, of: base) else { return false }
            if page > 1 { subpages.insert(page) }
        } else if href.contains(#/(?i)(?:/(?:page/)?[2-9]\d{0,2}/?|[_-][2-9]\d{0,2}\.s?html?|[?&](?:page|paged|p_page|pagenum)=[2-9]\d{0,2})(?:$|[?#])/#) {
            hasPageLink = true
        }
    }
    guard hasPageLink || !subpages.isEmpty else { return false }
    let hint = #/(?i)\b(?:page-links?|page-numbers|post-nav-links|wp-link-pages|post-page-numbers|entry-pagination|post-pagination|article-pagination|single-page-links|pagination-single|multipages|content-pagination|fenye)\b/#
    return label != nil || attributes.contains(hint) || html.contains(hint)
        || attributes.contains(#/(?i)\baria-label\s*=\s*["'][^"']*(?:page|pagination|分页|页码)/#)
        || (numbers.contains(1) && (numbers.contains(2) || subpages.contains(2))) || subpages.count >= 2
}

/// Matches the shared article pagination detector without loading a web view.
public func hasUnmergedArticlePagination(html: String?, articleURL: String? = nil) -> Bool {
    guard let html, html.contains(#/(?i)<a\b/#) else { return false }
    let base = articleURL.flatMap { articleAddress($0) }
    let cleaned = html.replacingOccurrences(
        of: #"(?is)<!--.*?-->|<(script|style|noscript)\b[^>]*>.*?</\1\s*>"#, with: "", options: .regularExpression
    )
    let block = #/(?i)<(/?)(p|div|nav|ul|ol|section|footer|article|main|header|aside|hr|br|h[1-6]|figure|table|blockquote)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/#
    let containers: Set<String> = ["p", "div", "nav", "ul", "ol", "section", "footer", "h1", "h2", "h3", "h4", "h5", "h6"]
    var stack: [(tag: String, attrs: Substring, start: String.Index)] = []
    var start = cleaned.startIndex
    for tag in cleaned.matches(of: block) {
        let end = tag.range.lowerBound
        let inline = cleaned[start..<end]
        start = tag.range.upperBound
        let name = tag.2.lowercased()
        if containers.contains(name) {
            if tag.1.isEmpty {
                if !tag.3.hasSuffix("/") { stack.append((name, tag.3, start)) }
            } else if let index = stack.lastIndex(where: { $0.tag == name }) {
                let opened = stack[index]
                stack.removeSubrange(index...)
                if isPaginationBar(cleaned[opened.start..<end], attributes: opened.attrs, base: base) { return true }
                if opened.start == inline.startIndex { continue }
            }
        }
        if inline.utf16.count <= 4000, isPaginationBar(inline, base: base) { return true }
    }
    let tail = cleaned[start...]
    return tail.utf16.count <= 4000 && isPaginationBar(tail, base: base)
}