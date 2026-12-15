import Foundation

/// What the launcher offers for the current text: send it to the agent, or open a matching web desktop application.
public enum LauncherAction: Equatable, Sendable {
    case send(String)
    case open(WebAppLink)

    /// "메모 정리해줘" → [send]; "vault" → [send, open Agent Vault]; "/vault" → [open Agent Vault, send] (a leading slash asks for an app).
    public static func actions(for text: String) -> [LauncherAction] {
        var actions: [LauncherAction] = []
        if let message = AgentAPI.validMessage(text) { actions.append(.send(message)) }
        let query = text.trimmingCharacters(in: .whitespaces)
        let wantsApp = query.hasPrefix("/")
        let apps = LauncherCatalog.matches(wantsApp ? String(query.dropFirst()) : query).map { LauncherAction.open($0) }
        return wantsApp ? apps + actions : actions + apps
    }
}
