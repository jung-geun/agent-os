import DesktopCore
import Foundation
import WebKit

/// Talks to the Control web API with the owner's web session: the cookie comes from WebKit's default data store at request time
/// and is never written anywhere; the session is ephemeral (no cookie jar, no cache) and refuses redirects.
@MainActor
final class AgentClient {
    var address: ControlAddress
    private let session: URLSession

    init(address: ControlAddress) {
        self.address = address
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 40
        session = URLSession(configuration: configuration, delegate: RedirectRefuser(), delegateQueue: nil)
    }

    private var api: AgentAPI { AgentAPI(base: address) }

    private func cookieHeader() async -> String? {
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return CookieMatch.header(for: cookies, url: address.origin)
    }

    func call(_ path: String, method: String = "GET", json: [String: Any]? = nil, csrf: String? = nil) async throws -> Data {
        let request = try api.request(path, method: method, json: json, cookieHeader: await cookieHeader(), csrf: csrf)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw AgentAPIError.unreachable(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse, data.count <= AgentAPI.maxResponseBytes else { throw AgentAPIError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else { throw AgentAPI.failure(status: http.statusCode, body: data) }
        return data
    }

    /// nil when Control answers on this address; otherwise why not (wrong host, unreachable…).
    func probe() async -> AgentAPIError? {
        do {
            _ = try await call("/api/owner/status")
            return nil
        } catch let error as AgentAPIError {
            return error
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }

    private func csrfToken() async throws -> String? {
        let data = try await call("/api/owner/session")
        guard let token = AgentAPI.parseCSRF(data) else { throw AgentAPIError.invalidResponse }
        return token
    }

    /// JavaScript's getTimezoneOffset(): minutes from local time to UTC.
    private var tzOffset: Int { -TimeZone.current.secondsFromGMT() / 60 }

    func status() async throws -> AgentStatus {
        let dashboard = try await call("/api/native-agent/dashboard?background=1&tzOffset=" + String(tzOffset))
        let approvals = try? await call("/api/mcp/approvals")
        guard let status = AgentStatus.parse(dashboard: dashboard, approvals: approvals) else { throw AgentAPIError.invalidResponse }
        return status
    }

    /// A new conversation with one message, like the web chat's first message: returns the conversation and the accepted run.
    func send(_ message: String) async throws -> (sessionId: String, accepted: AgentAPI.Accepted) {
        let csrf = try await csrfToken()
        let created = try await call("/api/native-agent/sessions", method: "POST", json: ["title": AgentAPI.sessionTitle(for: message)], csrf: csrf)
        guard let sessionId = AgentAPI.parseSessionId(created) else { throw AgentAPIError.invalidResponse }
        let path = "/api/native-agent/sessions/" + sessionId + "/messages"
        let answer = try await call(path, method: "POST", json: ["message": message, "idempotencyKey": UUID().uuidString.lowercased()], csrf: csrf)
        guard let accepted = AgentAPI.parseAccepted(answer) else { throw AgentAPIError.invalidResponse }
        return (sessionId, accepted)
    }

    func progress(sessionId: String, runId: String) async throws -> AgentAPI.RunProgress? {
        guard UUID(uuidString: sessionId) != nil else { throw AgentAPIError.invalidPath }
        let detail = try await call("/api/native-agent/sessions/" + sessionId)
        return AgentAPI.parseRun(detail: detail, runId: runId)
    }
}

private final class RedirectRefuser: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
