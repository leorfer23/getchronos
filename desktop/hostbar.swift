// Chronos host menu bar item — "is this Mac working, and on what?" at a glance (HOSTS.md → Menu bar).
//
// Build & install (what `getchronos host menubar install` does):
//   xcrun swiftc -O desktop/hostbar.swift -o ~/.chronos-host/bin/chronos-hostbar
//   + a LaunchAgent (launchd/sh.chronos.hostbar.plist.template) so it starts at login.
//
// It reads ONE thing: the host process's own loopback status, GET http://127.0.0.1:<port>/__host/status,
// every 3 seconds. No token, no brain, no network beyond loopback — if the host is down the item says
// so and keeps polling. The status holds no workspace names by design (status.ts); neither does this.
//
// The title is the Chronos mark — the hourglass from site/assets/favicon.svg, drawn natively (no SVG at
// runtime) — plus the number of agents producing output right now:
//   working      slate glass, sand in both bulbs and running, in amber (#E8A33D, the brand's only
//                accent) — a colour image — plus the count;
//   idle         a monochrome template hourglass, its sand settled in the bottom bulb, no number;
//   link down    the idle hourglass with a small warning badge; the count stays (agents keep running
//                while the link is down), the reason in the tooltip;
//   host down    an empty outline hourglass, dimmed, and "–".
// Everything else is in the menu. Three flags check the build without a menu bar: `--render <dir>` writes
// each look as PNG (1x and 2x, light and dark), `--print` polls once and prints what it would show, and
// `--wall-png <file> [WxH]` polls once and writes the wallpaper (below) as it would look.
//
// WALLPAPER (host mode, menu → Wallpaper, off by default): the same status full screen at the desktop's
// level — behind every window, on every Space, click-through — with what each terminal is doing as the
// brain resolved it (protocol 1.8: phase + one line, only for terminals running on this Mac).
//
// BRAIN mode (`--brain`, what scripts/build-brainbar.sh installs on the Mac that runs the daemon): the
// same mark and the same four looks, for the WHOLE fleet. It polls the daemon's admin-only
// GET http://127.0.0.1:${CHRONOS_PORT:-7777}/api/hosts/bar (src/hostlink/bar.ts) with the admin token
// read from ~/.mc/.admin-token, else <repo>/.admin-token — the file, like the Desk window does, never
// templated into the plist (world-readable) and never logged. A rejected token is re-read once at once:
// the file can rotate under a running item. Working = amber sand + the fleet's working count; alert =
// a host that has live work is offline; down = the daemon is not answering (or refuses the token).
// The menu has one section per computer. Host mode is untouched by all of this: no flag, no change.

import Cocoa

let POLL_SECONDS = 3.0

// ───────────── the status the host serves (a subset; unknown keys are ignored) ─────────────

struct Work: Decodable {
  let kind: String
  let id: String
  let repo: String?
  let backend: String
  let started_at: Double
  let last_output_at: Double
  let active: Bool
  // Protocol 1.8: what the brain says this terminal is doing (status.ts TermLooks). Absent from older hosts.
  let phase: String?
  let word: String?
  let line: String?
  let needs_you: Bool?
}

struct Status: Decodable {
  let host_id: String
  let name: String?
  let link: String?
  let reason: String?
  let since: Double?
  let work: [Work]?
  let active: Int?
  // A host from before the menu bar only sends `state`; map it the way status.ts linkView does.
  let state: String?

  var linkView: String {
    if let l = link { return l }
    switch state ?? "" {
    case "online": return "online"
    case "connecting", "offline": return "reconnecting"
    default: return "offline"
    }
  }
}

// ───────────── where the host is (mirror of status.ts mcPortCandidates / secretsPort) ─────────────

let hostHome: String = {
  if let h = ProcessInfo.processInfo.environment["CHRONOS_HOST_HOME"], !h.isEmpty { return h }
  return (NSHomeDirectory() as NSString).appendingPathComponent(".chronos-host")
}()

/// An explicit CHRONOS_HOST_MC_PORT in the host's .secrets is the only port; else 7777, then 7787–7796.
/// Only that one key is read from the file — the rest of it is the host's credential and stays unread.
func candidatePorts() -> [Int] {
  let file = (hostHome as NSString).appendingPathComponent(".secrets")
  if let text = try? String(contentsOfFile: file, encoding: .utf8) {
    for raw in text.split(separator: "\n") {
      var line = raw.trimmingCharacters(in: .whitespaces)
      if line.hasPrefix("export ") { line = String(line.dropFirst(7)).trimmingCharacters(in: .whitespaces) }
      guard line.hasPrefix("CHRONOS_HOST_MC_PORT") else { continue }
      let value = line.split(separator: "=", maxSplits: 1).dropFirst().first ?? ""
      let digits = value.trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
      if let p = Int(digits), p > 0, p < 65536 { return [p] }
    }
  }
  return [7777] + Array(7787...7796)
}

// ───────────── polling ─────────────

final class Poller {
  private let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.timeoutIntervalForRequest = 1.5
    c.requestCachePolicy = .reloadIgnoringLocalCacheData
    c.connectionProxyDictionary = [:] // loopback, never through a system proxy
    return URLSession(configuration: c)
  }()
  private var port: Int?
  private var busy = false
  /// nil = the host process is not answering on any candidate port.
  private(set) var status: Status?
  var onChange: () -> Void = {}

  func tick() {
    if busy { return }
    busy = true
    let ports = port.map { [$0] } ?? candidatePorts()
    probe(ports, 0) { [weak self] found, s in
      guard let self = self else { return }
      if found == nil && self.port != nil {
        // The port we knew stopped answering (a host restart may have bound another): rescan now.
        self.port = nil
        self.probe(candidatePorts(), 0) { p, s2 in self.finish(p, s2) }
      } else {
        self.finish(found, s)
      }
    }
  }

  private func finish(_ p: Int?, _ s: Status?) {
    port = p
    status = s
    busy = false
    onChange()
  }

  /// First port whose /__host/status decodes AND names a host: a Chronos daemon on 7777 answers too.
  private func probe(_ ports: [Int], _ i: Int, _ done: @escaping (Int?, Status?) -> Void) {
    guard i < ports.count, let url = URL(string: "http://127.0.0.1:\(ports[i])/__host/status") else {
      return DispatchQueue.main.async { done(nil, nil) }
    }
    session.dataTask(with: url) { data, resp, _ in
      if let data = data, (resp as? HTTPURLResponse)?.statusCode == 200,
         let s = try? JSONDecoder().decode(Status.self, from: data), !s.host_id.isEmpty {
        return DispatchQueue.main.async { done(ports[i], s) }
      }
      self.probe(ports, i + 1, done)
    }.resume()
  }
}

// ───────────── the mark ─────────────

/// Brand inks (site/mascot/README.md). Slate reads on both light and dark menu bars; amber is only sand.
let SLATE = NSColor(srgbRed: 0x8D / 255.0, green: 0x97 / 255.0, blue: 0xAC / 255.0, alpha: 1)
let AMBER = NSColor(srgbRed: 0xE8 / 255.0, green: 0xA3 / 255.0, blue: 0x3D / 255.0, alpha: 1)

enum Look { case working, idle, alert, down }

/// The favicon's hourglass (64-unit grid, content x 6…58, y 7…68) scaled to the menu bar. Strokes are
/// set in points, not scaled: 2.4 units would be 0.6pt here and vanish at 1x.
func hourglass(_ look: Look, height h: CGFloat = 16, label: String = "Chronos host", ink fixedInk: NSColor? = nil, stroke: CGFloat = 1.1) -> NSImage {
  let s = h / 61.0
  let markW = (52 * s).rounded(.up)
  let size = NSSize(width: markW + (look == .alert ? 4 : 0), height: h)
  let img = NSImage(size: size, flipped: true) { _ in
    func p(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: (x - 6) * s, y: (y - 7) * s) }
    let top = NSBezierPath()
    top.move(to: p(11, 15))
    top.curve(to: p(32, 37), controlPoint1: p(10, 27), controlPoint2: p(27, 31))
    top.curve(to: p(53, 15), controlPoint1: p(37, 31), controlPoint2: p(54, 27))
    top.close()
    let bottom = NSBezierPath()
    bottom.move(to: p(32, 39))
    bottom.curve(to: p(11, 61), controlPoint1: p(27, 45), controlPoint2: p(10, 49))
    bottom.line(to: p(53, 61))
    bottom.curve(to: p(32, 39), controlPoint1: p(54, 49), controlPoint2: p(37, 45))
    bottom.close()
    // black = the template's ink. The wallpaper passes its own ink: it draws on a dark desktop, not a bar.
    let ink: NSColor = fixedInk ?? (look == .working ? SLATE : .black)
    let sand: NSColor = look == .working ? AMBER : (fixedInk?.withAlphaComponent(0.55) ?? .black)
    // Sand first, clipped to each bulb (the favicon's #sand group), then the glass over it. Working: sand
    // in both bulbs, running. Idle / link down: all of it settled in the bottom bulb — nothing is flowing.
    // Host down: no sand at all (the 404 pose: both bulbs empty).
    let piles: [(NSBezierPath, Double, Double)] = look == .working ? [(top, 22, 40), (bottom, 50, 68)] : look == .down ? [] : [(bottom, 45, 68)]
    for (bulb, y0, y1) in piles {
      NSGraphicsContext.saveGraphicsState()
      bulb.addClip()
      sand.setFill()
      NSRect(x: 0, y: p(0, CGFloat(y0)).y, width: markW, height: CGFloat(y1 - y0) * s).fill()
      NSGraphicsContext.restoreGraphicsState()
    }
    if look == .working {
      // The stream: sand is running. Only while something is actually working.
      sand.setFill()
      let c = p(32, 0).x
      NSRect(x: c - stroke * 0.36, y: p(0, 36).y, width: stroke * 0.72, height: 14 * s).fill()
    }
    ink.setStroke()
    for bulb in [top, bottom] { bulb.lineWidth = stroke; bulb.stroke() }
    ink.setFill()
    for y in [7.0, 59.0] {
      NSBezierPath(roundedRect: NSRect(origin: p(6, CGFloat(y)), size: NSSize(width: 52 * s, height: 9 * s)), xRadius: 4.5 * s, yRadius: 4.5 * s).fill()
    }
    if look == .alert {
      // Warning badge, bottom right: a triangle with a knocked-out "!", cut clear of the glass by a halo.
      let bw: CGFloat = 8.5, bh: CGFloat = 7.5
      let x0 = size.width - bw, y0 = h - bh
      let tri = NSBezierPath()
      tri.move(to: NSPoint(x: x0 + bw / 2, y: y0))
      tri.line(to: NSPoint(x: x0 + bw, y: y0 + bh))
      tri.line(to: NSPoint(x: x0, y: y0 + bh))
      tri.close()
      tri.lineJoinStyle = .round
      let ctx = NSGraphicsContext.current
      ctx?.compositingOperation = .clear
      tri.lineWidth = 2.4
      tri.stroke()
      tri.fill()
      ctx?.compositingOperation = .sourceOver
      NSColor.black.setFill()
      tri.fill()
      ctx?.compositingOperation = .clear
      let cx = x0 + bw / 2
      NSRect(x: cx - 0.55, y: y0 + 2.3, width: 1.1, height: 2.6).fill()
      NSRect(x: cx - 0.55, y: y0 + 5.6, width: 1.1, height: 1.1).fill()
      ctx?.compositingOperation = .sourceOver
    }
    return true
  }
  // Template everywhere but "working": macOS then inks it for light/dark bars and highlight itself.
  img.isTemplate = look != .working && fixedInk == nil
  img.accessibilityDescription = label
  return img
}

// ───────────── the item ─────────────

func ago(_ ms: Double) -> String {
  let s = max(0, Int(Date().timeIntervalSince1970 - ms / 1000))
  if s < 60 { return "<1m" }
  if s < 3600 { return "\(s / 60)m" }
  if s < 86400 { return s % 3600 >= 60 ? "\(s / 3600)h \(s % 3600 / 60)m" : "\(s / 3600)h" }
  return "\(s / 86400)d"
}

func linkWord(_ l: String) -> String {
  switch l {
  case "online": return "connected"
  case "reconnecting": return "reconnecting"
  default: return "offline"
  }
}

/// What the title shows for a status (nil = the host process is not answering). Pure: `--print` uses it too.
func titleView(_ s: Status?) -> (look: Look, title: String, tooltip: String, dim: Bool) {
  guard let s = s else { return (.down, " –", "Chronos host is not running on this Mac", true) }
  let active = s.active ?? (s.work ?? []).filter { $0.active }.count
  let running = (s.work ?? []).count
  let name = s.name ?? "host"
  let count = active > 0 ? " \(active)" : ""
  if s.linkView != "online" {
    return (.alert, count, "\(name) · \(linkWord(s.linkView))" + (s.reason.map { " — \($0)" } ?? ""), false)
  }
  let tip = running == 0 ? "\(name) · connected · nothing running" : "\(name) · connected · \(active) working of \(running)"
  return (active > 0 ? .working : .idle, count, tip, false)
}

enum Row { case header(String), note(String), separator, work(String, String) }

/// What the item polls and how it reads: the host's own status (default) or the brain's fleet (--brain).
/// The Bar below only draws; each mode keeps its own pure title/menu functions, testable with --print.
protocol Feed: AnyObject {
  var onChange: () -> Void { get set }
  var label: String { get }
  func tick()
  func title() -> (look: Look, title: String, tooltip: String, dim: Bool)
  func rows() -> [Row]
}

/// The menu's rows above "Open host log" / "Quit". Pure, like titleView.
func menuRows(_ s: Status?) -> [Row] {
  guard let s = s else {
    let ports = candidatePorts()
    let where_ = ports.count == 1 ? "127.0.0.1:\(ports[0])" : "127.0.0.1:7777 or 7787–7796"
    return [.header("Chronos host · not running"), .note("Nothing answers on \(where_)")]
  }
  var header = "\(s.name ?? "host") · \(linkWord(s.linkView))"
  if s.linkView != "online", let since = s.since { header += " · \(ago(since))" }
  var rows: [Row] = [.header(header)]
  if s.linkView != "online", let r = s.reason { rows.append(.note(r)) }
  rows.append(.separator)
  let work = s.work ?? []
  if work.isEmpty { rows.append(.header("Nothing running")) }
  for w in work {
    // "● app — claude-code · 12m": filled = producing output right now, hollow = idle. With the brain's
    // look (1.8) the backend gives way to what it is doing: "◆ app — decide: merge or wait? · 31m".
    let dot = w.needs_you == true ? "◆" : w.active ? "●" : "○"
    let what = w.word.map { word in w.line.map { "\(word): \(clipped($0))" } ?? word } ?? w.backend
    rows.append(.work("\(dot)  \(w.repo ?? "~") — \(what) · \(ago(w.started_at))",
                      "\(w.kind) \(w.id) · \(w.backend) · last output \(ago(w.last_output_at)) ago"))
  }
  return rows
}

extension Poller: Feed {
  var label: String { "Chronos host" }
  func title() -> (look: Look, title: String, tooltip: String, dim: Bool) { titleView(status) }
  func rows() -> [Row] { menuRows(status) }
}

final class Bar: NSObject, NSMenuDelegate {
  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let feed: Feed
  let brain: Bool
  let menu = NSMenu()
  /// Host mode only: this Mac's work as the desktop's wallpaper, while <hostHome>/wallpaper exists.
  let wall = Wall()

  init(brain: Bool) {
    self.brain = brain
    feed = brain ? BrainPoller() : Poller()
    super.init()
    menu.delegate = self
    menu.autoenablesItems = false
    item.menu = menu
    if let b = item.button {
      b.imagePosition = .imageLeading
      // Fixed-width digits: the item must not shift the menu bar as the count changes.
      b.font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .regular)
    }
    feed.onChange = { [weak self] in self?.render() }
    render()
    feed.tick()
    let t = Timer(timeInterval: POLL_SECONDS, repeats: true) { [weak self] _ in self?.feed.tick() }
    t.tolerance = 0.5
    RunLoop.main.add(t, forMode: .common) // keep updating while the menu is open
  }

  func render() {
    if !brain {
      // The flag file is the switch, so a `touch` over SSH turns it on as surely as the menu does.
      if wallOn() != wall.isOn { wallOn() ? wall.show() : wall.hide() }
      wall.update((feed as? Poller)?.status)
    }
    guard let b = item.button else { return }
    let v = feed.title()
    b.image = hourglass(v.look, label: feed.label)
    b.title = v.title
    b.appearsDisabled = v.dim
    b.toolTip = v.tooltip
  }

  // Rebuilt every time it opens, from the last poll (at most 3s old).
  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    for r in feed.rows() {
      switch r {
      case .header(let t): menu.addItem(label(t))
      case .note(let t): menu.addItem(label(t, small: true))
      case .separator: menu.addItem(.separator())
      case .work(let t, let tip):
        // Enabled with no action: reads at full contrast (a disabled row is greyed), does nothing.
        let mi = NSMenuItem(title: t, action: nil, keyEquivalent: "")
        mi.toolTip = tip
        menu.addItem(mi)
      }
    }
    tail(menu)
  }

  func label(_ text: String, small: Bool = false) -> NSMenuItem {
    let mi = NSMenuItem(title: text, action: nil, keyEquivalent: "")
    mi.isEnabled = false
    if small {
      mi.attributedTitle = NSAttributedString(string: text, attributes: [
        .font: NSFont.menuFont(ofSize: NSFont.smallSystemFontSize),
        .foregroundColor: NSColor.secondaryLabelColor,
      ])
    }
    return mi
  }

  func tail(_ menu: NSMenu) {
    menu.addItem(.separator())
    if brain {
      let desk = NSMenuItem(title: "Open Desk", action: #selector(openDesk), keyEquivalent: "")
      desk.target = self
      menu.addItem(desk)
    }
    if !brain {
      let w = NSMenuItem(title: "Wallpaper", action: #selector(toggleWall), keyEquivalent: "")
      w.target = self
      w.state = wall.isOn ? .on : .off
      w.toolTip = "Show this Mac's work full screen, behind every window"
      menu.addItem(w)
    }
    let log = NSMenuItem(title: brain ? "Open daemon log" : "Open host log", action: #selector(openLog), keyEquivalent: "")
    log.target = self
    menu.addItem(log)
    let quit = NSMenuItem(title: "Quit", action: #selector(quit), keyEquivalent: "q")
    quit.target = self
    menu.addItem(quit)
  }

  @objc func openLog() {
    let path = brain ? (brainLogDir as NSString).appendingPathComponent("chronos.out.log") : (hostHome as NSString).appendingPathComponent("host.out.log")
    // Console follows the file as it grows; TextEdit is the fallback when Console is not there.
    for args in [["-a", "Console", path], ["-e", path]] {
      if openRun(args) { return }
    }
  }

  /// The Desk app the operator already has (scripts/build-app.sh), on its Desk page; the browser if not.
  @objc func openDesk() {
    for args in deskOpenArgs() {
      if openRun(args) { return }
    }
  }

  @objc func toggleWall() {
    if wall.isOn {
      try? FileManager.default.removeItem(atPath: wallFlag)
      wall.hide()
    } else {
      try? FileManager.default.createDirectory(atPath: hostHome, withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: wallFlag, contents: nil)
      wall.show()
      wall.update((feed as? Poller)?.status)
    }
  }

  // Exit 0: the LaunchAgent restarts the item only after a crash, so Quit means quit until next login.
  @objc func quit() { NSApp.terminate(nil) }
}

/// `/usr/bin/open <args>`, true when it worked.
func openRun(_ args: [String]) -> Bool {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  p.arguments = args
  guard (try? p.run()) != nil else { return false }
  p.waitUntilExit()
  return p.terminationStatus == 0
}

// ───────────── the wallpaper: this Mac's work, full screen, behind every window ─────────────
//
// "Is m2 working, and on what?" from across the room, without opening the Desk. A borderless window at
// the desktop's own level — above the picture, below the icons and every app — on every Space, that
// takes no clicks and no focus: it IS the wallpaper while it is on. Drawn natively from the same 3 s poll
// as the menu (no web view, no extra process), redrawn only when what it shows changes; the only motion
// is the working dots blinking once a second (see layoutPulses for why never a continuous animation).
//
// Off by default. On = the file <hostHome>/wallpaper exists (the menu's "Wallpaper" item writes and
// removes it), so `touch ~/.chronos-host/wallpaper` over SSH turns it on too. It never keeps the display
// awake: the Mac's own display sleep and screen lock stay exactly as they are.

let wallFlag = (hostHome as NSString).appendingPathComponent("wallpaper")
func wallOn() -> Bool { FileManager.default.fileExists(atPath: wallFlag) }

/// The Desk's dark theme (static/desk.html), so a phase reads the same colour on the wall as on a card.
func hex(_ v: Int) -> NSColor { NSColor(srgbRed: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1) }
let W_BG = hex(0x121614), W_INK = hex(0xE6ECE8), W_MUTED = hex(0x93A099), W_FAINT = hex(0x6B7671), W_LINE = hex(0x2B322E)
let W_WARN = hex(0xD9A83F)

func phaseColor(_ w: Work) -> NSColor {
  if w.needs_you == true && w.phase != "blocked" { return hex(0xB795F2) }
  switch w.phase ?? "" {
  case "blocked": return hex(0xE0705F)
  case "decide": return hex(0xB795F2)
  case "review": return hex(0x56B693)
  case "your_turn": return W_WARN
  case "waiting": return hex(0x86AEE6)
  case "working": return hex(0x5CC3D8)
  case "stalled": return W_MUTED
  default: return w.active ? hex(0x5CC3D8) : W_FAINT
  }
}

/// Working = what the dot pulses for: the brain says so, or (no word from the brain) output right now.
func wallWorking(_ w: Work) -> Bool { w.phase.map { $0 == "working" } ?? w.active }

/// Wall order: what needs the operator, then working, then the rest; oldest first within each.
func wallRank(_ w: Work) -> Int {
  if w.needs_you == true { return 0 }
  switch w.phase ?? (w.active ? "working" : "idle") {
  case "blocked", "decide": return 0
  case "working": return 1
  case "waiting": return 2
  case "review", "your_turn": return 3
  default: return 4
  }
}

/// The header's one line under the name. Pure.
func wallSummary(_ s: Status) -> String {
  let work = s.work ?? []
  if work.isEmpty { return "nothing running" }
  let needs = work.filter { wallRank($0) == 0 }.count
  let busy = work.filter { wallRank($0) != 0 && wallWorking($0) }.count
  var parts: [String] = []
  if needs > 0 { parts.append("\(needs) need\(needs == 1 ? "s" : "") you") }
  if busy > 0 { parts.append("\(busy) working") }
  let rest = work.count - needs - busy
  if rest > 0 { parts.append("\(rest) idle") }
  return parts.joined(separator: " · ")
}

/// Everything the wall shows, as text: the view redraws only when this changes — about once a minute
/// while nothing moves (the "12m" ticks), not on every 3 s poll. Pure.
func wallKey(_ s: Status?) -> String {
  guard let s = s else { return "down" }
  var k = "\(s.name ?? "")|\(s.linkView)|\(s.reason ?? "")|\(s.since.map(ago) ?? "")"
  for w in s.work ?? [] {
    k += "\n\(w.repo ?? "~")|\(w.kind)|\(w.backend)|\(w.phase ?? "")|\(w.word ?? "")|\(w.line ?? "")|\(w.needs_you == true)|\(w.active)|\(ago(w.started_at))"
  }
  return k
}

final class WallView: NSView {
  var status: Status? { didSet { needsDisplay = true } }
  /// Where content may go, in this view's coordinates: the screen minus the menu bar and the Dock.
  var safe: NSRect = .zero { didSet { needsDisplay = true } }
  private var pulses: [CALayer] = []
  /// Where draw() put each working dot; the pulse layers follow it, outside draw().
  private var dots: [(NSPoint, NSColor)] = []
  private var pulsed = ""

  override var isFlipped: Bool { true }
  override var isOpaque: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
  }
  required init?(coder: NSCoder) { fatalError() }

  private func text(_ s: String, _ size: CGFloat, _ weight: NSFont.Weight, _ color: NSColor, mono: Bool = false, kern: CGFloat = 0) -> NSAttributedString {
    let ps = NSMutableParagraphStyle()
    ps.lineBreakMode = .byTruncatingTail
    let font = mono ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight) : NSFont.systemFont(ofSize: size, weight: weight)
    return NSAttributedString(string: s, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: ps, .kern: kern])
  }

  private func draw(_ a: NSAttributedString, at p: NSPoint, width: CGFloat) {
    a.draw(with: NSRect(x: p.x, y: p.y, width: max(0, width), height: a.size().height + 2), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
  }

  override func draw(_ dirty: NSRect) {
    W_BG.setFill()
    bounds.fill()
    dots = []
    let r = safe.isEmpty ? bounds : safe
    // Type scales with the screen, so a 14" laptop and a 27" display both read from across the room.
    let k = max(0.8, min(1.6, r.width / 1500))
    guard let s = status else {
      if !pulsed.isEmpty { pulsed = ""; DispatchQueue.main.async { [weak self] in self?.layoutPulses() } }
      let mark = hourglass(.down, height: 120 * k, ink: W_FAINT, stroke: 3 * k)
      mark.draw(in: NSRect(x: r.midX - mark.size.width / 2, y: r.midY - 110 * k, width: mark.size.width, height: mark.size.height))
      let t = text("Chronos host is not running", 30 * k, .medium, W_MUTED)
      draw(t, at: NSPoint(x: r.midX - t.size().width / 2, y: r.midY + 40 * k), width: t.size().width + 4)
      return
    }
    let work = (s.work ?? []).enumerated().sorted { (wallRank($0.element), $0.offset) < (wallRank($1.element), $1.offset) }.map { $0.element }
    let x0 = r.minX + r.width * 0.08
    let x1 = r.maxX - r.width * 0.08
    var y = r.minY + r.height * 0.10
    let link = s.linkView
    let anyWorking = work.contains(where: wallWorking)

    // Header: the mark, the computer's name, one line of counts.
    let look: Look = link != "online" ? .alert : anyWorking ? .working : .idle
    let mark = hourglass(look == .alert ? .idle : look, height: 64 * k, ink: look == .working ? SLATE : W_MUTED, stroke: 2.2 * k)
    mark.draw(in: NSRect(x: x0, y: y, width: mark.size.width, height: mark.size.height))
    let tx = x0 + mark.size.width + 26 * k
    draw(text(s.name ?? "host", 46 * k, .semibold, W_INK), at: NSPoint(x: tx, y: y - 6 * k), width: x1 - tx)
    draw(text(wallSummary(s), 22 * k, .regular, W_MUTED), at: NSPoint(x: tx, y: y + 48 * k), width: x1 - tx)
    y += 64 * k + 30 * k
    if link != "online" {
      var why = "⚠  \(linkWord(link))"
      if let since = s.since { why += " · \(ago(since))" }
      if let reason = s.reason { why += " — \(reason)" }
      draw(text(why, 19 * k, .medium, W_WARN), at: NSPoint(x: x0, y: y), width: x1 - x0)
      y += 34 * k
    }
    W_LINE.setFill()
    NSRect(x: x0, y: y, width: x1 - x0, height: 1).fill()
    y += 34 * k

    if work.isEmpty { return } // the header already says "nothing running"; less is the point
    // One row per terminal or run: dot, repo, what it is doing, how long. Two lines, sized to be read
    // from a few metres; as many as fit, then "+N more".
    let rowH = 92 * k
    let fit = max(1, Int((r.maxY - y - 40 * k) / rowH))
    let shown = work.count > fit ? Array(work.prefix(fit - 1)) : work
    for w in shown {
      let c = phaseColor(w)
      let dotD = 14 * k
      let dc = NSPoint(x: x0 + dotD / 2, y: y + 20 * k)
      c.setFill()
      NSBezierPath(ovalIn: NSRect(x: dc.x - dotD / 2, y: dc.y - dotD / 2, width: dotD, height: dotD)).fill()
      if wallWorking(w) { dots.append((dc, c)) }
      let lx = x0 + dotD + 22 * k
      let when = text(ago(w.started_at), 20 * k, .regular, W_FAINT, mono: true)
      let whenW = when.size().width
      draw(when, at: NSPoint(x: x1 - whenW, y: y + 4 * k), width: whenW + 4)
      let repo = text(w.repo ?? "~", 28 * k, .semibold, W_INK)
      let repoW = min(repo.size().width, (x1 - lx) * 0.45)
      draw(repo, at: NSPoint(x: lx, y: y), width: repoW + 2)
      let word = (w.word ?? (w.active ? "working" : "idle")).uppercased()
      draw(text(word, 15 * k, .bold, c, kern: 1.4 * k), at: NSPoint(x: lx + repoW + 18 * k, y: y + 10 * k), width: x1 - whenW - lx - repoW - 40 * k)
      let line = w.line ?? (w.kind == "run" ? "headless run · \(w.backend)" : w.backend)
      draw(text(line, 21 * k, .regular, w.line == nil ? W_FAINT : W_MUTED), at: NSPoint(x: lx, y: y + 40 * k), width: x1 - lx)
      y += rowH
    }
    if shown.count < work.count {
      draw(text("+\(work.count - shown.count) more", 20 * k, .regular, W_FAINT), at: NSPoint(x: x0 + 36 * k, y: y), width: x1 - x0)
    }
    let key = dots.map { "\($0.0.x),\($0.0.y),\($0.1)" }.joined(separator: ";")
    if key != pulsed {
      pulsed = key
      // Layers change after this pass, never during it.
      DispatchQueue.main.async { [weak self] in self?.layoutPulses() }
    }
  }

  /// The blink: working dots dim and come back once a second, like the Desk's working chip. A discrete
  /// toggle of a dot-sized layer, never a running animation: a 60 fps pulse here kept the window server
  /// compositing the whole screen-sized window (measured ~40% of a core on a 2560×1440 display), this is
  /// two tiny repaints a second. No working dot, no timer.
  private var blink: Timer?
  private func layoutPulses() {
    guard let root = layer else { return }
    for l in pulses { l.removeFromSuperlayer() }
    pulses = []
    blink?.invalidate()
    blink = nil
    let list = status == nil ? [] : dots
    if list.isEmpty || window == nil { return }
    let k = max(0.8, min(1.6, (safe.isEmpty ? bounds : safe).width / 1500))
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for (p, _) in list {
      let d = 14 * k + 2
      let l = CALayer()
      // A layer-backed flipped view still hands Core Animation bottom-up coordinates: flip y by hand.
      let y = root.isGeometryFlipped ? p.y : bounds.height - p.y
      l.frame = CGRect(x: p.x - d / 2, y: y - d / 2, width: d, height: d)
      l.cornerRadius = d / 2
      l.backgroundColor = W_BG.withAlphaComponent(0.65).cgColor
      l.isHidden = true
      root.addSublayer(l)
      pulses.append(l)
    }
    CATransaction.commit()
    let t = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
      guard let self = self else { return }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      for l in self.pulses { l.isHidden.toggle() }
      CATransaction.commit()
    }
    t.tolerance = 0.2
    RunLoop.main.add(t, forMode: .common)
    blink = t
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil { blink?.invalidate(); blink = nil }
  }
}

/// The window(s). One on the screen with the menu bar; rebuilt when screens change.
final class Wall {
  private var window: NSWindow?
  private var view: WallView?
  private var last: Status?
  private var screenObs: NSObjectProtocol?

  var isOn: Bool { window != nil }

  func show() {
    if window != nil { return }
    guard let screen = NSScreen.screens.first else { return }
    let w = NSWindow(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false)
    w.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)))
    w.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenNone]
    w.ignoresMouseEvents = true
    w.isOpaque = true
    w.hasShadow = false
    w.backgroundColor = W_BG
    w.isReleasedWhenClosed = false
    w.animationBehavior = .none
    let v = WallView(frame: NSRect(origin: .zero, size: screen.frame.size))
    w.contentView = v
    w.setFrame(screen.frame, display: false)
    window = w
    view = v
    place(screen)
    v.status = last
    key = wallKey(last)
    w.orderFront(nil)
    screenObs = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self = self, let s = NSScreen.screens.first else { return }
      self.window?.setFrame(s.frame, display: false)
      self.place(s)
    }
  }

  func hide() {
    window?.orderOut(nil)
    window = nil
    view = nil
    if let o = screenObs { NotificationCenter.default.removeObserver(o) }
    screenObs = nil
  }

  private var key: String?

  func update(_ s: Status?) {
    last = s
    let k = wallKey(s)
    if k == key { return }
    key = k
    view?.status = s
  }

  /// The safe area: the screen's visible frame (no menu bar, no Dock), in the view's flipped coordinates.
  private func place(_ screen: NSScreen) {
    guard let v = view else { return }
    let f = screen.frame, vf = screen.visibleFrame
    v.frame = NSRect(origin: .zero, size: f.size)
    v.safe = NSRect(x: vf.minX - f.minX, y: f.maxY - vf.maxY, width: vf.width, height: vf.height)
  }
}

/// `--wall-png <file> [WxH]`: one poll, then the wallpaper as it would look, written as a PNG. How tests
/// (and a person without the host's screen) see what the wall draws from the real status.
func wallPNG(_ file: String, _ size: String?) -> Int32 {
  _ = NSApplication.shared
  let feed = Poller()
  var done = false
  feed.onChange = { done = true }
  feed.tick()
  let deadline = Date().addingTimeInterval(20)
  while !done && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
  let dims = (size ?? "1512x982").split(separator: "x").compactMap { Double($0) }
  let sz = NSSize(width: dims.count == 2 ? dims[0] : 1512, height: dims.count == 2 ? dims[1] : 982)
  let v = WallView(frame: NSRect(origin: .zero, size: sz))
  v.safe = NSRect(x: 0, y: 37, width: sz.width, height: sz.height - 37 - 80) // a menu bar and a Dock
  v.status = feed.status
  guard let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { return 1 }
  v.cacheDisplay(in: v.bounds, to: rep)
  guard let png = rep.representation(using: .png, properties: [:]) else { return 1 }
  do { try png.write(to: URL(fileURLWithPath: file)) } catch { return 1 }
  return 0
}

// ───────────── brain mode: the whole fleet, from the daemon (src/hostlink/bar.ts) ─────────────

struct BarItem: Decodable {
  let kind: String
  let id8: String
  let repo: String?
  let title: String?
  let backend: String
  let active: Bool
  let started_at: Double
  let last_output_at: Double
}

struct Computer: Decodable {
  let id: String
  let name: String
  let is_brain: Bool
  let connected: Bool
  let since: Double?
  let working: Int
  let total: Int
  let items: [BarItem]
}

struct Totals: Decodable { let working: Int; let total: Int }
struct Fleet: Decodable { let computers: [Computer]; let totals: Totals }

enum BrainState {
  case ok(Fleet)
  /// Nothing answers (the daemon is down or restarting), or it answered with something else.
  case down
  /// It answered 401/403 even with a freshly read token: the file is missing or stale.
  case refused
}

let env = ProcessInfo.processInfo.environment
func envOr(_ k: String, _ d: String) -> String { (env[k].flatMap { $0.isEmpty ? nil : $0 }) ?? d }
let userHome = NSHomeDirectory() as NSString
/// The install writes these into the LaunchAgent (paths and a port — nothing secret).
let mcHome = envOr("CHRONOS_MC_HOME", userHome.appendingPathComponent(".mc"))
let brainRepo = envOr("CHRONOS_REPO", userHome.appendingPathComponent("chronos"))
let brainLogDir = envOr("CHRONOS_LOG_DIR", userHome.appendingPathComponent("chronos"))
let brainPort: Int = Int(envOr("CHRONOS_PORT", "7777")).flatMap { $0 > 0 && $0 < 65536 ? $0 : nil } ?? 7777

/// Where the admin token lives, in the order they are tried. Read, never stored anywhere else.
func tokenFiles() -> [String] {
  [(mcHome as NSString).appendingPathComponent(".admin-token"), (brainRepo as NSString).appendingPathComponent(".admin-token")]
}

func readAdminToken() -> String? {
  if let t = env["CHRONOS_ADMIN_TOKEN"], !t.isEmpty { return t }
  for f in tokenFiles() {
    if let raw = try? String(contentsOfFile: f, encoding: .utf8) {
      let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !t.isEmpty { return t }
    }
  }
  return nil
}

/// `open` arguments for "Open Desk": the Desk app on /desk when it is built, else the browser.
func deskOpenArgs() -> [[String]] {
  let app = (mcHome as NSString).appendingPathComponent("mc-app.app")
  let web = ["http://localhost:\(brainPort)/desk"]
  return FileManager.default.fileExists(atPath: app) ? [["-a", app, "--args", "/desk"], web] : [web]
}

final class BrainPoller: Feed {
  private let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.timeoutIntervalForRequest = 2
    c.requestCachePolicy = .reloadIgnoringLocalCacheData
    c.connectionProxyDictionary = [:] // loopback, never through a system proxy
    return URLSession(configuration: c)
  }()
  private var token: String?
  private var busy = false
  /// nil until the first poll answers.
  private(set) var state: BrainState?
  var onChange: () -> Void = {}
  var label: String { "Chronos" }

  func tick() {
    if busy { return }
    busy = true
    if token == nil { token = readAdminToken() }
    fetch(retry: true)
  }

  private func fetch(retry: Bool) {
    guard let url = URL(string: "http://127.0.0.1:\(brainPort)/api/hosts/bar") else { return finish(.down) }
    var req = URLRequest(url: url)
    if let t = token { req.setValue(t, forHTTPHeaderField: "x-mc-admin") }
    session.dataTask(with: req) { data, resp, _ in
      let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
      DispatchQueue.main.async {
        if code == 200, let data = data, let f = try? JSONDecoder().decode(Fleet.self, from: data) { return self.finish(.ok(f)) }
        // The daemon's admin gate answers 403 (api.ts requireAdmin); 401 is accepted too. The token may
        // have rotated since it was read: read the file again and try once more, right away.
        if code == 401 || code == 403 {
          if retry { self.token = readAdminToken(); return self.fetch(retry: false) }
          return self.finish(.refused)
        }
        self.finish(.down)
      }
    }.resume()
  }

  private func finish(_ s: BrainState) {
    state = s
    busy = false
    onChange()
  }

  func title() -> (look: Look, title: String, tooltip: String, dim: Bool) { brainTitleView(state) }
  func rows() -> [Row] { brainMenuRows(state) }
}

/// Computers that have live work but no link: the brain cannot see those agents, so it says so.
func stranded(_ f: Fleet) -> [Computer] { f.computers.filter { !$0.is_brain && !$0.connected && $0.total > 0 } }

/// What the title shows for the fleet (nil = no answer yet). Pure: `--brain --print` uses it too.
func brainTitleView(_ st: BrainState?) -> (look: Look, title: String, tooltip: String, dim: Bool) {
  guard case .ok(let f)? = st else {
    if case .refused? = st { return (.down, " –", "Chronos daemon refused the admin token", true) }
    return (.down, " –", "Chronos daemon is not answering on 127.0.0.1:\(brainPort)", true)
  }
  let w = f.totals.working
  let count = w > 0 ? " \(w)" : ""
  let off = stranded(f)
  if !off.isEmpty {
    let names = off.map { $0.name }.joined(separator: ", ")
    return (.alert, count, "\(names) offline with work on \(off.count == 1 ? "it" : "them") · \(w) working elsewhere", false)
  }
  let tip = f.totals.total == 0 ? "Chronos · nothing running" : "Chronos · \(w) working of \(f.totals.total)"
  return (w > 0 ? .working : .idle, count, tip, false)
}

/// Rows per computer before "+N more": the menu is a glance, the Desk is the list.
let MAX_ROWS = 8

func clipped(_ s: String, _ n: Int = 48) -> String { s.count > n ? String(s.prefix(n - 1)) + "…" : s }

/// The menu's rows above "Open Desk" / "Open daemon log" / "Quit". Pure, like brainTitleView.
func brainMenuRows(_ st: BrainState?) -> [Row] {
  guard case .ok(let f)? = st else {
    if case .refused? = st {
      return [.header("Chronos · admin token refused"), .note("Tried \(tokenFiles().joined(separator: ", "))")]
    }
    return [.header("Chronos · daemon not answering"), .note("Nothing answers on 127.0.0.1:\(brainPort)")]
  }
  var rows: [Row] = []
  for (i, c) in f.computers.enumerated() {
    if i > 0 { rows.append(.separator) }
    var head = c.is_brain ? "This Mac" : "\(c.name) · \(c.connected ? "connected" : "offline")"
    if !c.connected, let since = c.since { head += " · \(ago(since))" }
    head += c.total == 0 ? " · nothing running" : " · \(c.working) working"
    rows.append(.header(head))
    for w in c.items.prefix(MAX_ROWS) {
      // "● open the rollback PR — claude-code · 12m": filled = producing output right now, hollow = idle.
      let what = clipped(w.title ?? w.repo ?? "~")
      rows.append(.work("\(w.active ? "●" : "○")  \(what) — \(w.backend) · \(ago(w.started_at))",
                        "\(w.kind) \(w.id8)\(w.repo.map { " · \($0)" } ?? "") · last output \(ago(w.last_output_at)) ago"))
    }
    if c.total > MAX_ROWS { rows.append(.note("+\(c.total - MAX_ROWS) more")) }
  }
  return rows
}

/// `--render <dir>`: every look as PNG at 1x and 2x, on a light and a dark menu bar. A template image is
/// inked the way the menu bar does it (black on light, white on dark), so the files show what a person sees.
func renderPreviews(to dir: String) -> Int32 {
  try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
  let looks: [(String, Look)] = [("working", .working), ("idle", .idle), ("alert", .alert), ("down", .down)]
  for (name, look) in looks {
    for (bar, bg, fg) in [("light", NSColor(white: 0.93, alpha: 1), NSColor.black), ("dark", NSColor(white: 0.16, alpha: 1), NSColor.white)] {
      for scale in [1, 2] {
        let img = hourglass(look)
        let px = NSSize(width: (img.size.width + 8) * CGFloat(scale), height: 22 * CGFloat(scale))
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(px.width), pixelsHigh: Int(px.height), bitsPerSample: 8,
                                         samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        else { return 1 }
        rep.size = NSSize(width: px.width / CGFloat(scale), height: 22)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        bg.setFill()
        NSRect(origin: .zero, size: rep.size).fill()
        let r = NSRect(x: 4, y: 3, width: img.size.width, height: img.size.height)
        if img.isTemplate {
          // What the menu bar does with a template: its alpha, filled with the bar's ink.
          let tinted = NSImage(size: img.size, flipped: false) { rect in
            img.draw(in: rect)
            fg.set()
            rect.fill(using: .sourceIn)
            return true
          }
          tinted.draw(in: r, from: .zero, operation: .sourceOver, fraction: look == .down ? 0.45 : 1)
        } else {
          img.draw(in: r)
        }
        NSGraphicsContext.restoreGraphicsState()
        guard let png = rep.representation(using: .png, properties: [:]) else { return 1 }
        let file = (dir as NSString).appendingPathComponent("\(name)-\(bar)@\(scale)x.png")
        do { try png.write(to: URL(fileURLWithPath: file)) } catch { return 1 }
      }
    }
  }
  return 0
}

/// `--print`: one poll, then what the item would show, as text — the title, its tooltip, the menu rows.
/// How tests check the Swift side reads the status the TypeScript side serves. With --brain, the fleet.
func printOnce(_ feed: Feed) -> Int32 {
  var done = false
  feed.onChange = { done = true }
  feed.tick()
  let deadline = Date().addingTimeInterval(20)
  while !done && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
  let v = feed.title()
  print("title: \(v.look)\(v.title)\(v.dim ? " (dimmed)" : "")")
  print("tooltip: \(v.tooltip)")
  for r in feed.rows() {
    switch r {
    case .header(let t): print(t)
    case .note(let t): print("  \(t)")
    case .separator: print("---")
    case .work(let t, _): print(t)
    }
  }
  return 0
}

// `--brain` picks the mode (the brain's LaunchAgent passes it); it combines with --print.
var args = Array(CommandLine.arguments.dropFirst())
let brainMode = args.contains("--brain")
args.removeAll { $0 == "--brain" }
if args.count >= 2 && args[0] == "--render" { exit(renderPreviews(to: args[1])) }
if args.count >= 1 && args[0] == "--print" { exit(printOnce(brainMode ? BrainPoller() : Poller())) }
if args.count >= 2 && args[0] == "--wall-png" { exit(wallPNG(args[1], args.count >= 3 ? args[2] : nil)) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory) // no Dock icon, no app menu
let bar = Bar(brain: brainMode)
app.run()
