import AppKit
import DesktopCore
import SwiftUI

/// One quick message to the main agent (menu bar popover and launcher share it): a new conversation through the web API,
/// then the run's state and final answer, read from the conversation every two seconds.
@MainActor
final class QuickChatModel: ObservableObject {
    enum Phase: Equatable {
        case idle
        case sending
        case running(String)
        case finished(state: String, text: String)
        case failed(String)
    }

    @Published var text = ""
    @Published private(set) var phase: Phase = .idle
    @Published private(set) var sessionId: String?
    @Published private(set) var lastPrompt = ""
    private let model: AppModel
    private var poll: Task<Void, Never>?

    init(model: AppModel) { self.model = model }

    var busy: Bool { phase == .sending }

    /// Sends `text` (or the given message). `then` runs with the new conversation once Control accepted it.
    func send(_ message: String? = nil, then: ((String) -> Void)? = nil) {
        guard !busy, let message = AgentAPI.validMessage(message ?? text) else { return }
        poll?.cancel()
        phase = .sending
        lastPrompt = message
        Task {
            do {
                let (sessionId, accepted) = try await model.client.send(message)
                self.sessionId = sessionId
                text = ""
                phase = .running(AgentAPI.runStateLabel(accepted.state))
                then?(sessionId)
                follow(sessionId: sessionId, runId: accepted.runId)
                model.refreshStatus()
            } catch let error as AgentAPIError {
                phase = .failed(error.message)
            } catch {
                phase = .failed(error.localizedDescription)
            }
        }
    }

    private func follow(sessionId: String, runId: String) {
        poll = Task {
            let deadline = Date().addingTimeInterval(15 * 60)
            while !Task.isCancelled && Date() < deadline {
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled else { return }
                guard let progress = try? await model.client.progress(sessionId: sessionId, runId: runId) else { continue }
                if progress.finished {
                    let text = progress.finalText ?? progress.errorMessage ?? ""
                    phase = .finished(state: AgentAPI.runStateLabel(progress.state), text: String(text.prefix(8000)))
                    model.refreshStatus()
                    return
                }
                phase = .running(AgentAPI.runStateLabel(progress.state))
            }
        }
    }

    func reset() {
        poll?.cancel()
        phase = .idle
        sessionId = nil
        lastPrompt = ""
    }
}

/// The menu bar popover: agent status, waiting questions, a quick message and the shell's main actions.
struct QuickChatView: View {
    @ObservedObject var chat: QuickChatModel
    @ObservedObject var model: AppModel
    let openMain: () -> Void
    let openSession: (String?) -> Void
    let openSettings: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: statusIcon).foregroundStyle(statusColor)
                VStack(alignment: .leading, spacing: 1) {
                    Text("AgentOS").font(.headline)
                    Text(model.status.line).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button { model.refreshStatus() } label: { Image(systemName: "arrow.clockwise") }.buttonStyle(.borderless).help("상태 새로 고침")
            }

            if case .ok(let status) = model.status, !status.questions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("답을 기다리는 질문").font(.caption.bold()).foregroundStyle(.secondary)
                    ForEach(Array(status.questions.prefix(3).enumerated()), id: \.offset) { _, item in
                        Button { openSession(item.sessionId) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title).font(.callout.bold()).lineLimit(1)
                                Text(item.question).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }.frame(maxWidth: .infinity, alignment: .leading)
                        }.buttonStyle(.plain)
                    }
                }
                .padding(8).background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
            }

            HStack(alignment: .bottom, spacing: 6) {
                TextField("에이전트에게 메시지…", text: $chat.text, axis: .vertical)
                    .textFieldStyle(.roundedBorder).lineLimit(1...6).focused($focused)
                    .onSubmit { chat.send() }
                    .disabled(chat.busy)
                Button { chat.send() } label: { Image(systemName: "paperplane.fill") }
                    .disabled(chat.busy || AgentAPI.validMessage(chat.text) == nil)
                    .help("보내기 (↩, 줄바꿈은 ⌥↩)")
            }

            phaseView

            Divider()
            HStack {
                Button("AgentOS 열기", action: openMain)
                Spacer()
                Button { openSettings() } label: { Image(systemName: "gearshape") }.buttonStyle(.borderless).help("설정")
                Button { NSApp.terminate(nil) } label: { Image(systemName: "power") }.buttonStyle(.borderless).help("AgentOS 종료")
            }
        }
        .padding(14)
        .frame(width: 360)
        .onAppear { focused = true }
    }

    @ViewBuilder private var phaseView: some View {
        switch chat.phase {
        case .idle:
            Text("새 대화로 보냅니다. 답은 여기와 에이전트 채팅에 표시됩니다.").font(.caption).foregroundStyle(.secondary)
        case .sending:
            HStack { ProgressView().controlSize(.small); Text("보내는 중…").font(.caption) }
        case .running(let state):
            VStack(alignment: .leading, spacing: 4) {
                Text(chat.lastPrompt).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                HStack { ProgressView().controlSize(.small); Text(state).font(.caption); Spacer(); openChatButton }
            }
        case .finished(let state, let text):
            VStack(alignment: .leading, spacing: 6) {
                Text(chat.lastPrompt).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                ScrollView {
                    Text(text.isEmpty ? "(답이 비어 있습니다)" : text).textSelection(.enabled).font(.callout).frame(maxWidth: .infinity, alignment: .leading)
                }.frame(maxHeight: 220)
                HStack { Text(state).font(.caption).foregroundStyle(.secondary); Spacer(); Button("지우기") { chat.reset() }.buttonStyle(.borderless); openChatButton }
            }
        case .failed(let message):
            Text(message).font(.caption).foregroundStyle(.red)
        }
    }

    private var openChatButton: some View {
        Button("채팅에서 열기") { openSession(chat.sessionId) }.buttonStyle(.borderless).disabled(chat.sessionId == nil)
    }

    private var statusIcon: String {
        switch model.status {
        case .ok(let status): return status.working ? "sparkles" : "sparkle"
        case .signedOut, .hostMismatch: return "person.crop.circle.badge.exclamationmark"
        case .unreachable: return "bolt.horizontal.circle"
        default: return "sparkle"
        }
    }

    private var statusColor: Color {
        switch model.status {
        case .ok(let status): return status.working ? .accentColor : .secondary
        case .signedOut, .hostMismatch, .unreachable: return .orange
        default: return .secondary
        }
    }
}
