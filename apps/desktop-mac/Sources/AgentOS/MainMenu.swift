import AppKit
import DesktopCore

/// The menu bar of the app. The 편집 menu matters: without it ⌘C/⌘V/⌘A do not reach text fields of the web page.
@MainActor
enum MainMenu {
    struct Actions {
        let openSettings: () -> Void
        let showLauncher: () -> Void
        let openMain: () -> Void
        let openPath: (String) -> Void
    }

    static func build(main: MainWindowController, actions: Actions) -> NSMenu {
        let bar = NSMenu()

        let app = submenu(bar, "AgentOS")
        app.addItem(withTitle: "AgentOS에 관하여", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(ClosureMenuItem(title: "설정…", key: ",", action: actions.openSettings))
        app.addItem(.separator())
        let services = NSMenu()
        app.addItem(withTitle: "서비스", action: nil, keyEquivalent: "").submenu = services
        NSApp.servicesMenu = services
        app.addItem(.separator())
        app.addItem(withTitle: "AgentOS 가리기", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let others = app.addItem(withTitle: "기타 가리기", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        others.keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "모두 보기", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "AgentOS 종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = submenu(bar, "파일")
        file.addItem(ClosureMenuItem(title: "빠른 입력…", key: "k", modifiers: [.command, .shift], action: actions.showLauncher))
        file.addItem(item("기본 브라우저에서 열기", #selector(MainWindowController.openInBrowser(_:)), "o", [.command, .shift], main))
        file.addItem(.separator())
        file.addItem(withTitle: "창 닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        let edit = submenu(bar, "편집")
        edit.addItem(withTitle: "실행 취소", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "실행 복귀", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "오려두기", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "복사하기", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "붙여넣기", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "모두 선택", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let view = submenu(bar, "보기")
        view.addItem(item("새로 고침", #selector(MainWindowController.reloadPage(_:)), "r", [.command], main))
        view.addItem(.separator())
        view.addItem(item("실제 크기", #selector(MainWindowController.actualSize(_:)), "0", [.command], main))
        view.addItem(item("확대", #selector(MainWindowController.zoomIn(_:)), "+", [.command], main))
        view.addItem(item("축소", #selector(MainWindowController.zoomOut(_:)), "-", [.command], main))
        view.addItem(.separator())
        let full = view.addItem(withTitle: "전체 화면", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        full.keyEquivalentModifierMask = [.command, .control]

        let go = submenu(bar, "이동")
        go.addItem(item("뒤로", #selector(MainWindowController.goBack(_:)), "[", [.command], main))
        go.addItem(item("앞으로", #selector(MainWindowController.goForward(_:)), "]", [.command], main))
        go.addItem(item("바탕화면", #selector(MainWindowController.goHome(_:)), "h", [.command, .shift], main))
        go.addItem(.separator())
        for (index, app) in LauncherCatalog.apps.dropFirst().enumerated() {
            let key = index < 9 ? String(index + 1) : ""
            let entry = ClosureMenuItem(title: app.title, key: key, modifiers: [.command, .option], action: { actions.openPath(app.path) })
            entry.image = NSImage(systemSymbolName: app.symbol, accessibilityDescription: nil)
            go.addItem(entry)
        }

        let window = submenu(bar, "윈도우")
        window.addItem(withTitle: "최소화", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "확대/축소", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(.separator())
        window.addItem(ClosureMenuItem(title: "AgentOS 창 보기", key: "0", modifiers: [.command, .shift], action: actions.openMain))
        NSApp.windowsMenu = window
        return bar
    }

    private static func submenu(_ bar: NSMenu, _ title: String) -> NSMenu {
        let menu = NSMenu(title: title)
        let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        holder.submenu = menu
        bar.addItem(holder)
        return menu
    }

    private static func item(_ title: String, _ action: Selector, _ key: String, _ modifiers: NSEvent.ModifierFlags, _ target: AnyObject) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.target = target
        return item
    }
}
