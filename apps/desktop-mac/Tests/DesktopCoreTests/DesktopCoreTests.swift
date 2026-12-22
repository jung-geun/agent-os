import Foundation
import Testing
@testable import DesktopCore

private func address(_ raw: String) -> ControlAddress { try! ControlAddress.parse(raw).get() }

@Suite("Control 주소")
struct ControlAddressTests {
    @Test func normalizesToOrigin() throws {
        #expect(address("http://127.0.0.1:4310").originString == "http://127.0.0.1:4310")
        #expect(address(" https://Agent.Example.com/task-console?x=1#y ").originString == "https://agent.example.com")
        #expect(address("https://agent.example.com:443").originString == "https://agent.example.com")
        #expect(address("localhost:4310").originString == "http://localhost:4310")
        #expect(address("agent.example.com").originString == "https://agent.example.com")
        #expect(address("192.168.0.7:4310").originString == "http://192.168.0.7:4310")
        #expect(address("http://[::1]:4310").originString == "http://[::1]:4310")
    }

    @Test func refusesUnsafeAddresses() {
        #expect(ControlAddress.parse("") == .failure(.empty))
        #expect(ControlAddress.parse("ftp://example.com") == .failure(.unsupportedScheme))
        #expect(ControlAddress.parse("javascript:alert(1)") == .failure(.unsupportedScheme))
        #expect(ControlAddress.parse("mailto:a@example.com") == .failure(.unsupportedScheme))
        #expect(ControlAddress.parse("https://user:pw@example.com") == .failure(.credentials))
        #expect(ControlAddress.parse("http://agent.example.com") == .failure(.insecureRemote))
        #expect(ControlAddress.parse("http://8.8.8.8:4310") == .failure(.insecureRemote))
        #expect(ControlAddress.parse("https://exa mple.com") == .failure(.invalid))
        #expect(ControlAddress.parse("https://") == .failure(.invalid))
    }

    @Test func comparesOrigins() {
        let base = address("https://agent.example.com")
        #expect(base.isSameOrigin(URL(string: "https://agent.example.com/vault")!))
        #expect(base.isSameOrigin(URL(string: "https://AGENT.example.com:443/")!))
        #expect(!base.isSameOrigin(URL(string: "http://agent.example.com/")!))
        #expect(!base.isSameOrigin(URL(string: "https://agent.example.com:8443/")!))
        #expect(!base.isSameOrigin(URL(string: "https://agent.example.com.evil.test/")!))
        #expect(base.matches(securityProtocol: "https", host: "agent.example.com", port: 0))
        #expect(!base.matches(securityProtocol: "https", host: "evil.test", port: 0))
        #expect(base.url(path: "/task-console")?.absoluteString == "https://agent.example.com/task-console")
        #expect(base.url(path: "//evil.test/x") == nil)
        #expect(base.url(path: "relative") == nil)
    }
}

@Suite("탐색 허용 규칙")
struct NavigationPolicyTests {
    let base = address("http://127.0.0.1:4310")

    @Test func sameOriginStays() {
        #expect(NavigationPolicy.decide(url: URL(string: "http://127.0.0.1:4310/vault"), isMainFrame: true, base: base) == .allow)
        #expect(NavigationPolicy.decide(url: URL(string: "about:blank"), isMainFrame: true, base: base) == .allow)
        #expect(NavigationPolicy.decide(url: URL(string: "blob:http://127.0.0.1:4310/0b3c"), isMainFrame: true, base: base) == .allow)
    }

    @Test func externalSitesGoToTheBrowser() {
        let url = URL(string: "https://docs.example.com/guide")!
        #expect(NavigationPolicy.decide(url: url, isMainFrame: true, base: base) == .openExternally(url))
        #expect(NavigationPolicy.decide(url: url, isMainFrame: false, base: base) == .allow)
        #expect(NavigationPolicy.decideNewWindow(url: url, base: base) == .openExternally(url))
        #expect(NavigationPolicy.decideNewWindow(url: URL(string: "http://127.0.0.1:4310/tasks/1"), base: base) == .allow)
    }

    @Test func otherSchemesAreRefused() {
        for raw in ["file:///etc/passwd", "javascript:alert(1)", "agentos://x", "data:text/html,hi", "blob:https://evil.test/1", "about:config"] {
            #expect(NavigationPolicy.decide(url: URL(string: raw), isMainFrame: true, base: base) == .deny, "\(raw)")
        }
        #expect(NavigationPolicy.decide(url: URL(string: "https://user:pw@evil.test/"), isMainFrame: true, base: base) == .deny)
        #expect(NavigationPolicy.decide(url: nil, isMainFrame: true, base: base) == .deny)
        #expect(NavigationPolicy.decideNewWindow(url: URL(string: "file:///tmp/x"), base: base) == .deny)
    }

    @Test func externalLinkValidation() {
        #expect(ExternalLink.validate("https://example.com/a?b=c") != nil)
        #expect(ExternalLink.validate("http://example.com") != nil)
        #expect(ExternalLink.validate("mailto:a@example.com") == nil)
        #expect(ExternalLink.validate("https://") == nil)
        #expect(ExternalLink.validate("https://a:b@example.com") == nil)
        #expect(ExternalLink.validate("https://example.com/" + String(repeating: "a", count: 3000)) == nil)
    }

    @Test func rememberedPathIsPathOnly() {
        #expect(RememberedPath.from(url: URL(string: "http://127.0.0.1:4310/vault?token=secret#x"), base: base) == "/vault")
        #expect(RememberedPath.from(url: URL(string: "https://evil.test/vault"), base: base) == nil)
        #expect(RememberedPath.sanitize("/sign-in") == nil)
        #expect(RememberedPath.sanitize("/api/owner/session") == nil)
        #expect(RememberedPath.sanitize("/consent") == nil)
        #expect(RememberedPath.sanitize("//evil.test") == nil)
        #expect(RememberedPath.sanitize("/a/../b") == nil)
        #expect(RememberedPath.sanitize("/task-console") == "/task-console")
        #expect(RememberedPath.sanitize("/") == "/")
    }
}

@Suite("설정 저장")
struct SettingsStoreTests {
    private func scratch() -> UserDefaults {
        let name = "agentos.desktop.tests." + UUID().uuidString
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func defaultsBeforeAnythingIsStored() {
        let settings = SettingsStore(defaults: scratch()).load()
        #expect(settings.controlURL == ControlAddress.defaultString)
        #expect(settings.hotKey == .optionSpace)
        #expect(settings.showMenuBarIcon && settings.statusPolling && settings.nativeNotifications)
        #expect(!settings.allowWebInspector && !settings.wasFullScreen)
        #expect(settings.appearance == .system)
        #expect(settings.lastPath == nil)
    }

    @Test func presetAddressFromTheBuild() {
        #expect(SettingsStore(defaults: scratch(), fallbackURL: "https://agent.example.com/").load().controlURL == "https://agent.example.com")
        #expect(SettingsStore(defaults: scratch(), fallbackURL: "not a url").load().controlURL == ControlAddress.defaultString)
    }

    @Test func roundTrip() throws {
        let defaults = scratch()
        let store = SettingsStore(defaults: defaults)
        var settings = store.load()
        settings.controlURL = "https://Agent.Example.com/x"
        settings.hotKey = .commandShiftSpace
        settings.showMenuBarIcon = false
        settings.statusPolling = false
        settings.nativeNotifications = false
        settings.appearance = .dark
        settings.allowWebInspector = true
        settings.lastPath = "/vault"
        settings.wasFullScreen = true
        let saved = try store.save(settings).get()
        #expect(saved.controlURL == "https://agent.example.com")
        let loaded = SettingsStore(defaults: defaults).load()
        #expect(loaded == saved)
    }

    @Test func invalidAddressIsNotStored() {
        let defaults = scratch()
        let store = SettingsStore(defaults: defaults)
        var settings = store.load()
        settings.controlURL = "http://public.example.com"
        #expect(store.save(settings) == .failure(.insecureRemote))
        #expect(store.load().controlURL == ControlAddress.defaultString)
    }

    @Test func tamperedValuesFallBack() {
        let defaults = scratch()
        defaults.set("ftp://x", forKey: "agentos.controlURL")
        defaults.set("hyperKey", forKey: "agentos.hotKey")
        defaults.set("//evil.test", forKey: "agentos.lastPath")
        let settings = SettingsStore(defaults: defaults).load()
        #expect(settings.controlURL == ControlAddress.defaultString)
        #expect(settings.hotKey == .optionSpace)
        #expect(settings.lastPath == nil)
    }

    @Test func pathAndFullScreenUpdates() {
        let defaults = scratch()
        let store = SettingsStore(defaults: defaults)
        store.rememberPath("/tasks/abc")
        store.rememberPath("/sign-in")
        store.rememberFullScreen(true)
        #expect(store.load().lastPath == "/tasks/abc")
        #expect(store.load().wasFullScreen)
        store.forgetPath()
        #expect(store.load().lastPath == nil)
    }

    @Test func nothingSecretIsStored() throws {
        let defaults = scratch()
        let store = SettingsStore(defaults: defaults)
        var settings = store.load()
        settings.lastPath = "/vault"
        _ = try store.save(settings).get()
        let keys = defaults.dictionaryRepresentation().keys.filter { $0.hasPrefix("agentos.") }
        #expect(keys.allSatisfy { !$0.lowercased().contains("cookie") && !$0.lowercased().contains("token") && !$0.lowercased().contains("password") })
    }
}

@Suite("브리지 메시지 검증")
struct BridgeMessageTests {
    @Test func notify() {
        let parsed = BridgeMessage.parse(["v": 1, "type": "notify", "title": " 질문 대기 · 배포 ", "body": "확인\u{202E}해 주세요\u{0007}", "tag": "ask:1f0c", "sessionId": "9B2E3C4D-1111-4222-8333-944455556666"])
        #expect(parsed == .success(.notify(title: "질문 대기 · 배포", body: "확인해 주세요", tag: "ask:1f0c", sessionId: "9b2e3c4d-1111-4222-8333-944455556666")))
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": "완료"]) == .success(.notify(title: "완료", body: "", tag: nil, sessionId: nil)))
    }

    @Test func notifyLimits() {
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": ""]) == .failure(.invalidField("title")))
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": "\u{0001}  "]) == .failure(.invalidField("title")))
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": String(repeating: "a", count: 201)]) == .failure(.invalidField("title")))
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": "a", "body": String(repeating: "b", count: 1001)]) == .failure(.invalidField("body")))
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": "a", "tag": "has space"]) == .failure(.invalidField("tag")))
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": "a", "sessionId": "../x"]) == .failure(.invalidField("sessionId")))
        #expect(BridgeMessage.parse(["v": 1, "type": "notify", "title": 5]) == .failure(.invalidField("title")))
    }

    @Test func badge() {
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": 3]) == .success(.badge(3)))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": 0]) == .success(.badge(0)))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": NSNumber(value: 4.0)]) == .success(.badge(4)))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": -1]) == .failure(.invalidField("count")))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": 2.5]) == .failure(.invalidField("count")))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": true]) == .failure(.invalidField("count")))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": "3"]) == .failure(.invalidField("count")))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": 100_000]) == .failure(.invalidField("count")))
    }

    @Test func openExternal() {
        #expect(BridgeMessage.parse(["v": 1, "type": "openExternal", "url": "https://example.com/a"]) == .success(.openExternal(URL(string: "https://example.com/a")!)))
        for raw in ["file:///etc/hosts", "javascript:alert(1)", "x-apple.systempreferences:foo", "https://a:b@example.com", "", "ssh://host"] {
            #expect(BridgeMessage.parse(["v": 1, "type": "openExternal", "url": raw]) == .failure(.invalidField("url")), "\(raw)")
        }
    }

    @Test func envelope() {
        #expect(BridgeMessage.parse("notify") == .failure(.notObject))
        #expect(BridgeMessage.parse(["type": "badge", "count": 1]) == .failure(.badVersion))
        #expect(BridgeMessage.parse(["v": 2, "type": "badge", "count": 1]) == .failure(.badVersion))
        #expect(BridgeMessage.parse(["v": true, "type": "badge", "count": 1]) == .failure(.badVersion))
        #expect(BridgeMessage.parse(["v": 1, "type": "exec", "command": "ls"]) == .failure(.unknownType))
        #expect(BridgeMessage.parse(["v": 1, "type": "badge", "count": 1, "extra": 1]) == .failure(.unexpectedKey("extra")))
    }

    @Test func gateAcceptsOnlyTheTopControlDocument() {
        let base = address("https://agent.example.com")
        #expect(BridgeGate.accepts(isMainFrame: true, securityProtocol: "https", host: "agent.example.com", port: 0, base: base))
        #expect(!BridgeGate.accepts(isMainFrame: false, securityProtocol: "https", host: "agent.example.com", port: 0, base: base))
        #expect(!BridgeGate.accepts(isMainFrame: true, securityProtocol: "https", host: "evil.test", port: 0, base: base))
        #expect(!BridgeGate.accepts(isMainFrame: true, securityProtocol: "http", host: "agent.example.com", port: 0, base: base))
        let local = address("http://127.0.0.1:4310")
        #expect(BridgeGate.accepts(isMainFrame: true, securityProtocol: "http", host: "127.0.0.1", port: 4310, base: local))
        #expect(!BridgeGate.accepts(isMainFrame: true, securityProtocol: "http", host: "127.0.0.1", port: 4311, base: local))
    }

    @Test func rateWindow() {
        var window = RateWindow(limit: 2, interval: 10)
        let start = Date(timeIntervalSince1970: 1000)
        let results = [0, 1, 2, 10.5].map { window.allow(now: start.addingTimeInterval($0)) }
        #expect(results == [true, true, false, true])
    }

    @Test func scriptEmbedsOnlyEscapedValues() {
        let source = BridgeScript.source(origin: "https://agent.example.com", permission: .granted, version: "0.1.0\"</script>")
        #expect(source.contains("location.origin !== \"https://agent.example.com\""))
        #expect(source.contains("let permission = \"granted\""))
        #expect(source.contains("__agentosNativePermission"))
        #expect(BridgeScript.setPermission(.denied).hasSuffix("window.__agentosNativePermission(\"denied\")"))
        #expect(source.contains(#"version: "0.1.0\"</script>""#))
        #expect(BridgeScript.openSession("not-a-uuid") == nil)
        #expect(BridgeScript.openSession("9B2E3C4D-1111-4222-8333-944455556666")?.contains("9b2e3c4d-1111-4222-8333-944455556666") == true)
        #expect(BridgeScript.click(tag: "ask:1") != nil)
        #expect(BridgeScript.click(tag: "x');alert(1);//") == nil)
    }
}

@Suite("Control API")
struct AgentAPITests {
    let api = AgentAPI(base: address("https://agent.example.com"))

    @Test func requestHeaders() throws {
        let request = try api.request("/api/native-agent/sessions", method: "POST", json: ["title": "t"], cookieHeader: "session=abc", csrf: "tok")
        #expect(request.url?.absoluteString == "https://agent.example.com/api/native-agent/sessions")
        #expect(request.value(forHTTPHeaderField: "Origin") == "https://agent.example.com")
        #expect(request.value(forHTTPHeaderField: "x-agent-os-csrf") == "tok")
        #expect(request.value(forHTTPHeaderField: "Cookie") == "session=abc")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(!request.httpShouldHandleCookies)
        let get = try api.request("/api/owner/session", cookieHeader: nil, csrf: "tok")
        #expect(get.value(forHTTPHeaderField: "x-agent-os-csrf") == nil)
    }

    @Test func refusesNonAPIPaths() {
        #expect(throws: AgentAPIError.invalidPath) { try api.request("/sign-in", cookieHeader: nil, csrf: nil) }
        #expect(throws: AgentAPIError.invalidPath) { try api.request("/api/../x", cookieHeader: nil, csrf: nil) }
        #expect(throws: AgentAPIError.invalidPath) { try api.request("//evil.test/api/x", cookieHeader: nil, csrf: nil) }
    }

    @Test func failures() {
        #expect(AgentAPI.failure(status: 403, body: Data(#"{"error":{"code":"forbidden","message":"Unexpected request host"}}"#.utf8)) == .hostMismatch)
        #expect(AgentAPI.failure(status: 401, body: Data()) == .signedOut)
        #expect(AgentAPI.failure(status: 409, body: Data(#"{"error":{"message":"busy"}}"#.utf8)) == .refused(409, "busy"))
    }

    @Test func parsers() {
        #expect(AgentAPI.parseCSRF(Data(#"{"principal":{},"csrfToken":"abc"}"#.utf8)) == .some("abc"))
        #expect(AgentAPI.parseCSRF(Data(#"{"csrfToken":null}"#.utf8)) == .some(nil))
        #expect(AgentAPI.parseCSRF(Data(#"{}"#.utf8)) == nil)
        let id = "9b2e3c4d-1111-4222-8333-944455556666"
        #expect(AgentAPI.parseSessionId(Data(#"{"id":"\#(id)","title":"x"}"#.utf8)) == id)
        #expect(AgentAPI.parseSessionId(Data(#"{"id":"x"}"#.utf8)) == nil)
        #expect(AgentAPI.parseAccepted(Data(#"{"runId":"\#(id)","state":"queued","position":0}"#.utf8)) == .init(runId: id, state: "queued", steered: false))
        let detail = Data(#"{"session":{},"runs":[{"id":"\#(id)","state":"succeeded","finalText":"끝","errorMessage":null}],"events":[],"lastSeq":3,"truncated":false}"#.utf8)
        let run = AgentAPI.parseRun(detail: detail, runId: id)
        #expect(run?.finished == true && run?.finalText == "끝")
        #expect(AgentAPI.parseRun(detail: detail, runId: UUID().uuidString) == nil)
        #expect(AgentAPI.sessionTitle(for: "  첫 줄\n둘째 줄") == "첫 줄")
        #expect(AgentAPI.sessionTitle(for: "\n\n") == "빠른 입력")
        #expect(AgentAPI.validMessage("   ") == nil)
        #expect(AgentAPI.validMessage(" 안녕 ") == "안녕")
    }

    @Test func status() throws {
        let runId = "11111111-2222-4333-8444-555555555555", session = "9b2e3c4d-1111-4222-8333-944455556666"
        let dashboard = Data(#"{"running":{"sessions":[{}],"subagents":[{},{}]},"questions":[{"runId":"\#(runId)","sessionId":"\#(session)","title":"배포","question":"진행할까요?"}],"today":{}}"#.utf8)
        let approvals = Data(#"{"items":[{"id":"a1","status":"pending","server":"notion","tool":"search","sessionId":""},{"id":"a2","status":"approved","server":"x","tool":"y"}],"recent":[]}"#.utf8)
        let status = try #require(AgentStatus.parse(dashboard: dashboard, approvals: approvals))
        #expect(status.running == 3 && status.working)
        #expect(status.questions.count == 1 && status.approvals == 1 && status.waiting == 2)
        #expect(status.notices.map(\.key) == ["ask:" + runId, "mcp:a1"])
        #expect(AgentStatus.newNotices(before: nil, after: status).isEmpty)
        let idle = try #require(AgentStatus.parse(dashboard: Data(#"{"running":{"sessions":[],"subagents":[]},"questions":[]}"#.utf8), approvals: nil))
        #expect(!idle.working && idle.waiting == 0 && idle.background == 0)
        let background = try #require(AgentStatus.parse(dashboard: Data(#"{"running":{"sessions":[],"subagents":[]},"background":2,"questions":[]}"#.utf8), approvals: nil))
        #expect(!background.working && background.background == 2)
        #expect(AgentStatus.newNotices(before: idle, after: status).map(\.key) == ["ask:" + runId, "mcp:a1"])
        #expect(AgentStatus.parse(dashboard: Data("[]".utf8), approvals: nil) == nil)
    }

    @Test func cookieMatching() {
        let url = URL(string: "https://agent.example.com/api/owner/session")!
        let future = Date().addingTimeInterval(3600), past = Date().addingTimeInterval(-10)
        #expect(CookieMatch.applies(domain: "agent.example.com", path: "/", secure: true, expires: future, to: url))
        #expect(CookieMatch.applies(domain: ".example.com", path: "/api", secure: false, expires: nil, to: url))
        #expect(!CookieMatch.applies(domain: "example.com", path: "/", secure: false, expires: nil, to: url))
        #expect(!CookieMatch.applies(domain: "other.com", path: "/", secure: false, expires: nil, to: url))
        #expect(!CookieMatch.applies(domain: "agent.example.com", path: "/", secure: false, expires: past, to: url))
        #expect(!CookieMatch.applies(domain: "agent.example.com", path: "/ap", secure: false, expires: nil, to: url))
        #expect(!CookieMatch.applies(domain: "agent.example.com", path: "/", secure: true, expires: nil, to: URL(string: "http://agent.example.com/api")!))
        #expect(CookieMatch.applies(domain: "127.0.0.1", path: "/", secure: true, expires: nil, to: URL(string: "http://127.0.0.1:4310/api")!))
    }
}

@Suite("런처")
struct LauncherTests {
    @Test func catalogSearch() {
        #expect(LauncherCatalog.matches("vault").map(\.path) == ["/vault"])
        #expect(LauncherCatalog.matches("채팅").first?.path == "/task-console")
        #expect(LauncherCatalog.matches("").isEmpty)
        #expect(LauncherCatalog.apps.allSatisfy { RememberedPath.sanitize($0.path) == $0.path })
    }

    @Test func actions() {
        #expect(LauncherAction.actions(for: "  ").isEmpty)
        #expect(LauncherAction.actions(for: "오늘 일정 정리해줘") == [.send("오늘 일정 정리해줘")])
        let vault = LauncherCatalog.apps.first { $0.path == "/vault" }!
        #expect(LauncherAction.actions(for: "vault") == [.send("vault"), .open(vault)])
        #expect(LauncherAction.actions(for: "/vault") == [.open(vault), .send("/vault")])
    }
}
