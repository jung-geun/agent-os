import Foundation

/// The user script the shell adds to the top document of the Control origin at document start.
///
/// It only *uses* the bridge (the same three messages any page could send) and marks the page as running in the shell:
/// - `window.agentosNative` = {version, platform} so apps/web/src/native-bridge.ts can tell it is inside the app.
/// - A `Notification` stand-in, because WKWebView has no Web Notifications for apps: the web's existing notification code
///   (permission check, `new Notification(…)`, `onclick`) then reaches Notification Center unchanged. Service-worker
///   notifications are refused so that code falls back to `new Notification`.
/// - `__agentosNativeClick(tag)`, which the shell calls when the owner clicks a notification: it runs that notification's
///   `onclick`, or dispatches `agentos-native:open-session` with its conversation.
public enum BridgeScript {
    public enum Permission: String, Sendable { case granted, denied, `default` }

    public static func source(origin: String, permission: Permission, version: String) -> String {
        let quotedOrigin = jsonString(origin)
        let quotedPermission = jsonString(permission.rawValue)
        let quotedVersion = jsonString(version)
        return """
        (() => {
         'use strict';
         if (window.top !== window || location.origin !== \(quotedOrigin)) return;
         const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.agentos;
         if (!handler) return;
         const post = message => { try { handler.postMessage(Object.assign({v: 1}, message)); return true; } catch { return false; } };
         Object.defineProperty(window, 'agentosNative', {value: Object.freeze({version: \(quotedVersion), platform: 'macos', bridge: 1}), configurable: false, enumerable: false, writable: false});
         let permission = \(quotedPermission);
         // The shell updates the permission once the owner answers macOS's prompt (the page is not held back for it).
         // A page that calls this only changes what its own Notification stand-in reports: the shell still checks its setting
         // and macOS its permission before anything is shown.
         Object.defineProperty(window, '__agentosNativePermission', {value: next => { if (next === 'granted' || next === 'denied' || next === 'default') permission = next; return permission; }, configurable: false, enumerable: false, writable: false});
         const live = new Map();
         const tagPattern = /^[A-Za-z0-9:._-]{1,128}$/, uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
         const clip = (value, max) => String(value == null ? '' : value).slice(0, max);
         class NativeNotification extends EventTarget {
          constructor(title, options) {
           super();
           const opts = options || {};
           this.title = clip(title, 200).trim() || 'AgentOS';
           this.body = clip(opts.body, 1000);
           this.tag = typeof opts.tag === 'string' && tagPattern.test(opts.tag) ? opts.tag : 'web:' + Math.random().toString(36).slice(2, 12);
           this.data = opts.data === undefined ? null : opts.data;
           this.icon = '';
           this.onclick = null; this.onshow = null; this.onerror = null; this.onclose = null;
           const sessionId = this.data && typeof this.data.sessionId === 'string' && uuid.test(this.data.sessionId) ? this.data.sessionId : undefined;
           if (permission !== 'granted') { queueMicrotask(() => { this.dispatchEvent(new Event('error')); if (typeof this.onerror === 'function') this.onerror(new Event('error')); }); return; }
           live.delete(this.tag); live.set(this.tag, this);
           while (live.size > 50) live.delete(live.keys().next().value);
           const message = {type: 'notify', title: this.title, body: this.body, tag: this.tag};
           if (sessionId) message.sessionId = sessionId;
           post(message);
           queueMicrotask(() => { this.dispatchEvent(new Event('show')); if (typeof this.onshow === 'function') this.onshow(new Event('show')); });
          }
          close() { live.delete(this.tag); }
          static get permission() { return permission; }
          static get maxActions() { return 0; }
          static requestPermission(callback) { const result = Promise.resolve(permission); if (typeof callback === 'function') result.then(callback); return result; }
         }
         Object.defineProperty(window, 'Notification', {value: NativeNotification, configurable: true, writable: true});
         if (window.ServiceWorkerRegistration && window.ServiceWorkerRegistration.prototype) {
          window.ServiceWorkerRegistration.prototype.showNotification = function () { return Promise.reject(new TypeError('AgentOS app: notifications go through window.Notification')); };
         }
         Object.defineProperty(window, '__agentosNativeClick', {value: tag => {
          const note = typeof tag === 'string' ? live.get(tag) : undefined;
          if (note) {
           const event = new Event('click', {cancelable: true});
           note.dispatchEvent(event);
           if (typeof note.onclick === 'function') { note.onclick(event); return true; }
           const sessionId = note.data && typeof note.data.sessionId === 'string' ? note.data.sessionId : null;
           if (sessionId) window.dispatchEvent(new CustomEvent('agentos-native:open-session', {detail: {sessionId}}));
           return true;
          }
          window.dispatchEvent(new CustomEvent('agentos-native:notification-click', {detail: {tag: typeof tag === 'string' ? tag : null}}));
          return false;
         }, configurable: false, enumerable: false, writable: false});
        })();
        """
    }

    /// The JavaScript the shell runs to open one conversation in the web desktop.
    /// `agentos-native:open-session` is the shell's own event (native-bridge.ts); `agent-os:agent-chat-open` is the event the
    /// open agent chat already follows (agent-chat-open.ts).
    public static func openSession(_ sessionId: String) -> String? {
        guard UUID(uuidString: sessionId) != nil else { return nil }
        let quoted = jsonString(sessionId.lowercased())
        return "window.dispatchEvent(new CustomEvent('agentos-native:open-session',{detail:{sessionId:\(quoted)}}));window.dispatchEvent(new CustomEvent('agent-os:agent-chat-open',{detail:\(quoted)}));true"
    }

    /// The JavaScript that tells an already loaded page the new notification permission.
    public static func setPermission(_ permission: Permission) -> String {
        "typeof window.__agentosNativePermission==='function'&&window.__agentosNativePermission(\(jsonString(permission.rawValue)))"
    }

    public static func click(tag: String) -> String? {
        guard tag.range(of: BridgeLimits.tagPattern, options: .regularExpression) != nil else { return nil }
        return "typeof window.__agentosNativeClick==='function'&&window.__agentosNativeClick(\(jsonString(tag)))"
    }

    static func jsonString(_ value: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes])) ?? Data("\"\"".utf8)
        // U+2028/2029 are valid JSON but end a line in older JavaScript parsers.
        return String(decoding: data, as: UTF8.self).replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
}
