import Darwin
import SwiftUI
import UIKit
import UserNotifications
import WebKit

private let DEFAULT_CORE_ORIGIN = "https://amadeus.master-ferrari.com"
private let DOMAIN_HOST_PATTERN = #"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$"#
private let WEB_TLD_PATTERN = #"^([a-z]{2,63}|xn--[a-z0-9-]{2,59})$"#
private let SINGLE_LABEL_HOST_PATTERN = #"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"#
private let HEX_ONLY_PATTERN = #"^0x[0-9a-f]+$"#
private let LOCAL_SUFFIX_PATTERN = #"(\.local|\.lan|\.home\.arpa|\.internal|\.localhost)$"#
private let SCHEME_PREFIX_PATTERN = #"^[a-zA-Z][a-zA-Z0-9+.-]*://"#
private let INVITE_TOKEN_PATTERN = #"^inv_[A-Za-z0-9_-]{20,80}$"#

enum WebHostKind {
    case blocked
    case publicHost
    case privateHost
}

private func isBlockedIPv4Octets(_ a: Int, _ b: Int) -> Bool {
    a == 0 || (a == 169 && b == 254) || a >= 224
}

private func isAwsIMDSv6(_ b: [UInt8]) -> Bool {
    b.count == 16 &&
        b[0] == 0xfd && b[1] == 0x00 && b[2] == 0x0e && b[3] == 0xc2 &&
        b[4..<14].allSatisfy({ $0 == 0 }) &&
        b[14] == 0x02 && b[15] == 0x54
}

private func stripBrackets(_ host: String) -> String {
    if host.hasPrefix("["), host.hasSuffix("]"), host.count > 2 {
        return String(host.dropFirst().dropLast())
    }
    return host
}

private func isASCIIDigits(_ s: Substring) -> Bool {
    !s.isEmpty && s.utf8.allSatisfy { $0 >= 48 && $0 <= 57 }
}

private func parseIPv4Octets(_ host: String) -> [Int]? {
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return nil }
    var out: [Int] = []
    out.reserveCapacity(4)
    for part in parts {
        guard !(part.count > 1 && part.hasPrefix("0")),
              part.count <= 3, isASCIIDigits(part), let n = Int(part), (0...255).contains(n) else {
            return nil
        }
        out.append(n)
    }
    return out
}

private func isPrivateIPv4Octets(_ a: Int, _ b: Int, _ c: Int, _ d: Int) -> Bool {
    guard (0...255).contains(a), (0...255).contains(b),
          (0...255).contains(c), (0...255).contains(d) else { return false }
    if isBlockedIPv4Octets(a, b) { return false }
    if a == 127 { return true } // 127.0.0.0/8 loopback
    if a == 10 { return true } // 10.0.0.0/8 RFC1918
    if a == 172 && (16...31).contains(b) { return true } // 172.16.0.0/12 RFC1918
    if a == 192 && b == 168 { return true } // 192.168.0.0/16 RFC1918
    if a == 100 && (64...127).contains(b) { return true } // 100.64.0.0/10 CGNAT / Tailscale
    return false
}

private func parseIPv6Bytes(_ addr: String) -> [UInt8]? {
    guard addr.contains(":"), !addr.contains("%") else { return nil }
    if addr.contains(".") {
        guard let lastColon = addr.lastIndex(of: ":") else { return nil }
        let tail = String(addr[addr.index(after: lastColon)...])
        guard parseIPv4Octets(tail) != nil else { return nil }
    }
    var raw = in6_addr()
    let ok = addr.withCString { inet_pton(AF_INET6, $0, &raw) }
    guard ok == 1 else { return nil }
    return withUnsafeBytes(of: &raw) { Array($0) }
}

private func formatCanonicalIPv6(_ bytes: [UInt8]) -> String? {
    guard bytes.count == 16 else { return nil }
    var raw = in6_addr()
    withUnsafeMutableBytes(of: &raw) { dst in
        bytes.withUnsafeBytes { src in
            dst.copyMemory(from: src)
        }
    }
    var buf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
    guard inet_ntop(AF_INET6, &raw, &buf, socklen_t(INET6_ADDRSTRLEN)) != nil else {
        return nil
    }
    return String(cString: buf).lowercased()
}

private func canonicalizeHost(_ host: String) -> String {
    guard host.contains(":"), let bytes = parseIPv6Bytes(host),
          let formatted = formatCanonicalIPv6(bytes) else {
        return host
    }
    return formatted
}

func isPrivateOrLocalHost(_ rawHost: String) -> Bool {
    let h = stripBrackets(rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    guard !h.isEmpty,
          h.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
          !h.contains("/"), !h.contains("?"), !h.contains("#"), !h.contains("@"), !h.contains("\\") else {
        return false
    }
    if h == "localhost" { return true }

    if let v4 = parseIPv4Octets(h) {
        return isPrivateIPv4Octets(v4[0], v4[1], v4[2], v4[3])
    }

    if h.contains(":") {
        guard let b = parseIPv6Bytes(h), b.count == 16 else { return false }
        let isMapped = b[0..<10].allSatisfy { $0 == 0 } && b[10] == 0xff && b[11] == 0xff
        if isMapped {
            return isPrivateIPv4Octets(Int(b[12]), Int(b[13]), Int(b[14]), Int(b[15]))
        }
        if b[0..<15].allSatisfy({ $0 == 0 }) && b[15] == 1 { return true } // ::1 loopback
        if isAwsIMDSv6(b) { return false } // fd00:ec2::254 AWS IMDS
        if (b[0] & 0xfe) == 0xfc { return true } // fc00::/7 ULA
        return false
    }

    if h.range(of: LOCAL_SUFFIX_PATTERN, options: .regularExpression) != nil {
        return h.split(separator: ".", omittingEmptySubsequences: false).allSatisfy {
            String($0).range(of: SINGLE_LABEL_HOST_PATTERN, options: .regularExpression) != nil
        }
    }

    if !h.contains("."),
       h.range(of: SINGLE_LABEL_HOST_PATTERN, options: .regularExpression) != nil,
       !isASCIIDigits(h[...]),
       h.range(of: HEX_ONLY_PATTERN, options: .regularExpression) == nil {
        return true
    }

    return false
}

func classifyWebHost(_ rawHost: String) -> WebHostKind {
    guard !rawHost.isEmpty else { return .blocked }
    for scalar in rawHost.unicodeScalars {
        let v = scalar.value
        if v <= 0x20 || v >= 0x7f || v == 0x2f || v == 0x3f || v == 0x23 || v == 0x40 || v == 0x5c || v == 0x25 {
            return .blocked
        }
    }
    var h = rawHost.lowercased()
    if h.hasPrefix("[") {
        guard h.hasSuffix("]"), h.count > 2 else { return .blocked }
        h = String(h.dropFirst().dropLast())
        guard h.contains(":") else { return .blocked }
    }
    guard !h.isEmpty, !h.contains("["), !h.contains("]") else { return .blocked }

    if h.contains(":") {
        guard let b = parseIPv6Bytes(h), b.count == 16 else { return .blocked }
        if b.allSatisfy({ $0 == 0 }) { return .blocked } // ::
        if b[0..<15].allSatisfy({ $0 == 0 }) && b[15] == 1 { return .privateHost } // ::1

        func classifyV4Tail() -> WebHostKind {
            let a = Int(b[12]), o1 = Int(b[13]), o2 = Int(b[14]), o3 = Int(b[15])
            if isBlockedIPv4Octets(a, o1) { return .blocked }
            return isPrivateIPv4Octets(a, o1, o2, o3) ? .privateHost : .publicHost
        }

        if b[0..<10].allSatisfy({ $0 == 0 }) && b[10] == 0xff && b[11] == 0xff {
            return classifyV4Tail()
        }
        if b[0..<12].allSatisfy({ $0 == 0 }) {
            return .blocked
        }
        if b[0..<8].allSatisfy({ $0 == 0 }) && b[8] == 0xff && b[9] == 0xff && b[10] == 0 && b[11] == 0 {
            return classifyV4Tail()
        }
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b[4..<12].allSatisfy({ $0 == 0 }) {
            return classifyV4Tail()
        }
        if b[0] == 0xfe && (b[1] & 0xc0) == 0x80 { return .blocked } // fe80::/10
        if isAwsIMDSv6(b) { return .blocked } // fd00:ec2::254
        if b[0] == 0xff { return .blocked }
        if (b[0] & 0xfe) == 0xfc { return .privateHost } // fc00::/7
        return .publicHost
    }

    guard h.count <= 253 else { return .blocked }
    if let v4 = parseIPv4Octets(h) {
        if isBlockedIPv4Octets(v4[0], v4[1]) { return .blocked }
        return isPrivateIPv4Octets(v4[0], v4[1], v4[2], v4[3]) ? .privateHost : .publicHost
    }

    if h.hasSuffix(".") {
        h.removeLast()
        if h.isEmpty || h.hasSuffix(".") || parseIPv4Octets(h) != nil {
            return .blocked
        }
    }

    let labels = h.split(separator: ".", omittingEmptySubsequences: false)
    for lbl in labels {
        if String(lbl).range(of: SINGLE_LABEL_HOST_PATTERN, options: .regularExpression) == nil {
            return .blocked
        }
    }
    if labels.count == 1 {
        if isASCIIDigits(h[...]) || h.range(of: HEX_ONLY_PATTERN, options: .regularExpression) != nil {
            return .blocked
        }
        return .privateHost
    }

    let tld = labels[labels.count - 1]
    let tldStr = String(tld)
    if isASCIIDigits(tld) ||
       tldStr.range(of: HEX_ONLY_PATTERN, options: .regularExpression) != nil ||
       tldStr.range(of: WEB_TLD_PATTERN, options: .regularExpression) == nil {
        return .blocked
    }
    if h.range(of: LOCAL_SUFFIX_PATTERN, options: .regularExpression) != nil {
        return .privateHost
    }
    return .publicHost
}

func classifyWebURL(_ url: URL?) -> WebHostKind {
    guard let url else { return .blocked }
    let raw = url.absoluteString
    guard !raw.isEmpty, raw.utf8.count <= 16384, !raw.contains("\\"),
          raw.unicodeScalars.allSatisfy({ $0.value > 0x1f && $0.value != 0x7f }),
          let scheme = url.scheme?.lowercased(), (scheme == "https" || scheme == "http"),
          url.user == nil, url.password == nil,
          let comp = URLComponents(url: url, resolvingAgainstBaseURL: false),
          comp.user == nil, comp.password == nil,
          let compHost = comp.host, !compHost.isEmpty else {
        return .blocked
    }
    if let port = comp.port, !(1...65535).contains(port) {
        return .blocked
    }
    return classifyWebHost(compHost)
}

private func isValidCoreHost(_ host: String) -> Bool {
    guard !host.isEmpty, host.count <= 253,
          host.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
          !host.contains("/"), !host.contains("?"), !host.contains("#"), !host.contains("@"), !host.contains("\\") else {
        return false
    }
    if let v4 = parseIPv4Octets(host) {
        return !isBlockedIPv4Octets(v4[0], v4[1])
    }
    if host.contains(":") {
        guard let b = parseIPv6Bytes(host), b.count == 16 else { return false }
        let allZero = b.allSatisfy { $0 == 0 }
        let mappedZero = b[0..<10].allSatisfy { $0 == 0 } && b[10] == 0xff && b[11] == 0xff &&
            b[12..<16].allSatisfy { $0 == 0 }
        return !allZero && !mappedZero
    }
    if isPrivateOrLocalHost(host) { return true }
    return host.range(of: DOMAIN_HOST_PATTERN, options: .regularExpression) != nil
}

private func parseAuthority(_ authority: String, allowBareIPv6: Bool) -> (host: String, port: Int?)? {
    guard !authority.isEmpty,
          authority.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
          !authority.contains("/"), !authority.contains("?"), !authority.contains("#"),
          !authority.contains("@"), !authority.contains("\\") else {
        return nil
    }
    if authority.hasPrefix("[") {
        guard let close = authority.firstIndex(of: "]") else { return nil }
        let host = String(authority[authority.index(after: authority.startIndex)..<close]).lowercased()
        guard host.contains(":"), parseIPv6Bytes(host) != nil else { return nil }
        let rest = authority[authority.index(after: close)...]
        if rest.isEmpty { return (host, nil) }
        guard rest.hasPrefix(":") else { return nil }
        let portStr = rest.dropFirst()
        guard isASCIIDigits(portStr), let port = Int(portStr), (1...65535).contains(port),
              String(port) == String(portStr) else {
            return nil
        }
        return (host, port)
    }
    if authority.contains("[") || authority.contains("]") { return nil }
    guard let firstColon = authority.firstIndex(of: ":") else {
        return (authority.lowercased(), nil)
    }
    if let lastColon = authority.lastIndex(of: ":"), firstColon != lastColon {
        guard allowBareIPv6 else { return nil }
        let host = authority.lowercased()
        guard parseIPv6Bytes(host) != nil else { return nil }
        return (host, nil)
    }
    let host = String(authority[..<firstColon]).lowercased()
    let portStr = authority[authority.index(after: firstColon)...]
    guard isASCIIDigits(portStr), let port = Int(portStr), (1...65535).contains(port),
          String(port) == String(portStr) else {
        return nil
    }
    return (host, port)
}

private func parseCoreOriginWithError(_ raw: String) -> (origin: String?, error: String?) {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty,
          text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
          !text.contains("?"), !text.contains("#"), !text.contains("@"), !text.contains("\\") else {
        return (nil, "некорректный адрес сервера")
    }

    let explicitScheme: String?
    let remainder: String
    if let match = text.range(of: SCHEME_PREFIX_PATTERN, options: .regularExpression) {
        let s = String(text[match]).replacingOccurrences(of: "://", with: "").lowercased()
        guard s == "https" || s == "http" else { return (nil, "некорректный адрес сервера") }
        explicitScheme = s
        remainder = String(text[match.upperBound...])
    } else {
        guard !text.contains("://") else { return (nil, "некорректный адрес сервера") }
        explicitScheme = nil
        remainder = text
    }

    let authority = remainder.hasSuffix("/") ? String(remainder.dropLast()) : remainder
    guard !authority.isEmpty, !authority.contains("/") else {
        return (nil, "некорректный адрес сервера")
    }

    guard let parsed = parseAuthority(authority, allowBareIPv6: explicitScheme == nil),
          isValidCoreHost(parsed.host) else {
        return (nil, "некорректный адрес сервера")
    }

    let host = canonicalizeHost(parsed.host)
    let scheme = explicitScheme ?? (isPrivateOrLocalHost(host) ? "http" : "https")
    if scheme == "http" && !isPrivateOrLocalHost(host) {
        return (nil, "http:// разрешён только для локальной сети")
    }

    let port: Int?
    if let p = parsed.port {
        if (scheme == "https" && p == 443) || (scheme == "http" && p == 80) {
            port = nil
        } else {
            port = p
        }
    } else {
        port = nil
    }

    let hostPart = host.contains(":") ? "[\(host)]" : host
    let portPart = port.map { ":\($0)" } ?? ""
    return ("\(scheme)://\(hostPart)\(portPart)", nil)
}

func normalizeCoreOrigin(_ raw: String) -> String? {
    parseCoreOriginWithError(raw).origin
}

func parseCoreInputWithError(_ raw: String) -> (origin: String?, inviteToken: String?, error: String?) {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty,
          text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
          !text.contains("?"), !text.contains("@"), !text.contains("\\") else {
        return (nil, nil, "некорректный адрес сервера")
    }

    let basePart: String
    let inviteToken: String?
    if let hashIdx = text.firstIndex(of: "#") {
        basePart = String(text[..<hashIdx])
        let frag = String(text[text.index(after: hashIdx)...])
        if frag.isEmpty {
            inviteToken = nil
        } else if frag.range(of: INVITE_TOKEN_PATTERN, options: .regularExpression) != nil {
            inviteToken = frag
        } else {
            return (nil, nil, "некорректная ссылка-приглашение")
        }
    } else {
        basePart = text
        inviteToken = nil
    }

    guard !basePart.isEmpty else {
        return (nil, nil, "некорректный адрес сервера")
    }

    let schemePrefix: String
    let remainder: String
    if let match = basePart.range(of: SCHEME_PREFIX_PATTERN, options: .regularExpression) {
        schemePrefix = String(basePart[match])
        remainder = String(basePart[match.upperBound...])
    } else {
        guard !basePart.contains("://") else {
            return (nil, nil, "некорректный адрес сервера")
        }
        schemePrefix = ""
        remainder = basePart
    }

    let authority: String
    if let slashIdx = remainder.firstIndex(of: "/") {
        authority = String(remainder[..<slashIdx])
        let pathPart = String(remainder[slashIdx...])
        guard pathPart == "/" || pathPart == "/app" || pathPart == "/app/" else {
            return (nil, nil, "некорректный адрес сервера")
        }
    } else {
        authority = remainder
    }

    guard !authority.isEmpty else {
        return (nil, nil, "некорректный адрес сервера")
    }

    let parsed = parseCoreOriginWithError(schemePrefix + authority)
    guard let origin = parsed.origin else {
        return (nil, nil, parsed.error ?? "некорректный адрес сервера")
    }
    return (origin, inviteToken, nil)
}

private func effectivePort(scheme: String, port: Int?) -> Int {
    if let p = port, p > 0 { return p }
    return scheme == "https" ? 443 : (scheme == "http" ? 80 : -1)
}

func matchesCoreOrigin(scheme: String?, host: String?, port: Int?, coreOrigin: String = APP_ORIGIN) -> Bool {
    guard let rawScheme = scheme?.lowercased(), rawScheme == "https" || rawScheme == "http",
          let rawHost = host, !rawHost.isEmpty else {
        return false
    }
    let normHost = canonicalizeHost(stripBrackets(rawHost.lowercased()))
    let normPort = effectivePort(scheme: rawScheme, port: port)

    guard let sep = coreOrigin.range(of: "://") else { return false }
    let coreScheme = String(coreOrigin[..<sep.lowerBound]).lowercased()
    guard let parsed = parseAuthority(String(coreOrigin[sep.upperBound...]), allowBareIPv6: false) else {
        return false
    }
    let coreHost = canonicalizeHost(parsed.host)
    let corePort = effectivePort(scheme: coreScheme, port: parsed.port)
    return rawScheme == coreScheme && normHost == coreHost && normPort == corePort
}

var APP_ORIGIN: String {
    normalizeCoreOrigin(UserDefaults.standard.string(forKey: "core") ?? DEFAULT_CORE_ORIGIN) ?? DEFAULT_CORE_ORIGIN
}
private var APP_URL: URL { URL(string: "\(APP_ORIGIN)/app/")! }
private let DEFAULT_BG_HEX = "#130e20"

extension UIColor {
    convenience init?(hex: String) {
        let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard cleaned.count == 6, let rgb = UInt64(cleaned, radix: 16) else { return nil }
        let r = CGFloat((rgb & 0xFF0000) >> 16) / 255.0
        let g = CGFloat((rgb & 0x00FF00) >> 8) / 255.0
        let b = CGFloat(rgb & 0x0000FF) / 255.0
        self.init(red: r, green: g, blue: b, alpha: 1.0)
    }
}

final class AmadeusWebState: ObservableObject {
    @Published var bgColor: Color = Color(uiColor: UIColor(hex: DEFAULT_BG_HEX) ?? .black)
    @Published var isLightTheme: Bool = false
    @Published var showVpnHint = false
    weak var webView: WKWebView?
    var onChooseCore: (() -> Void)?
    fileprivate var pendingInviteToken: String?

    func loadInviteOrReload(inviteToken: String? = nil) {
        showVpnHint = false
        let token = (inviteToken?.isEmpty == false) ? inviteToken : nil
        pendingInviteToken = token
        let targetURL: URL
        if let token = token, let invURL = URL(string: "\(APP_ORIGIN)/app/#\(token)") {
            targetURL = invURL
        } else {
            targetURL = APP_URL
        }
        webView?.load(URLRequest(url: targetURL, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func reload() {
        loadInviteOrReload(inviteToken: pendingInviteToken)
    }
}

struct AmadeusWebView: UIViewRepresentable {
    @ObservedObject var state: AmadeusWebState

    func makeCoordinator() -> Coordinator {
        Coordinator(state: state)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.websiteDataStore = .default()
        config.userContentController.add(context.coordinator, name: "amadeusIos")
        config.userContentController.addScriptMessageHandler(context.coordinator.pluginViews, contentWorld: .page, name: "amadeusViews")

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        let bg = UIColor(hex: DEFAULT_BG_HEX) ?? .black
        webView.backgroundColor = bg
        webView.scrollView.backgroundColor = bg
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsBackForwardNavigationGestures = false
        webView.customUserAgent = (webView.value(forKey: "userAgent") as? String ?? "") + " AmadeusIOS/2.4.0"

        let gesture = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.chooseCore))
        gesture.numberOfTouchesRequired = 3
        webView.addGestureRecognizer(gesture)
        state.webView = webView
        let coordinator = context.coordinator
        state.onChooseCore = { [weak coordinator] in
            coordinator?.chooseCore()
        }
        webView.load(URLRequest(url: APP_URL))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        let coordinator = context.coordinator
        state.onChooseCore = { [weak coordinator] in
            coordinator?.chooseCore()
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
        private func topPresenter() -> UIViewController? {
            var vc = state.webView?.window?.rootViewController
            if vc == nil, let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene {
                vc = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController ?? scene.windows.first?.rootViewController
            }
            while let presented = vc?.presentedViewController {
                vc = presented
            }
            return vc
        }

        @objc func chooseCore() {
            let panel = UIAlertController(title: "адрес сервера или приглашение", message: nil, preferredStyle: .alert)
            panel.addTextField {
                $0.text = APP_ORIGIN
                $0.placeholder = "https://... или ссылка #inv_..."
                $0.autocapitalizationType = .none
                $0.autocorrectionType = .no
                $0.keyboardType = .URL
            }
            panel.addAction(UIAlertAction(title: "отмена", style: .cancel))
            panel.addAction(UIAlertAction(title: "открыть", style: .default) { [weak self, weak panel] _ in
                let raw = panel?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let parsed = parseCoreInputWithError(raw)
                guard let origin = parsed.origin else {
                    let reason = parsed.error ?? "некорректный адрес сервера"
                    let errAlert = UIAlertController(title: "неверный адрес", message: reason, preferredStyle: .alert)
                    errAlert.addAction(UIAlertAction(title: "ок", style: .default))
                    self?.topPresenter()?.present(errAlert, animated: true)
                    return
                }
                let originChanged = origin != APP_ORIGIN
                if originChanged {
                    UserDefaults.standard.set(origin, forKey: "core")
                }
                if originChanged || !(parsed.inviteToken ?? "").isEmpty {
                    self?.state.loadInviteOrReload(inviteToken: parsed.inviteToken)
                }
            })
            topPresenter()?.present(panel, animated: true)
        }

        let state: AmadeusWebState
        let pluginViews = PluginViews()
        private var downloadDestination: URL?
        private var hintTimer: Timer?
        private var loadingNavigation: WKNavigation?

        init(state: AmadeusWebState) {
            self.state = state
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            let origin = message.frameInfo.securityOrigin
            guard message.name == "amadeusIos",
                  message.frameInfo.isMainFrame,
                  matchesCoreOrigin(scheme: origin.protocol, host: origin.host, port: origin.port),
                  let dict = message.body as? [String: Any] else { return }
            let type = dict["type"] as? String ?? ""

            if type == "setThemeColors" {
                let hex = dict["bg"] as? String ?? DEFAULT_BG_HEX
                let isLight = dict["isLight"] as? Bool ?? false
                DispatchQueue.main.async {
                    if let ui = UIColor(hex: hex) {
                        self.state.bgColor = Color(uiColor: ui)
                        self.state.webView?.backgroundColor = ui
                        self.state.webView?.scrollView.backgroundColor = ui
                    }
                    self.state.isLightTheme = isLight
                }
            } else if type == "notify" {
                let title = (dict["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "Amadeus"
                let body = (dict["body"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let force = dict["force"] as? Bool ?? false
                let isActive = UIApplication.shared.applicationState == .active
                if isActive && !force { return }

                let content = UNMutableNotificationContent()
                content.title = title.isEmpty ? "Amadeus" : title
                content.body = body
                content.sound = .default
                let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
                UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            if navigationAction.shouldPerformDownload {
                decisionHandler(.download)
                return
            }
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            let scheme = url.scheme?.lowercased() ?? ""
            if url.user == nil, url.password == nil,
               matchesCoreOrigin(scheme: url.scheme, host: url.host, port: url.port) {
                decisionHandler(.allow)
                return
            }
            if navigationAction.targetFrame?.isMainFrame == false,
               (url.absoluteString == "about:srcdoc" || url.absoluteString == "about:blank") {
                decisionHandler(.allow)
                return
            }
            if navigationAction.targetFrame?.isMainFrame == true,
               (scheme == "https" || scheme == "http" || scheme == "mailto" || scheme == "tg") {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if let http = navigationResponse.response as? HTTPURLResponse,
               let disp = http.value(forHTTPHeaderField: "Content-Disposition"),
               disp.lowercased().contains("attachment") {
                decisionHandler(.download)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }

        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.delegate = self
        }

        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
            let safeName = suggestedFilename.isEmpty ? "download" : suggestedFilename
            let dest = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "_" + safeName)
            self.downloadDestination = dest
            completionHandler(dest)
        }

        func downloadDidFinish(_ download: WKDownload) {
            guard let url = self.downloadDestination else { return }
            self.downloadDestination = nil
            DispatchQueue.main.async {
                guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
                      let root = scene.windows.first?.rootViewController else { return }
                let vc = UIActivityViewController(activityItems: [url], applicationActivities: nil)
                vc.popoverPresentationController?.sourceView = root.view
                root.present(vc, animated: true)
            }
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            pluginViews.clear()
            loadingNavigation = navigation
            state.showVpnHint = false
            hintTimer?.invalidate()
            hintTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in
                self?.state.showVpnHint = true
            }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            guard navigation === loadingNavigation else { return }
            hintTimer?.invalidate()
            state.pendingInviteToken = nil
            state.showVpnHint = false
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            guard navigation === loadingNavigation, (error as NSError).code != NSURLErrorCancelled else { return }
            hintTimer?.invalidate()
            state.showVpnHint = true
        }

        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping (WKPermissionDecision) -> Void
        ) {
            if matchesCoreOrigin(scheme: origin.protocol, host: origin.host, port: origin.port) && type == .microphone {
                decisionHandler(.grant)
            } else {
                decisionHandler(.deny)
            }
        }
    }
}

struct ContentView: View {
    @StateObject private var state = AmadeusWebState()

    var body: some View {
        ZStack {
            state.bgColor.ignoresSafeArea()
            AmadeusWebView(state: state)
                .ignoresSafeArea(.container, edges: [.top, .bottom])

            if state.showVpnHint {
                VStack(spacing: 14) {
                    Text("проверь vpn")
                        .font(.system(size: 13, design: .monospaced))
                        .foregroundColor(Color(red: 0.914, green: 0.863, blue: 0.91))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    Button("(повторить)") {
                        state.reload()
                    }
                    .font(.system(size: 14, weight: .semibold, design: .monospaced))
                    .foregroundColor(Color(red: 1.0, green: 0.706, blue: 0.82))
                    .padding(.top, 6)
                    Button("(сменить сервер)") {
                        state.onChooseCore?()
                    }
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundColor(Color(uiColor: UIColor(hex: "#9b83ad") ?? .gray))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(state.bgColor.ignoresSafeArea())
            }
        }
        .preferredColorScheme(state.isLightTheme ? .light : .dark)
    }
}
