import UIKit
import WebKit

// Only the Amadeus document gets this handler. Guests each have a fresh
// configuration, user content controller and non-persistent website store.
final class PluginViews: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
    private final class Page {
        let view: WKWebView
        let container: UIView
        var allowPrivateTargets: Bool

        init(view: WKWebView, container: UIView, allowPrivateTargets: Bool) {
            self.view = view
            self.container = container
            self.allowPrivateTargets = allowPrivateTargets
        }
    }

    private var pages: [String: Page] = [:]

    private func classifyInitial(_ url: URL?) -> WebHostKind {
        guard let url, let scheme = url.scheme?.lowercased() else { return .blocked }
        let kind = classifyWebURL(url)
        switch kind {
        case .blocked:
            return .blocked
        case .privateHost:
            return .privateHost
        case .publicHost:
            return scheme == "https" ? .publicHost : .blocked
        }
    }

    private func allowed(_ url: URL?, allowPrivateTargets: Bool) -> Bool {
        guard let url, let scheme = url.scheme?.lowercased() else { return false }
        switch classifyWebURL(url) {
        case .blocked:
            return false
        case .privateHost:
            return allowPrivateTargets
        case .publicHost:
            return scheme == "https"
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame != nil,
              let page = pages.values.first(where: { $0.view === webView }),
              allowed(action.request.url, allowPrivateTargets: page.allowPrivateTargets) else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    private func close(_ key: String) {
        guard let page = pages.removeValue(forKey: key) else { return }
        page.view.stopLoading()
        page.view.navigationDelegate = nil
        page.container.removeFromSuperview()
    }

    func clear() {
        for key in Array(pages.keys) { close(key) }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              matchesCoreOrigin(scheme: origin.protocol, host: origin.host, port: origin.port),
              let host = message.webView, let request = message.body as? [String: Any],
              let key = request["token"] as? String, key.count == 48, key.allSatisfy({ $0.isHexDigit }),
              let op = request["op"] as? String else {
            replyHandler(nil, "недопустимый запрос")
            return
        }
        if op == "destroy" {
            close(key)
            replyHandler(true, nil)
            return
        }
        let creating = op == "window" || op == "embedded"
        var url: URL?
        var initialKind: WebHostKind = .blocked
        if creating || op == "navigate" {
            guard let address = request["url"] as? String,
                  !address.isEmpty,
                  address.utf8.count <= 16384,
                  !address.contains("\\"),
                  address.unicodeScalars.allSatisfy({ $0.value > 0x1f && $0.value != 0x7f }),
                  let destination = URL(string: address) else {
                replyHandler(nil, "неверный адрес")
                return
            }
            initialKind = classifyInitial(destination)
            guard initialKind != .blocked else {
                replyHandler(nil, "неверный адрес")
                return
            }
            url = destination
        }
        if creating {
            guard pages.count < 12, pages[key] == nil else {
                replyHandler(nil, "слишком много окон")
                return
            }
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.preferences.javaScriptCanOpenWindowsAutomatically = false
            let view = WKWebView(frame: .zero, configuration: config)
            view.navigationDelegate = self
            view.allowsBackForwardNavigationGestures = true
            let allowPrivate = (initialKind == .privateHost)
            if op == "window" {
                let panel = UIView(frame: host.bounds)
                panel.backgroundColor = .systemBackground
                panel.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                let button = UIButton(type: .system)
                button.setTitle("закрыть", for: .normal)
                button.addAction(UIAction { [weak self] _ in self?.close(key) }, for: .touchUpInside)
                button.frame = CGRect(x: 0, y: 0, width: 100, height: 44)
                panel.addSubview(button)
                view.frame = panel.bounds.inset(by: UIEdgeInsets(top: 44, left: 0, bottom: 0, right: 0))
                view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                panel.addSubview(view)
                host.addSubview(panel)
                pages[key] = Page(view: view, container: panel, allowPrivateTargets: allowPrivate)
            } else {
                view.isHidden = true
                host.addSubview(view)
                pages[key] = Page(view: view, container: view, allowPrivateTargets: allowPrivate)
            }
        }
        guard let page = pages[key] else {
            replyHandler(nil, "окно закрыто")
            return
        }
        if let url {
            page.allowPrivateTargets = (initialKind == .privateHost)
            page.view.load(URLRequest(url: url))
        } else {
            switch op {
            case "back": if page.view.canGoBack { page.view.goBack() }
            case "forward": if page.view.canGoForward { page.view.goForward() }
            case "reload": page.view.reload()
            case "hide": page.container.isHidden = true
            case "show": page.container.isHidden = false
            case "bounds":
                let rect = ["x", "y", "width", "height"].compactMap { request[$0] as? Double }
                guard page.view === page.container, rect.count == 4,
                      rect.allSatisfy({ $0 >= 0 && $0 <= 65536 }), rect[2] > 0, rect[3] > 0 else {
                    replyHandler(nil, "неверный размер")
                    return
                }
                page.view.frame = CGRect(x: rect[0], y: rect[1], width: rect[2], height: rect[3])
            default:
                replyHandler(nil, "неизвестная команда")
                return
            }
        }
        replyHandler(true, nil)
    }
}
