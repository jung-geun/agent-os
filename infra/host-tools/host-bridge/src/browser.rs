//! Browser adapter: `browserAction` from `apps/host-bridge/src/daemon.ts`, speaking CDP directly instead of Playwright.
//!
//! Reproduced from Playwright: page lookup by CDP target id, `page.url()` as the main frame URL, the main-frame
//! navigation guard (`page.route('**/*')` becomes `Fetch.requestPaused`), `goto` until `DOMContentLoaded`, locator
//! `click`/`fill` actionability (strict, attached, visible, enabled, stable, hit target, editable) with retry backoff,
//! the post-input navigation barrier, dialog auto-dismissal and viewport PNG screenshots.
//!
//! Deviations: selectors are CSS only (plain or `css=`); other engines, `>>` chains and Playwright-only pseudo-classes
//! are refused with `invalid_input` before any effect. Shadow-DOM piercing runs the selector separately in each open
//! shadow root. Clicks are checked for the hit target before the mouse events, not intercepted while they run. The
//! guard also sees server redirect hops of main-frame navigations, which Playwright's route does not.
use std::collections::VecDeque;
use std::net::Shutdown;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::cdp::{Cdp, Fail, Incoming};
use crate::daemon::{lock, AppErr, Execution, Shared};
use crate::json::{quote, Json};
use crate::schema::{js_trim, url, Authorization, BridgeRecord, Invocation, ToolId};
use crate::ws;

const CLOSED: &str = "Target page, context or browser has been closed";
const RETRY_WAITS_MS: [u64; 5] = [0, 20, 100, 100, 500];
const WORLD: &str = "__agent_os_host_bridge__";
const MAX_QUEUED_EVENTS: usize = 1024;

/// Helpers evaluated in an isolated world (Playwright's utility world equivalent).
const PRELUDE: &str = r#"
const HTML = 'http://www.w3.org/1999/xhtml';
const ARIA_DISABLED = new Set(['application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem', 'scrollbar', 'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox', 'menu', 'menubar', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row', 'rowheader', 'searchbox', 'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox', 'toolbar', 'tree', 'treegrid', 'treeitem']);
const ARIA_READONLY = new Set(['checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup', 'slider', 'spinbutton', 'textbox', 'columnheader', 'rowheader', 'searchbox', 'switch', 'treegrid']);
const parentOrHost = (node) => node.parentElement || (node.parentNode && node.parentNode.nodeType === 11 ? node.parentNode.host : null);
const query = (selector) => {
  const found = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll(selector)) found.push(element);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.shadowRoot) visit(node.shadowRoot);
  };
  visit(document);
  return found;
};
const implicitRole = (element) => {
  switch (element.localName) {
    case 'a': case 'area': return element.hasAttribute('href') ? 'link' : null;
    case 'button': return 'button';
    case 'input': {
      const type = String(element.type || '').toLowerCase();
      if (type === 'hidden') return null;
      if (['button', 'image', 'reset', 'submit', 'file'].includes(type)) return 'button';
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return element.hasAttribute('list') ? 'combobox' : 'searchbox';
      return element.hasAttribute('list') ? 'combobox' : 'textbox';
    }
    case 'select': return element.multiple || element.size > 1 ? 'listbox' : 'combobox';
    case 'textarea': return 'textbox';
    case 'option': return 'option';
    case 'optgroup': case 'fieldset': case 'details': return 'group';
    case 'hr': return 'separator';
    case 'tr': return 'row';
    case 'th': return 'columnheader';
    case 'td': return 'cell';
    default: return null;
  }
};
const role = (element) => (element.getAttribute('role') || '').trim().split(/\s+/)[0] || implicitRole(element);
const nativelyDisabled = (element) => {
  if (element.namespaceURI !== HTML || !['button', 'input', 'select', 'textarea', 'option', 'optgroup'].includes(element.localName)) return false;
  if (element.hasAttribute('disabled')) return true;
  if (element.localName === 'option' && element.closest('optgroup[disabled]')) return true;
  const fieldset = element.closest('fieldset[disabled]');
  if (!fieldset) return false;
  const legend = fieldset.querySelector(':scope > legend');
  return !legend || !legend.contains(element);
};
const ariaDisabled = (element, ancestor) => {
  if (!element) return false;
  if (ancestor || ARIA_DISABLED.has(role(element) || '')) {
    const value = (element.getAttribute('aria-disabled') || '').toLowerCase();
    if (value === 'true') return true;
    if (value === 'false') return false;
    return ariaDisabled(parentOrHost(element), true);
  }
  return false;
};
const disabled = (element) => nativelyDisabled(element) || ariaDisabled(element, false);
const readonly = (element) => {
  if (element.namespaceURI === HTML && ['input', 'textarea', 'select'].includes(element.localName)) return element.hasAttribute('readonly');
  if (ARIA_READONLY.has(role(element) || '')) return element.getAttribute('aria-readonly') === 'true';
  if (element.isContentEditable) return false;
  return 'error';
};
const retarget = (node, behavior) => {
  let element = node.nodeType === 1 ? node : node.parentElement;
  if (!element) return null;
  if (behavior === 'none') return element;
  if (!element.matches('input, textarea, select') && !element.isContentEditable) element = element.closest('button, [role=button], [role=checkbox], [role=radio]') || element;
  if (behavior === 'follow-label' && !element.matches('a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]') && !element.isContentEditable) {
    const label = element.closest('label');
    if (label && label.control) element = label.control;
  }
  return element;
};
const visible = (element) => {
  const style = getComputedStyle(element);
  if (style.display === 'contents') {
    for (let child = element.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1 && visible(child)) return true;
      if (child.nodeType === 3) {
        const range = document.createRange();
        range.selectNodeContents(child);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return true;
      }
    }
    return false;
  }
  if (element.checkVisibility && !element.checkVisibility()) return false;
  if (style.visibility !== 'visible') return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const rectOf = (element) => { const rect = element.getBoundingClientRect(); return [rect.top, rect.left, rect.width, rect.height].join(); };
const stable = async (element) => { await nextFrame(); const before = rectOf(element); await nextFrame(); return element.isConnected && rectOf(element) === before; };
const resolveOne = (selector) => {
  const found = query(selector);
  if (found.length === 0) return { state: 'missing' };
  if (found.length > 1) return { state: 'strict', count: found.length };
  return { element: found[0] };
};
const clickTarget = async (selector) => {
  const resolved = resolveOne(selector);
  if (!resolved.element) return resolved;
  const element = resolved.element;
  if (!visible(element)) return { state: 'notvisible' };
  if (disabled(retarget(element, 'follow-label'))) return { state: 'notenabled' };
  if (!(await stable(element))) return { state: 'notstable' };
  if (element.scrollIntoViewIfNeeded) element.scrollIntoViewIfNeeded(true); else element.scrollIntoView({ block: 'center', inline: 'center' });
  let point = null;
  let rects = element.getClientRects();
  if (!rects.length && getComputedStyle(element).display === 'contents') { const range = document.createRange(); range.selectNodeContents(element); rects = range.getClientRects(); }
  for (const rect of rects) {
    const left = Math.max(rect.left, 0), top = Math.max(rect.top, 0), right = Math.min(rect.right, innerWidth), bottom = Math.min(rect.bottom, innerHeight);
    if (right > left && bottom > top && (right - left) * (bottom - top) > 0.99) { point = { x: (left + right) / 2, y: (top + bottom) / 2 }; break; }
  }
  if (!point) return { state: 'notinviewport' };
  let hit = document.elementFromPoint(point.x, point.y);
  while (hit && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  for (let node = hit; node; node = parentOrHost(node)) if (node === element) return { state: 'ok', x: point.x, y: point.y };
  return { state: 'intercepted' };
};
const fillTarget = (selector, value) => {
  const resolved = resolveOne(selector);
  if (!resolved.element) return resolved;
  const node = resolved.element;
  const element = retarget(node, 'follow-label');
  if (!element) return { state: 'missing' };
  if (!visible(retarget(node, 'none'))) return { state: 'notvisible' };
  if (disabled(element)) return { state: 'notenabled' };
  const locked = readonly(element);
  if (locked === 'error') return { state: 'error', message: 'Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]' };
  if (locked) return { state: 'noteditable' };
  if (element.localName === 'input') {
    const type = element.type.toLowerCase();
    const setValue = new Set(['color', 'date', 'time', 'datetime-local', 'month', 'range', 'week']);
    const typeInto = new Set(['', 'email', 'number', 'password', 'search', 'tel', 'text', 'url']);
    if (!typeInto.has(type) && !setValue.has(type)) return { state: 'error', message: 'Input of type "' + type + '" cannot be filled' };
    if (type === 'number') {
      value = value.trim();
      if (isNaN(Number(value))) return { state: 'error', message: 'Cannot type text into input[type=number]' };
    }
    if (setValue.has(type)) {
      value = value.trim();
      element.focus();
      element.value = value;
      if (element.value !== value) return { state: 'error', message: 'Malformed value' };
      element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { state: 'done' };
    }
    element.select();
    element.focus();
  } else if (element.localName === 'textarea') {
    element.selectionStart = 0;
    element.selectionEnd = element.value.length;
    element.focus();
  } else if (!element.isContentEditable) {
    return { state: 'error', message: 'Element is not an <input>, <textarea> or [contenteditable] element' };
  } else {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    element.focus();
  }
  return { state: 'needsinput' };
};
"#;

/// What `check` needs: the shared authorization callback, the authorization and the abort signal.
struct Scope<'a> {
    shared: &'a Shared,
    auth: &'a Authorization,
    invocation: &'a Invocation,
    execution: &'a Execution,
}

impl Scope<'_> {
    /// `check(url)`: credential-free HTTP(S), origin inside the approved scope, re-authorized with that origin.
    fn check(&self, address: &str) -> Result<(), AppErr> {
        let parsed = url::parse(address).ok_or_else(|| AppErr::plain("Invalid URL"))?;
        if !matches!(parsed.scheme.as_str(), "http" | "https") || !parsed.username.is_empty() || !parsed.password.is_empty() {
            return Err(AppErr::new("forbidden", "Only credential-free HTTP(S) browser URLs are supported", 403));
        }
        let origin = parsed.origin();
        if !self.auth.origins.contains(&origin) {
            return Err(AppErr::new("forbidden", format!("Top-level origin is outside approved scope: {origin}"), 403));
        }
        self.shared.authorize(self.invocation, Some(&origin))?;
        self.execution.throw_if_aborted()
    }
}

/// Runs one browser tool. Bookkeeping matches daemon.ts: `quiescent=false` is saved before the action, a failed action
/// leaves `uncertainEffects`, and the connection is closed promptly once the execution is aborted.
pub(crate) fn action(shared: &Shared, record: &Arc<Mutex<BridgeRecord>>, auth: &Authorization, execution: &Execution, endpoint: &str) -> Result<(), AppErr> {
    let invocation = lock(record).invocation.clone();
    let scope = Scope { shared, auth, invocation: &invocation, execution };
    let cdp = Cdp::connect(endpoint, Duration::from_secs(10)).map_err(|error| AppErr::plain(format!("browserType.connectOverCDP: {error}")))?;
    let abort = cdp.abort_handle().map_err(AppErr::plain)?;
    let (armed, stop) = (AtomicBool::new(false), AtomicBool::new(false));
    thread::scope(|threads| {
        threads.spawn(|| {
            while !stop.load(Ordering::SeqCst) {
                if armed.load(Ordering::SeqCst) && execution.is_aborted() {
                    let _ = abort.shutdown(Shutdown::Both);
                    return;
                }
                thread::sleep(Duration::from_millis(10));
            }
        });
        let mut page = Page { cdp, scope: &scope, session: None, main_frame: String::new(), detached: false, guarded: false, blocked: None, navigation: None, events: VecDeque::new() };
        let outcome = page.run(record, &armed);
        {
            let mut record = lock(record);
            if !record.quiescent && record.result.is_none() {
                record.uncertain_effects = true;
            }
            if page.cdp.is_connected() && !execution.is_aborted() {
                record.quiescent = true;
            }
        }
        page.finish();
        stop.store(true, Ordering::SeqCst);
        outcome
    })
}

enum Eval {
    Failed(Fail),
    /// No usable execution context (navigation in flight); retried.
    Context,
    Thrown(String),
}

struct Page<'a> {
    cdp: Cdp,
    scope: &'a Scope<'a>,
    session: Option<String>,
    main_frame: String,
    detached: bool,
    guarded: bool,
    /// The guard's first refusal during this operation; thrown after the action like `blocked` in daemon.ts.
    blocked: Option<AppErr>,
    /// `Some(pending)` while an input action tracks main-frame navigations it starts (Playwright's signal barrier).
    navigation: Option<bool>,
    /// Main-frame `Page.lifecycleEvent` / `Page.frameNavigated` events, oldest first.
    events: VecDeque<(String, Json)>,
}

fn after(ms: u64) -> Instant {
    Instant::now() + Duration::from_millis(ms)
}

fn text(value: Option<&Json>) -> &str {
    value.and_then(Json::as_str).unwrap_or("")
}

impl Page<'_> {
    fn timeout_ms(&self) -> u64 {
        self.scope.auth.timeout_ms
    }

    fn failure(&self, api: &str, fail: Fail) -> AppErr {
        let prefix = if api.is_empty() { String::new() } else { format!("{api}: ") };
        AppErr::plain(match fail {
            Fail::Timeout => format!("{prefix}Timeout {}ms exceeded.", self.timeout_ms()),
            Fail::Closed => format!("{prefix}{CLOSED}"),
            Fail::Remote(_) if self.detached => format!("{prefix}{CLOSED}"),
            Fail::Remote(message) => format!("{prefix}Protocol error: {message}"),
        })
    }

    fn command(&mut self, on_session: bool, method: &str, params: Json, deadline: Instant) -> Result<Json, Fail> {
        let session = if on_session { self.session.clone() } else { None };
        let id = self.cdp.send(session.as_deref(), method, params, deadline)?;
        loop {
            match self.cdp.next(deadline)? {
                Incoming::Response { id: got, outcome } if got == id => return outcome.map_err(Fail::Remote),
                Incoming::Response { .. } => {}
                Incoming::Event { session, method, params } => self.dispatch(session, &method, params)?,
            }
        }
    }

    fn call(&mut self, method: &str, params: Json, deadline: Instant) -> Result<Json, Fail> {
        self.command(true, method, params, deadline)
    }

    /// A session command whose response is not awaited.
    fn notify(&mut self, method: &str, params: Json) -> Result<(), Fail> {
        let session = self.session.clone();
        self.cdp.send(session.as_deref(), method, params, after(5000)).map(drop)
    }

    fn pump(&mut self, deadline: Instant) -> Result<(), Fail> {
        match self.cdp.next(deadline)? {
            Incoming::Event { session, method, params } => self.dispatch(session, &method, params),
            Incoming::Response { .. } => Ok(()),
        }
    }

    /// Keeps serving events (guard, dialogs) until `until`.
    fn idle(&mut self, until: Instant) -> Result<(), Fail> {
        while Instant::now() < until {
            match self.pump(until) {
                Ok(()) => {}
                Err(Fail::Timeout) => return Ok(()),
                Err(fail) => return Err(fail),
            }
        }
        Ok(())
    }

    fn queue(&mut self, method: &str, params: Json) {
        if self.events.len() == MAX_QUEUED_EVENTS {
            self.events.pop_front();
        }
        self.events.push_back((method.to_string(), params));
    }

    fn settle(&mut self) {
        if self.navigation.is_some() {
            self.navigation = Some(false);
        }
    }

    fn dispatch(&mut self, session: Option<String>, method: &str, params: Json) -> Result<(), Fail> {
        let Some(ours) = self.session.as_deref() else { return Ok(()) };
        match session.as_deref() {
            None => {
                if method == "Target.detachedFromTarget" && text(params.get("sessionId")) == ours {
                    self.detached = true;
                }
                return Ok(());
            }
            Some(other) if other != ours => return Ok(()),
            Some(_) => {}
        }
        let main = text(params.get("frameId")) == self.main_frame;
        match method {
            "Fetch.requestPaused" => return self.guard(&params),
            "Page.javascriptDialogOpening" => return self.notify("Page.handleJavaScriptDialog", Json::object(vec![("accept", Json::Bool(false))])),
            "Page.frameRequestedNavigation" if main && text(params.get("disposition")) == "currentTab" && self.navigation.is_some() => self.navigation = Some(true),
            "Page.frameNavigated" if text(params.get("frame").and_then(|frame| frame.get("id"))) == self.main_frame => {
                self.settle();
                self.queue(method, params);
            }
            "Page.navigatedWithinDocument" | "Page.frameStoppedLoading" if main => self.settle(),
            "Page.lifecycleEvent" if main => self.queue(method, params),
            _ => {}
        }
        Ok(())
    }

    /// The `page.route('**/*')` guard: main-frame document requests must pass `check`, everything else continues.
    fn guard(&mut self, params: &Json) -> Result<(), Fail> {
        let request_id = text(params.get("requestId")).to_string();
        let navigation = text(params.get("resourceType")) == "Document" && text(params.get("frameId")) == self.main_frame;
        if navigation {
            let request = params.get("request");
            let address = format!("{}{}", text(request.and_then(|request| request.get("url"))), text(request.and_then(|request| request.get("urlFragment"))));
            if let Err(error) = self.scope.check(&address) {
                if self.blocked.is_none() {
                    self.blocked = Some(error);
                }
                self.settle();
                return self.notify("Fetch.failRequest", Json::object(vec![("requestId", request_id.into()), ("errorReason", "BlockedByClient".into())]));
            }
        }
        self.notify("Fetch.continueRequest", Json::object(vec![("requestId", request_id.into())]))
    }

    fn run(&mut self, record: &Arc<Mutex<BridgeRecord>>, armed: &AtomicBool) -> Result<(), AppErr> {
        let scope = self.scope;
        let (invocation, timeout_ms) = (scope.invocation, scope.auth.timeout_ms);
        let deadline = || after(timeout_ms);
        let input = |key: &str| invocation.input.iter().find(|(name, _)| name == key).and_then(|(_, value)| value.as_str()).unwrap_or("").to_string();
        let target_id = input("target_id");
        let targets = self.command(false, "Target.getTargets", Json::object(vec![]), deadline()).map_err(|fail| self.failure("", fail))?;
        let pages = targets.get("targetInfos").and_then(Json::as_array).unwrap_or(&[]);
        if !pages.iter().any(|info| text(info.get("type")) == "page" && text(info.get("targetId")) == target_id) {
            return Err(AppErr::new("not_found", "Owner-attached CDP target was not found", 404));
        }
        let attached = self.command(false, "Target.attachToTarget", Json::object(vec![("targetId", target_id.as_str().into()), ("flatten", Json::Bool(true))]), deadline()).map_err(|fail| self.failure("", fail))?;
        self.session = Some(text(attached.get("sessionId")).to_string()).filter(|session| !session.is_empty());
        if self.session.is_none() {
            return Err(AppErr::plain("Target.attachToTarget returned no session"));
        }
        self.call("Page.enable", Json::object(vec![]), deadline()).map_err(|fail| self.failure("", fail))?;
        self.call("Page.setLifecycleEventsEnabled", Json::object(vec![("enabled", Json::Bool(true))]), deadline()).map_err(|fail| self.failure("", fail))?;
        let tree = self.call("Page.getFrameTree", Json::object(vec![]), deadline()).map_err(|fail| self.failure("", fail))?;
        self.main_frame = text(tree.get("frameTree").and_then(|tree| tree.get("frame")).and_then(|frame| frame.get("id"))).to_string();
        if invocation.tool_id != ToolId::BrowserNavigate {
            let current = self.url(deadline())?;
            scope.check(&current)?;
        }
        let pattern = Json::object(vec![("urlPattern", "*".into()), ("requestStage", "Request".into())]);
        self.call("Fetch.enable", Json::object(vec![("patterns", Json::Array(vec![pattern]))]), deadline()).map_err(|fail| self.failure("", fail))?;
        self.guarded = true;
        armed.store(true, Ordering::SeqCst);
        scope.execution.throw_if_aborted()?;
        scope.shared.authorize(invocation, None)?;
        let selector = match invocation.tool_id {
            ToolId::BrowserClick | ToolId::BrowserFill => css_selector(&input("selector"))?,
            _ => String::new(),
        };
        lock(record).quiescent = false;
        scope.shared.save(record).map_err(|error| AppErr::plain(error.to_string()))?;
        match invocation.tool_id {
            ToolId::BrowserNavigate => {
                let address = input("url");
                scope.check(&address)?;
                self.goto(&address)?;
            }
            ToolId::BrowserClick => self.click(&selector)?,
            ToolId::BrowserFill => self.fill(&selector, &input("text"))?,
            ToolId::BrowserSnapshot => {}
            _ => return Err(AppErr::new("invalid_input", "Invalid browser operation", 422)),
        }
        if let Some(error) = self.blocked.take() {
            return Err(error);
        }
        let current = self.url(deadline())?;
        scope.check(&current)?;
        let result = if invocation.tool_id == ToolId::BrowserSnapshot {
            let png = self.screenshot()?;
            if png.len() as u64 > scope.auth.max_output_bytes {
                return Err(AppErr::new("host_output_limit", "Screenshot exceeds configured output limit", 422));
            }
            let address = self.url(deadline())?;
            let title = self.title()?;
            Json::object(vec![("url", address.into()), ("title", title.into()), ("media_type", "image/png".into()), ("base64", ws::base64_encode(&png).into())])
        } else {
            let address = self.url(deadline())?;
            let title = self.title()?;
            Json::object(vec![("url", address.into()), ("title", title.into())])
        };
        let mut record = lock(record);
        record.result = Some(result);
        record.quiescent = true;
        Ok(())
    }

    /// Best-effort `Fetch.disable` (the unroute), then the connection is closed.
    fn finish(&mut self) {
        if self.guarded && self.cdp.is_connected() && !self.scope.execution.is_aborted() {
            let _ = self.call("Fetch.disable", Json::object(vec![]), after(2000));
        }
        self.cdp.close();
    }

    /// `page.url()`: the main frame URL including its fragment.
    fn url(&mut self, deadline: Instant) -> Result<String, AppErr> {
        let tree = self.call("Page.getFrameTree", Json::object(vec![]), deadline).map_err(|fail| self.failure("", fail))?;
        let frame = tree.get("frameTree").and_then(|tree| tree.get("frame"));
        Ok(format!("{}{}", text(frame.and_then(|frame| frame.get("url"))), text(frame.and_then(|frame| frame.get("urlFragment")))))
    }

    fn evaluate(&mut self, expression: &str, deadline: Instant) -> Result<Json, Eval> {
        let classify = |fail: Fail, detached: bool| match fail {
            Fail::Remote(_) if !detached => Eval::Context,
            other => Eval::Failed(other),
        };
        let world = self.call("Page.createIsolatedWorld", Json::object(vec![("frameId", self.main_frame.as_str().into()), ("worldName", WORLD.into())]), deadline).map_err(|fail| classify(fail, self.detached))?;
        let context = world.get("executionContextId").and_then(Json::as_f64).ok_or(Eval::Context)?;
        let params = Json::object(vec![("expression", expression.into()), ("contextId", context.into()), ("returnByValue", Json::Bool(true)), ("awaitPromise", Json::Bool(true))]);
        let response = self.call("Runtime.evaluate", params, deadline).map_err(|fail| classify(fail, self.detached))?;
        if let Some(details) = response.get("exceptionDetails") {
            let message = details.get("exception").and_then(|exception| exception.get("description")).and_then(Json::as_str).or_else(|| details.get("text").and_then(Json::as_str)).unwrap_or("Evaluation failed");
            let first = message.lines().next().unwrap_or(message);
            return Err(if first.contains("Execution context was destroyed") || first.contains("Cannot find context") { Eval::Context } else { Eval::Thrown(first.to_string()) });
        }
        Ok(response.get("result").and_then(|result| result.get("value")).cloned().unwrap_or(Json::Null))
    }

    fn title(&mut self) -> Result<String, AppErr> {
        let deadline = after(self.timeout_ms());
        loop {
            match self.evaluate("document.title", deadline) {
                Ok(Json::String(title)) => return Ok(title),
                Ok(_) => return Ok(String::new()),
                Err(Eval::Context) if Instant::now() < deadline => self.idle(after(20).min(deadline)).map_err(|fail| self.failure("page.title", fail))?,
                Err(Eval::Context) => return Err(self.failure("page.title", Fail::Timeout)),
                Err(Eval::Thrown(message)) => return Err(AppErr::plain(format!("page.title: {message}"))),
                Err(Eval::Failed(fail)) => return Err(self.failure("page.title", fail)),
            }
        }
    }

    /// `page.goto(url, {waitUntil: 'domcontentloaded', timeout})`. Before the navigation commits, another committed
    /// document interrupts it; after it commits, the main frame's next `DOMContentLoaded` (of whatever document is
    /// current, e.g. an error page) completes it. A navigation the guard refused reports the guard's error.
    fn goto(&mut self, address: &str) -> Result<(), AppErr> {
        let deadline = after(self.timeout_ms());
        self.events.clear();
        let navigate = Json::object(vec![("url", address.into()), ("frameId", self.main_frame.as_str().into())]);
        let response = self.call("Page.navigate", navigate, deadline).map_err(|fail| self.failure("page.goto", fail))?;
        let error = text(response.get("errorText"));
        if !error.is_empty() {
            return Err(self.blocked.take().unwrap_or_else(|| AppErr::plain(format!("page.goto: {error} at {address}"))));
        }
        let loader = text(response.get("loaderId")).to_string();
        if loader.is_empty() {
            return Ok(());
        }
        let mut committed = false;
        loop {
            while let Some((method, params)) = self.events.pop_front() {
                if method == "Page.lifecycleEvent" && text(params.get("name")) == "DOMContentLoaded" && (committed || text(params.get("loaderId")) == loader) {
                    return Ok(());
                }
                let frame = params.get("frame");
                if method != "Page.frameNavigated" {
                    continue;
                }
                if text(frame.and_then(|frame| frame.get("loaderId"))) == loader {
                    committed = true;
                } else if !committed {
                    let other = format!("{}{}", text(frame.and_then(|frame| frame.get("url"))), text(frame.and_then(|frame| frame.get("urlFragment"))));
                    return Err(self.blocked.take().unwrap_or_else(|| AppErr::plain(format!("page.goto: Navigation to \"{address}\" is interrupted by another navigation to \"{other}\""))));
                }
            }
            if self.detached {
                return Err(self.failure("page.goto", Fail::Closed));
            }
            self.pump(deadline).map_err(|fail| self.failure("page.goto", fail))?;
        }
    }

    /// Resolves the selector and polls `script` until it reports an actionable state, with Playwright's backoff.
    fn retry(&mut self, api: &str, selector: &str, script: &str, track: bool) -> Result<Json, AppErr> {
        if let Some(problem) = css_syntax_problem(selector) {
            return Err(AppErr::plain(format!("{api}: {problem} while parsing css selector \"{selector}\"")));
        }
        let deadline = after(self.timeout_ms());
        let mut attempt = 0usize;
        loop {
            if attempt > 0 {
                let wait = RETRY_WAITS_MS[(attempt - 1).min(RETRY_WAITS_MS.len() - 1)];
                self.idle(after(wait).min(deadline)).map_err(|fail| self.failure(api, fail))?;
            }
            attempt += 1;
            if Instant::now() >= deadline {
                return Err(self.failure(api, Fail::Timeout));
            }
            if track {
                self.navigation = Some(false);
            }
            match self.evaluate(script, deadline) {
                Ok(value) => match text(value.get("state")) {
                    "ok" | "done" | "needsinput" => return Ok(value),
                    "strict" => {
                        let count = value.get("count").and_then(Json::as_f64).unwrap_or(0.0);
                        return Err(AppErr::plain(format!("{api}: Error: strict mode violation: locator('{selector}') resolved to {count} elements")));
                    }
                    "error" => return Err(AppErr::plain(format!("{api}: Error: {}", text(value.get("message"))))),
                    _ => {}
                },
                Err(Eval::Context) => {}
                Err(Eval::Thrown(message)) => return Err(AppErr::plain(format!("{api}: {message}"))),
                Err(Eval::Failed(fail)) => return Err(self.failure(api, fail)),
            }
        }
    }

    /// Input epilogue: one round trip, then wait for a main-frame navigation the input started to commit or fail.
    fn epilogue(&mut self, deadline: Instant) -> Result<(), Fail> {
        self.call("Page.enable", Json::object(vec![]), deadline)?;
        while self.navigation == Some(true) {
            self.pump(deadline)?;
        }
        Ok(())
    }

    fn click(&mut self, selector: &str) -> Result<(), AppErr> {
        let deadline = after(self.timeout_ms());
        let script = format!("(async () => {{\n{PRELUDE}\nreturn await clickTarget({});\n}})()", quote(selector));
        let target = self.retry("locator.click", selector, &script, false)?;
        let (x, y) = (target.get("x").and_then(Json::as_f64).unwrap_or(0.0), target.get("y").and_then(Json::as_f64).unwrap_or(0.0));
        self.navigation = Some(false);
        let clicked = self.mouse_click(x, y, deadline);
        self.navigation = None;
        clicked.map_err(|fail| self.failure("locator.click", fail))
    }

    fn mouse_click(&mut self, x: f64, y: f64, deadline: Instant) -> Result<(), Fail> {
        for (kind, button, buttons) in [("mouseMoved", "none", 0.0), ("mousePressed", "left", 1.0), ("mouseReleased", "left", 0.0)] {
            let mut event = vec![("type", Json::from(kind)), ("x", x.into()), ("y", y.into()), ("button", button.into()), ("buttons", buttons.into()), ("modifiers", 0.0.into())];
            if kind != "mouseMoved" {
                event.push(("clickCount", 1.0.into()));
            }
            self.call("Input.dispatchMouseEvent", Json::object(event), deadline)?;
        }
        self.epilogue(deadline)
    }

    fn fill(&mut self, selector: &str, value: &str) -> Result<(), AppErr> {
        let deadline = after(self.timeout_ms());
        let script = format!("(async () => {{\n{PRELUDE}\nreturn fillTarget({}, {});\n}})()", quote(selector), quote(value));
        let filled = self.retry("locator.fill", selector, &script, true).and_then(|state| {
            let typed = if text(state.get("state")) == "needsinput" { self.type_value(value, deadline) } else { Ok(()) };
            typed.and_then(|()| self.epilogue(deadline)).map_err(|fail| self.failure("locator.fill", fail))
        });
        self.navigation = None;
        filled
    }

    /// `keyboard.insertText(value)`, or `keyboard.press('Delete')` for an empty value (with the macOS editing command).
    fn type_value(&mut self, value: &str, deadline: Instant) -> Result<(), Fail> {
        if !value.is_empty() {
            return self.call("Input.insertText", Json::object(vec![("text", value.into())]), deadline).map(drop);
        }
        let key = |kind: &str| {
            let mut event = vec![("type", Json::from(kind)), ("key", "Delete".into()), ("code", "Delete".into()), ("windowsVirtualKeyCode", 46.0.into()), ("nativeVirtualKeyCode", 46.0.into()), ("modifiers", 0.0.into())];
            if kind == "rawKeyDown" {
                event.push(("commands", Json::Array(vec!["deleteForward".into()])));
            }
            Json::object(event)
        };
        self.call("Input.dispatchKeyEvent", key("rawKeyDown"), deadline)?;
        self.call("Input.dispatchKeyEvent", key("keyUp"), deadline).map(drop)
    }

    /// `page.screenshot({type: 'png'})` of the viewport, decoded.
    fn screenshot(&mut self) -> Result<Vec<u8>, AppErr> {
        let params = Json::object(vec![("format", "png".into()), ("captureBeyondViewport", Json::Bool(false))]);
        let shot = self.call("Page.captureScreenshot", params, after(self.timeout_ms())).map_err(|fail| self.failure("page.screenshot", fail))?;
        ws::base64_decode(text(shot.get("data"))).filter(|png| !png.is_empty()).ok_or_else(|| AppErr::plain("page.screenshot: invalid image data"))
    }
}

/// Accepts what Playwright would parse as a single `css` selector part and returns the CSS text; everything else is a
/// documented deviation and refused before any effect.
fn css_selector(selector: &str) -> Result<String, AppErr> {
    let unsupported = |what: String| AppErr::new("invalid_input", format!("Unsupported selector: the host bridge accepts CSS selectors only (optionally prefixed with css=); {what} is not supported"), 422);
    if selector.contains(">>") {
        let bytes = selector.as_bytes();
        let (mut index, mut quote) = (0, None::<u8>);
        while index < bytes.len() {
            let byte = bytes[index];
            if byte == b'\\' && index + 1 < bytes.len() {
                index += 2;
                continue;
            }
            if Some(byte) == quote {
                quote = None;
            } else if quote.is_none() && matches!(byte, b'"' | b'\'' | b'`') && !text_engine_prefix(&selector[..index]) {
                quote = Some(byte);
            } else if quote.is_none() && byte == b'>' && bytes.get(index + 1) == Some(&b'>') {
                return Err(unsupported("a `>>` selector chain".into()));
            }
            index += 1;
        }
    }
    let part = js_trim(selector);
    let engine_name = |name: &str| !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-+:*".contains(&byte));
    let quoted = part.len() > 1 && ((part.starts_with('"') && part.ends_with('"')) || (part.starts_with('\'') && part.ends_with('\'')));
    let (engine, body) = match part.find('=') {
        Some(eq) if engine_name(js_trim(&part[..eq])) => (js_trim(&part[..eq]), &part[eq + 1..]),
        _ if quoted => ("text", part),
        _ if part.trim_start_matches('(').starts_with("//") || part.starts_with("..") => ("xpath", part),
        _ => ("css", part),
    };
    if engine != "css" {
        return Err(unsupported(format!("Playwright selector engine \"{engine}\"")));
    }
    if let Some(pseudo) = playwright_pseudo_class(body) {
        return Err(unsupported(format!("Playwright pseudo-class \":{pseudo}\"")));
    }
    Ok(body.to_string())
}

/// `/^\s*text\s*=(.*)$/` with a non-empty capture: Playwright ignores quotes inside such a prefix.
fn text_engine_prefix(prefix: &str) -> bool {
    let rest = prefix.trim_start().strip_prefix("text").map(str::trim_start).and_then(|rest| rest.strip_prefix('='));
    rest.is_some_and(|rest| !rest.is_empty() && !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']))
}

/// Playwright parses CSS itself and rejects unterminated strings and unbalanced `[]`/`()`, which `querySelectorAll`
/// would silently close at the end of input.
fn css_syntax_problem(css: &str) -> Option<String> {
    let mut open: Vec<char> = Vec::new();
    let mut quote: Option<char> = None;
    let mut chars = css.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            chars.next();
            continue;
        }
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (Some(_), '\n') => return Some("Unexpected token \"\\n\"".into()),
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '[' | '(') => open.push(c),
            (None, ']' | ')') => {
                if open.pop() != Some(if c == ']' { '[' } else { '(' }) {
                    return Some(format!("Unexpected token \"{c}\""));
                }
            }
            _ => {}
        }
    }
    (quote.is_some() || !open.is_empty()).then(|| "Unexpected end of input".to_string())
}

/// The first Playwright-only pseudo-class used outside strings, if any.
fn playwright_pseudo_class(css: &str) -> Option<String> {
    const CUSTOM: [&str; 12] = ["has-text", "text", "text-is", "text-matches", "visible", "nth-match", "light", "left-of", "right-of", "above", "below", "near"];
    let chars: Vec<char> = css.chars().collect();
    let (mut index, mut quote) = (0, None::<char>);
    while index < chars.len() {
        let c = chars[index];
        if c == '\\' {
            index += 2;
            continue;
        }
        if let Some(open) = quote {
            if c == open {
                quote = None;
            }
        } else if c == '"' || c == '\'' {
            quote = Some(c);
        } else if c == ':' && chars.get(index + 1) != Some(&':') && (index == 0 || chars[index - 1] != ':') {
            let name: String = chars[index + 1..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == '-' || **c == '_').collect::<String>().to_ascii_lowercase();
            if CUSTOM.contains(&name.as_str()) {
                return Some(name);
            }
        }
        index += 1;
    }
    None
}
