import AppKit
import DesktopCore
import ServiceManagement
import SwiftUI

/// Login item through SMAppService (macOS 13+): the app itself, no helper.
enum LoginItem {
    static var status: SMAppService.Status { SMAppService.mainApp.status }
    static var enabled: Bool { status == .enabled }

    static var statusText: String {
        switch status {
        case .enabled: return "켜짐"
        case .requiresApproval: return "시스템 설정 › 일반 › 로그인 항목에서 허용이 필요합니다"
        case .notFound: return "꺼짐"
        case .notRegistered: return "꺼짐"
        @unknown default: return "알 수 없음"
        }
    }

    static func set(_ on: Bool) throws {
        if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
    }
}

@MainActor
final class SettingsViewModel: ObservableObject {
    let model: AppModel
    @Published var draftURL: String
    @Published var addressMessage = ""
    @Published var addressOK = true
    @Published var checking = false
    @Published var loginEnabled = LoginItem.enabled
    @Published var loginText = LoginItem.statusText
    @Published var hotKeyFailed = false
    @Published var notificationText = ""
    var addressApplied: () -> Void = {}
    var hotKeyApply: (HotKeyChoice) -> Bool = { _ in true }

    init(model: AppModel) {
        self.model = model
        draftURL = model.settings.controlURL
    }

    func refresh() {
        draftURL = model.settings.controlURL
        loginEnabled = LoginItem.enabled
        loginText = LoginItem.statusText
        Task {
            let permission = await model.notifications.currentPermission()
            notificationText = model.notifications.available
                ? (permission == .granted ? "허용됨" : permission == .denied ? "꺼짐 — 시스템 설정 › 알림에서 켤 수 있습니다" : "아직 묻지 않음")
                : ".app으로 실행할 때만 쓸 수 있습니다"
        }
    }

    func applyAddress() {
        if let error = model.update({ $0.controlURL = draftURL }) {
            addressOK = false
            addressMessage = error.message
            return
        }
        draftURL = model.settings.controlURL
        addressOK = true
        addressMessage = "저장했습니다. 웹 화면을 새 주소로 엽니다."
        addressApplied()
    }

    func checkAddress() {
        let address: ControlAddress
        switch ControlAddress.parse(draftURL) {
        case .success(let parsed): address = parsed
        case .failure(let error):
            addressOK = false
            addressMessage = error.message
            return
        }
        checking = true
        let client = AgentClient(address: address)
        Task {
            let problem = await client.probe()
            checking = false
            addressOK = problem == nil
            addressMessage = problem.map(\.message) ?? "연결됐습니다. Control이 이 주소에서 응답합니다."
        }
    }

    func setLogin(_ on: Bool) {
        do {
            try LoginItem.set(on)
            loginText = LoginItem.statusText
        } catch {
            loginText = "바꾸지 못했습니다: " + error.localizedDescription
        }
        loginEnabled = LoginItem.enabled
    }

    func setHotKey(_ choice: HotKeyChoice) {
        model.update { $0.hotKey = choice }
        hotKeyFailed = !hotKeyApply(choice)
    }
}

struct SettingsView: View {
    @ObservedObject var vm: SettingsViewModel
    @ObservedObject var model: AppModel

    var body: some View {
        Form {
            Section("연결") {
                TextField("Control 주소", text: $vm.draftURL, prompt: Text(ControlAddress.defaultString))
                    .onSubmit { vm.applyAddress() }
                HStack {
                    Button("적용") { vm.applyAddress() }.disabled(vm.draftURL == model.settings.controlURL)
                    Button("연결 확인") { vm.checkAddress() }
                    if vm.checking { ProgressView().controlSize(.small) }
                }
                if !vm.addressMessage.isEmpty {
                    Text(vm.addressMessage).font(.caption).foregroundStyle(vm.addressOK ? Color.secondary : Color.red)
                }
                Text("Control에 공개 주소(https)를 설정했다면 그 주소를 넣으세요. http는 이 Mac과 로컬 네트워크 주소만 쓸 수 있습니다. 로그인 세션은 WebKit 저장소에만 있고 이 설정에는 저장되지 않습니다.")
                    .font(.caption).foregroundStyle(.secondary)
            }

            Section("편의") {
                Toggle("로그인할 때 AgentOS 열기", isOn: Binding(get: { vm.loginEnabled }, set: { vm.setLogin($0) }))
                Text("상태: " + vm.loginText).font(.caption).foregroundStyle(.secondary)
                Picker("빠른 입력 단축키", selection: Binding(get: { model.settings.hotKey }, set: { vm.setHotKey($0) })) {
                    ForEach(HotKeyChoice.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                if vm.hotKeyFailed { Text("다른 앱이 이 단축키를 쓰고 있어 등록하지 못했습니다. 다른 조합을 고르세요.").font(.caption).foregroundStyle(.red) }
                Toggle("메뉴 막대에 아이콘 보기", isOn: Binding(get: { model.settings.showMenuBarIcon }, set: { value in model.update { $0.showMenuBarIcon = value } }))
                Toggle("에이전트 상태 확인(아이콘·Dock 배지, 20초마다)", isOn: Binding(get: { model.settings.statusPolling }, set: { value in model.update { $0.statusPolling = value } }))
                Toggle("macOS 알림 센터로 알림 받기", isOn: Binding(get: { model.settings.nativeNotifications }, set: { value in model.update { $0.nativeNotifications = value } }))
                HStack {
                    Text("알림 권한: " + vm.notificationText).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Button("알림 설정 열기") {
                        if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") { NSWorkspace.shared.open(url) }
                    }.controlSize(.small)
                }
            }

            Section("모양") {
                Picker("화면 모드", selection: Binding(get: { model.settings.appearance }, set: { value in model.update { $0.appearance = value } })) {
                    ForEach(AppearanceChoice.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            }

            Section("고급") {
                Toggle("웹 검사기 허용(개발용, Safari › 개발 메뉴)", isOn: Binding(get: { model.settings.allowWebInspector }, set: { value in model.update { $0.allowWebInspector = value } }))
                Text("AgentOS " + AppModel.version).font(.caption).foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .frame(width: 520)
        .frame(minHeight: 560)
        .onAppear { vm.refresh() }
    }
}

@MainActor
final class SettingsWindowController: NSWindowController {
    let vm: SettingsViewModel

    init(model: AppModel) {
        vm = SettingsViewModel(model: model)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 640), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "AgentOS 설정"
        window.isReleasedWhenClosed = false
        window.contentViewController = NSHostingController(rootView: SettingsView(vm: vm, model: model))
        window.setFrameAutosaveName("AgentOSSettingsWindow")
        super.init(window: window)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func present() {
        vm.refresh()
        if window?.isVisible != true { window?.center() }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }
}
