import SwiftUI
import UIKit
import UserNotifications
import WebKit

var APP_HOST: String { UserDefaults.standard.string(forKey: "core") ?? "amadeus.master-ferrari.com" }
private var APP_URL: URL { URL(string: "https://\(APP_HOST)/app/")! }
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

    func reload() {
        showVpnHint = false
        webView?.load(URLRequest(url: APP_URL, cachePolicy: .reloadIgnoringLocalCacheData))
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
        webView.customUserAgent = (webView.value(forKey: "userAgent") as? String ?? "") + " AmadeusIOS/2.3.0"

        let gesture = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.chooseCore))
        gesture.numberOfTouchesRequired = 3
        webView.addGestureRecognizer(gesture)
        state.webView = webView
        webView.load(URLRequest(url: APP_URL))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
        @objc func chooseCore() {
            let panel = UIAlertController(title: "домен доверенного сервера", message: nil, preferredStyle: .alert)
            panel.addTextField { $0.text = APP_HOST }
            panel.addAction(UIAlertAction(title: "отмена", style: .cancel))
            panel.addAction(UIAlertAction(title: "открыть", style: .default) { [weak self, weak panel] _ in
                guard let host = panel?.textFields?.first?.text?.lowercased(),
                      host.range(of: #"^[a-z0-9-]+(\.[a-z0-9-]+)+$"#, options: .regularExpression) != nil,
                      URL(string: "https://\(host)/app/")?.host == host else { return }
                UserDefaults.standard.set(host, forKey: "core")
                self?.state.reload()
            })
            state.webView?.window?.rootViewController?.present(panel, animated: true)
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
            guard message.name == "amadeusIos", let dict = message.body as? [String: Any] else { return }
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
                decisionHandler(.allow)
                return
            }
            let scheme = url.scheme?.lowercased() ?? ""
            if scheme == "https", (url.port ?? 443) == 443,
               url.host?.lowercased() == APP_HOST {
                decisionHandler(.allow)
                return
            }
            if scheme == "https" || scheme == "http" || scheme == "mailto" || scheme == "tg" {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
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
            if origin.host.lowercased() == APP_HOST && type == .microphone {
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
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(state.bgColor.ignoresSafeArea())
            }
        }
        .preferredColorScheme(state.isLightTheme ? .light : .dark)
    }
}
