import AppKit
import DesktopCore
import OSLog
import SwiftUI
import WebKit

private let log = Logger(subsystem: "ai.agentos.desktop", category: "web")

/// Forwards bridge messages without the content controller keeping the window controller alive.
private final class BridgeProxy: NSObject, WKScriptMessageHandler {
    weak var owner: MainWindowController?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated { owner?.receive(message) }
    }
}

/// What the overlay over the web view says when the page cannot be shown.
final class ConnectionIssue: ObservableObject {
    enum Kind: Equatable { case none, hostMismatch, unreachable(String) }
    @Published var kind: Kind = .none
    @Published var draftURL = ""
    @Published var error = ""
}

/// The main window: the web desktop in a WKWebView, its navigation rules, downloads, file pickers, JavaScript dialogs and the bridge.
@MainActor
final class MainWindowController: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let model: AppModel
    private(set) var webView: WKWebView!
    private let proxy = BridgeProxy()
    private let issue = ConnectionIssue()
    private var overlay: NSHostingView<ConnectionOverlay>!
    private var permission: BridgeScript.Permission = .default
    private var popups: [NSWindow] = []
    private var notifyRate = RateWindow(limit: 8, interval: 10)
    private var openRate = RateWindow(limit: 5, interval: 10)
    private var urlObservation: NSKeyValueObservation?
    private var downloads: [ObjectIdentifier: URL] = [:]
    private var started = false
    var openSettings: () -> Void = {}

    init(model: AppModel) {
        self.model = model
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "AgentOS"
        window.minSize = NSSize(width: 720, height: 480)
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.tabbingMode = .disallowed
        window.isReleasedWhenClosed = false
        window.center()
        // Size and position come back on the next launch (window state restoration).
        window.setFrameAutosaveName("AgentOSMainWindow")
        super.init(window: window)
        window.delegate = self
        proxy.owner = self
        buildContent()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    private func buildContent() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.applicationNameForUserAgent = "AgentOSDesktop/" + AppModel.version
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(proxy, name: "agentos")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        webView.isInspectable = model.settings.allowWebInspector
        webView.translatesAutoresizingMaskIntoConstraints = false
        self.webView = webView
        installUserScript()

        overlay = NSHostingView(rootView: ConnectionOverlay(issue: issue, retry: { [weak self] in self?.start(permission: nil) }, apply: { [weak self] in self?.applyDraftAddress() }, settings: { [weak self] in self?.openSettings() }))
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.isHidden = true

        let container = NSView()
        container.addSubview(webView)
        container.addSubview(overlay)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor), webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            webView.topAnchor.constraint(equalTo: container.topAnchor), webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: container.leadingAnchor), overlay.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            overlay.topAnchor.constraint(equalTo: container.topAnchor), overlay.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        window?.contentView = container

        // Single-page navigation (pushState) does not reach the navigation delegate; the URL property does change.
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] webView, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.model.rememberPath(RememberedPath.from(url: webView.url, base: self.model.address))
            }
        }
    }

    private func installUserScript() {
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        let source = BridgeScript.source(origin: model.address.originString, permission: permission, version: AppModel.version)
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    // MARK: Loading

    /// Checks the address, then loads the remembered page. `permission`: the notification permission the page should see.
    func start(permission: BridgeScript.Permission?) {
        if let permission, permission != self.permission {
            self.permission = permission
            installUserScript()
        }
        started = true
        issue.kind = .none
        overlay.isHidden = true
        let address = model.address
        Task {
            let problem = await model.client.probe()
            guard address == model.address else { return }
            switch problem {
            case .hostMismatch?:
                show(issue: .hostMismatch)
            case .unreachable(let text)?:
                show(issue: .unreachable(text))
            default:
                load(path: model.settings.lastPath)
            }
        }
    }

    private func show(issue kind: ConnectionIssue.Kind) {
        issue.kind = kind
        issue.draftURL = kind == .hostMismatch ? "https://" : model.address.originString
        issue.error = ""
        overlay.isHidden = false
    }

    private func applyDraftAddress() {
        if let error = model.update({ $0.controlURL = issue.draftURL }) {
            issue.error = error.message
            return
        }
        start(permission: nil)
    }

    /// The owner answered the notification prompt (or turned notifications on): later documents get the new value at load and
    /// the page that is open now is told directly, without a reload that could lose what the owner is typing.
    func permissionChanged(_ next: BridgeScript.Permission) {
        guard next != permission else { return }
        permission = next
        installUserScript()
        webView.evaluateJavaScript(BridgeScript.setPermission(next), completionHandler: nil)
    }

    /// Called when the address changed in the settings.
    func addressChanged() {
        installUserScript()
        start(permission: nil)
    }

    func load(path: String?) {
        guard let url = model.address.url(path: RememberedPath.sanitize(path) ?? "/") else { return }
        issue.kind = .none
        overlay.isHidden = true
        webView.load(URLRequest(url: url))
    }

    /// Opens a web desktop application (path of web-desktop-apps.ts) in the main window.
    func open(path: String) {
        showWindow()
        load(path: path)
    }

    func openSession(_ sessionId: String?) {
        showWindow()
        guard let sessionId, let script = BridgeScript.openSession(sessionId) else { return }
        let onChat = webView.url.map { model.address.isSameOrigin($0) && $0.path.hasPrefix("/task-console") } ?? false
        if !onChat { load(path: "/task-console") }
        // The chat picks the conversation up when it is mounted; give a fresh load a moment.
        DispatchQueue.main.asyncAfter(deadline: .now() + (onChat ? 0 : 1.5)) { [weak self] in
            self?.webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    func notificationClicked(tag: String?, sessionId: String?) {
        showWindow()
        if let tag, let script = BridgeScript.click(tag: tag) {
            webView.evaluateJavaScript(script) { [weak self] result, _ in
                MainActor.assumeIsolated {
                    if (result as? Bool) != true, let sessionId { self?.openSession(sessionId) }
                }
            }
        } else if let sessionId {
            openSession(sessionId)
        }
    }

    func showWindow() {
        if !started { start(permission: nil) }
        present()
    }

    /// Brings the window forward without loading anything.
    func present() {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    var isInFront: Bool { NSApp.isActive && (window?.isVisible ?? false) && (window?.occlusionState.contains(.visible) ?? false) }

    func restoreFullScreen() {
        guard model.settings.wasFullScreen, let window, !window.styleMask.contains(.fullScreen) else { return }
        window.toggleFullScreen(nil)
    }

    func setInspectable(_ value: Bool) { webView.isInspectable = value }

    /// Saves what the window shows (the overlay, or the web page) as PNG: used by --snapshot launch checks.
    func snapshot(to url: URL) {
        let fail: (String) -> Void = { reason in
            log.error("snapshot failed: \(reason, privacy: .public)")
            FileHandle.standardError.write(Data(("snapshot failed: " + reason + "\n").utf8))
        }
        let write: (NSImage?) -> Void = { image in
            guard let tiff = image?.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
                fail("no image")
                return
            }
            do {
                try png.write(to: url)
                print("snapshot: " + url.path + " (" + (self.overlay.isHidden ? "web page " + (self.webView.url?.path ?? "-") : "connection overlay") + ")")
            } catch {
                fail(error.localizedDescription)
            }
        }
        let cached: (NSView) -> NSImage? = { view in
            guard view.bounds.width > 0, view.bounds.height > 0, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
            view.cacheDisplay(in: view.bounds, to: rep)
            let image = NSImage(size: view.bounds.size)
            image.addRepresentation(rep)
            return image
        }
        if !overlay.isHidden {
            write(cached(overlay))
        } else {
            webView.takeSnapshot(with: nil) { image, _ in
                // A web view that has not drawn a page yet gives no snapshot: fall back to the window's content.
                MainActor.assumeIsolated { write(image ?? self.window?.contentView.flatMap(cached)) }
            }
        }
    }

    // MARK: Menu actions

    @objc func reloadPage(_ sender: Any?) { if overlay.isHidden { webView.reload() } else { start(permission: nil) } }
    @objc func goBack(_ sender: Any?) { webView.goBack() }
    @objc func goForward(_ sender: Any?) { webView.goForward() }
    @objc func goHome(_ sender: Any?) { open(path: "/") }
    @objc func zoomIn(_ sender: Any?) { webView.pageZoom = min(webView.pageZoom + 0.1, 3) }
    @objc func zoomOut(_ sender: Any?) { webView.pageZoom = max(webView.pageZoom - 0.1, 0.5) }
    @objc func actualSize(_ sender: Any?) { webView.pageZoom = 1 }
    @objc func openInBrowser(_ sender: Any?) {
        let url = webView.url.flatMap { model.address.isSameOrigin($0) ? $0 : nil } ?? model.address.origin
        NSWorkspace.shared.open(url)
    }

    // MARK: Window

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // Closing hides the window: the session, the menu bar item and the shortcut keep working. Quit with ⌘Q.
        sender.orderOut(nil)
        return false
    }

    func windowDidEnterFullScreen(_ notification: Notification) { model.rememberFullScreen(true) }
    func windowDidExitFullScreen(_ notification: Notification) { model.rememberFullScreen(false) }

    // MARK: Bridge

    func receive(_ message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.webView === webView,
              BridgeGate.accepts(isMainFrame: message.frameInfo.isMainFrame, securityProtocol: origin.`protocol`, host: origin.host, port: origin.port, base: model.address) else {
            log.notice("bridge message from another frame or origin refused")
            return
        }
        switch BridgeMessage.parse(message.body) {
        case .failure(let error):
            log.notice("bridge message refused: \(String(describing: error), privacy: .public)")
        case .success(.notify(let title, let body, let tag, let sessionId)):
            guard model.settings.nativeNotifications, notifyRate.allow() else { return }
            model.notifications.post(title: title, body: body, tag: tag, sessionId: sessionId)
        case .success(.badge(let count)):
            model.webBadge = count
            model.updateBadge()
        case .success(.openExternal(let url)):
            guard openRate.allow() else { return }
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        switch NavigationPolicy.decide(url: navigationAction.request.url, isMainFrame: isMainFrame, base: model.address) {
        case .allow:
            decisionHandler(.allow)
        case .openExternally(let url):
            decisionHandler(.cancel)
            if navigationAction.navigationType == .linkActivated || openRate.allow() { NSWorkspace.shared.open(url) }
        case .deny:
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        if !navigationResponse.canShowMIMEType || disposition.hasPrefix("attachment") {
            decisionHandler(.download)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        // A new document has not reported a badge yet; the polled count applies until it does.
        if model.webBadge != nil {
            model.webBadge = nil
            model.updateBadge()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        model.refreshStatus()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        let nsError = error as NSError
        // Cancelled loads (an external link handed to the browser, a download) are not failures.
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if nsError.domain == "WebKitErrorDomain" && (nsError.code == 102 || nsError.code == 204) { return }
        show(issue: .unreachable(nsError.localizedDescription))
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        log.error("web content process ended; reloading")
        webView.reload()
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    // MARK: Downloads (saved to ~/Downloads with a unique name)

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping @MainActor (URL?) -> Void) {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? FileManager.default.homeDirectoryForCurrentUser
        let destination = Self.uniqueDestination(in: folder, suggested: suggestedFilename)
        downloads[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        model.notifications.post(title: "다운로드 완료", body: url.lastPathComponent, tag: nil, sessionId: nil)
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        presentAlert(title: "다운로드 실패", text: error.localizedDescription)
    }

    static func uniqueDestination(in folder: URL, suggested: String) -> URL {
        var name = (suggested as NSString).lastPathComponent.replacingOccurrences(of: ":", with: "-")
        if name.isEmpty || name.hasPrefix(".") { name = "download" + name }
        let base = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
        var candidate = folder.appendingPathComponent(name)
        var index = 1
        while FileManager.default.fileExists(atPath: candidate.path) {
            candidate = folder.appendingPathComponent(base + " (" + String(index) + ")" + (ext.isEmpty ? "" : "." + ext))
            index += 1
        }
        return candidate
    }

    // MARK: UI delegate

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        switch NavigationPolicy.decideNewWindow(url: navigationAction.request.url, base: model.address) {
        case .allow:
            // Same-origin pop-ups (exports, previews) get a window of their own with the same session.
            let popup = WKWebView(frame: NSRect(x: 0, y: 0, width: 1000, height: 760), configuration: configuration)
            popup.navigationDelegate = self
            popup.uiDelegate = self
            let window = NSWindow(contentRect: popup.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.title = "AgentOS"
            window.contentView = popup
            window.cascadeTopLeft(from: self.window?.frame.origin ?? .zero)
            window.makeKeyAndOrderFront(nil)
            popups.append(window)
            NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] note in
                MainActor.assumeIsolated { self?.popups.removeAll { $0 === note.object as? NSWindow } }
            }
            return popup
        case .openExternally(let url):
            NSWorkspace.shared.open(url)
            return nil
        case .deny:
            return nil
        }
    }

    func webViewDidClose(_ webView: WKWebView) {
        popups.first { $0.contentView === webView }?.close()
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        let alert = NSAlert()
        alert.messageText = String(message.prefix(2000))
        alert.addButton(withTitle: "확인")
        run(alert, in: webView) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = String(message.prefix(2000))
        alert.addButton(withTitle: "확인")
        alert.addButton(withTitle: "취소")
        run(alert, in: webView) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = String(prompt.prefix(2000))
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "확인")
        alert.addButton(withTitle: "취소")
        run(alert, in: webView) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        if let window = webView.window {
            panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
        } else {
            completionHandler(panel.runModal() == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        // The microphone (voice chat) only for the Control page itself; macOS still asks for its own permission.
        decisionHandler(model.address.matches(securityProtocol: origin.`protocol`, host: origin.host, port: origin.port) ? .prompt : .deny)
    }

    private func run(_ alert: NSAlert, in webView: WKWebView, completion: @escaping (NSApplication.ModalResponse) -> Void) {
        if let window = webView.window, window.isVisible {
            alert.beginSheetModal(for: window, completionHandler: completion)
        } else {
            completion(alert.runModal())
        }
    }

    private func presentAlert(title: String, text: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.addButton(withTitle: "확인")
        run(alert, in: webView) { _ in }
    }
}

/// Shown over the web view when Control does not answer, or answers that it lives at another address.
struct ConnectionOverlay: View {
    @ObservedObject var issue: ConnectionIssue
    let retry: () -> Void
    let apply: () -> Void
    let settings: () -> Void

    var body: some View {
        ZStack {
            Rectangle().fill(.background)
            VStack(spacing: 14) {
                Image(systemName: icon).font(.system(size: 44)).foregroundStyle(.secondary)
                Text(title).font(.title2.bold())
                Text(message).multilineTextAlignment(.center).foregroundStyle(.secondary).frame(maxWidth: 520)
                if issue.kind == .hostMismatch {
                    HStack {
                        TextField("https://agent.example.com", text: $issue.draftURL).textFieldStyle(.roundedBorder).frame(width: 320).onSubmit(apply)
                        Button("이 주소로 연결", action: apply).keyboardShortcut(.defaultAction)
                    }
                    if !issue.error.isEmpty { Text(issue.error).foregroundStyle(.red).font(.callout) }
                }
                HStack {
                    Button("다시 시도", action: retry)
                    Button("설정…", action: settings)
                }
            }
            .padding(40)
        }
    }

    private var icon: String { issue.kind == .hostMismatch ? "link.badge.plus" : "bolt.horizontal.circle" }
    private var title: String { issue.kind == .hostMismatch ? "Control 주소를 알려 주세요" : "Control에 연결하지 못했습니다" }
    private var message: String {
        switch issue.kind {
        case .hostMismatch:
            return "이 Control은 공개 주소(예: https://agent.example.com)로 설정되어 있어서 로컬 주소로는 로그인할 수 없습니다. AgentOS 웹을 여는 주소를 입력하세요."
        case .unreachable(let text):
            return text + "\nControl이 실행 중인지, 설정의 주소가 맞는지 확인하세요."
        case .none:
            return ""
        }
    }
}
