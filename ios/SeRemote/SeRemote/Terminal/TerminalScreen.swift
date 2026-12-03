import SwiftTerm
import SwiftUI
import UIKit

struct TerminalScreen: UIViewRepresentable {
    @Environment(\.remoteDeviceLink) private var deviceLink
    @Environment(\.colorScheme) private var colorScheme
    private var allowsInput: Bool { deviceLink?.allows("terminal.input") ?? true }

    var terminalId: String
    var hostCols: Int
    var lockToHostCols: Bool
    /// The grid the host replay about to be fed was authored at. `nil` when the
    /// canvas is not carrying a replay (a resume) or the host did not state it.
    var replayGrid: TerminalReplayGrid? = nil
    var textScale: CGFloat
    var onSend: (String) -> Void
    var onResize: (Int, Int) -> Void
    /// Installs the store's feed for this canvas. The owner identifies this
    /// exact mount, so a teardown that races a newer mount can never clear the
    /// newer feed.
    var onReady: (@MainActor (TerminalCanvasOwner, @escaping @MainActor (Data, Bool) -> Void) -> Void)
    /// Called when SwiftUI dismantles this canvas: the store must stop routing
    /// host output into a view that no longer exists.
    var onTeardown: (@MainActor (TerminalCanvasOwner) -> Void)? = nil
    var onTextScaleChange: (CGFloat, Bool) -> Void
    var focusToken: UInt64 = 0
    var blurToken: UInt64 = 0
    var scrollToken: UInt64 = 0
    var scrollCommand: TerminalScrollCommand = .bottom
    var onScrolledBackChange: ((Bool) -> Void)? = nil
    /// Latest measured host RTT in milliseconds, used to adapt TUI scroll
    /// batching and momentum decay to current link conditions.
    var currentRTTMs: Int? = nil
    /// Drops queued unsent scroll bytes when a TUI pan reverses direction or
    /// stops cleanly, preventing stale scroll ticks from draining after lift.
    var onDiscardPendingScrollInput: (() -> Void)? = nil
    /// The workbench's keyboard accessory row. `nil` keeps the historical
    /// behavior (no accessory); the hosting controller is retained by the
    /// coordinator so the row cannot be deallocated while the keyboard is up.
    var inputAccessory: AnyView? = nil
    /// Height the hosted accessory row needs. It grows while an IME
    /// composition preview is showing and returns to the base row height when
    /// the composition commits.
    var inputAccessoryHeight: CGFloat = 50
    /// Reports the live IME composition string (pinyin/candidates) so the
    /// workbench can render it above the accessory keys. Empty when idle.
    var onMarkedTextChanged: ((String) -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(onSend: onSend, onResize: onResize, onTextScaleChange: onTextScaleChange)
    }

    func makeUIView(context: Context) -> PhoneTerminalView {
        let view = PhoneTerminalView(frame: .zero)
        view.configureMobileModeIfNeeded()
        applyTheme(to: view, coordinator: context.coordinator)
        view.allowsInput = allowsInput
        context.coordinator.allowsInput = allowsInput
        context.coordinator.onScrolledBackChange = onScrolledBackChange
        view.onSendRawInput = { [weak coordinator = context.coordinator] text in
            guard let coordinator, coordinator.allowsInput else { return }
            coordinator.onSend(text)
        }
        view.terminalDelegate = context.coordinator
        view.inputAccessoryView = nil
        view.onMarkedTextChanged = onMarkedTextChanged
        context.coordinator.accessoryHeight = inputAccessoryHeight
        context.coordinator.installAccessory(inputAccessory, on: view)
        view.hostCols = hostCols
        view.lockToHostCols = lockToHostCols
        view.textScale = textScale
        view.currentRTTMs = currentRTTMs
        view.onDiscardPendingScrollInput = onDiscardPendingScrollInput
        view.onTextScaleChange = { scale, settled in
            context.coordinator.onTextScaleChange(scale, settled)
        }
        context.coordinator.attach(view)
        context.coordinator.replayGrid = replayGrid
        context.coordinator.onTeardown = onTeardown
        // Buffered output is not replayed here: `onReady` installs the feed and
        // drains the backlog in the same synchronous step, so no byte can fall
        // between the snapshot this struct captured and the installed feed.
        // The coordinator holds those bytes until the canvas has fitted to its
        // own grid: this view was created at a zero size, so SwiftTerm still
        // owns its 80x25 startup grid, and a takeover replay painted there
        // outlives the shrink inside the alternate buffer.
        onReady(TerminalCanvasOwner(context.coordinator)) { data, reset in
            context.coordinator.receive(data, reset: reset, into: view)
        }
        return view
    }

    /// SwiftUI removed this canvas. Drop the bytes held for a layout pass, the
    /// keyboard accessory enclosure and the feed itself: an unmounted emulator
    /// must not keep receiving host output, and the store must not retain it
    /// through the feed closure.
    static func dismantleUIView(_ uiView: PhoneTerminalView, coordinator: Coordinator) {
        uiView.terminalDelegate = nil
        uiView.onSendRawInput = nil
        uiView.onTextScaleChange = nil
        uiView.onDiscardPendingScrollInput = nil
        uiView.onMarkedTextChanged = nil
        uiView.cancelPendingScroll()
        coordinator.teardown()
        coordinator.onTeardown?(TerminalCanvasOwner(coordinator))
        coordinator.onTeardown = nil
    }

    /// SwiftTerm paints its own opaque surface (black / grey by default), so the
    /// palette must reach the view itself or a light appearance keeps a black
    /// terminal. Re-applied only when the effective scheme changes, so a live
    /// Light/Dark switch repaints without touching the emulator's content.
    private func applyTheme(to view: PhoneTerminalView, coordinator: Coordinator) {
        let mode = SeThemeMode.resolved(colorScheme: colorScheme)
        guard coordinator.appliedThemeMode != mode else { return }
        coordinator.appliedThemeMode = mode
        let canvas = UIColor(mode.palette.terminalCanvas)
        view.nativeBackgroundColor = canvas
        view.nativeForegroundColor = UIColor(mode.palette.terminalInk)
        view.backgroundColor = canvas
        view.layer.backgroundColor = canvas.cgColor
        let ansi = SePalette.terminalAnsiHexes(for: mode).map { hex in
            SwiftTerm.Color(
                red8: UInt16((hex >> 16) & 0xFF),
                green8: UInt16((hex >> 8) & 0xFF),
                blue8: UInt16(hex & 0xFF)
            )
        }
        view.installColors(ansi)
    }

    func updateUIView(_ uiView: PhoneTerminalView, context: Context) {
        context.coordinator.replayGrid = replayGrid
        // A canvas mounted without a size report still must not hold the replay
        // forever; a laid-out view is enough to interpret it at its own width.
        context.coordinator.flushFeedIfFitted(uiView)
        applyTheme(to: uiView, coordinator: context.coordinator)
        uiView.configureMobileModeIfNeeded()
        uiView.allowsInput = allowsInput
        uiView.currentRTTMs = currentRTTMs
        uiView.onDiscardPendingScrollInput = onDiscardPendingScrollInput
        context.coordinator.allowsInput = allowsInput
        context.coordinator.onSend = onSend
        context.coordinator.onResize = onResize
        context.coordinator.onTextScaleChange = onTextScaleChange
        context.coordinator.onScrolledBackChange = onScrolledBackChange
        uiView.onSendRawInput = { [weak coordinator = context.coordinator] text in
            guard let coordinator, coordinator.allowsInput else { return }
            coordinator.onSend(text)
        }
        uiView.terminalDelegate = context.coordinator
        // hostCols only drives the desktop column fit; assigning it in phone
        // mode would invalidate the fit on every host reply for no gain.
        uiView.lockToHostCols = lockToHostCols
        if lockToHostCols {
            uiView.hostCols = max(hostCols, 20)
        }
        uiView.textScale = textScale
        uiView.onTextScaleChange = { scale, settled in
            context.coordinator.onTextScaleChange(scale, settled)
        }
        uiView.onMarkedTextChanged = onMarkedTextChanged
        // The workbench supplies an accessory row; every other surface keeps
        // the historical nil so no keyboard strip appears unexpectedly.
        context.coordinator.accessoryHeight = inputAccessoryHeight
        context.coordinator.installAccessory(inputAccessory, on: uiView)
        if inputAccessory == nil, uiView.inputAccessoryView != nil {
            uiView.inputAccessoryView = nil
        }
        if blurToken != context.coordinator.lastBlurToken {
            context.coordinator.lastBlurToken = blurToken
            DispatchQueue.main.async { [weak uiView] in
                guard let uiView, uiView.isFirstResponder else { return }
                _ = uiView.resignFirstResponder()
            }
        }
        if focusToken != context.coordinator.lastFocusToken {
            context.coordinator.lastFocusToken = focusToken
            DispatchQueue.main.async { [weak uiView] in
                guard let uiView, uiView.window != nil, uiView.allowsInput else { return }
                if !uiView.isFirstResponder {
                    _ = uiView.becomeFirstResponder()
                }
            }
        }
        if scrollToken != context.coordinator.lastScrollToken {
            context.coordinator.lastScrollToken = scrollToken
            let command = scrollCommand
            DispatchQueue.main.async { [weak uiView] in
                uiView?.performScrollCommand(command)
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, TerminalViewDelegate {
        var onSend: (String) -> Void
        var onResize: (Int, Int) -> Void
        var onTextScaleChange: (CGFloat, Bool) -> Void
        var onScrolledBackChange: ((Bool) -> Void)?
        var lastFocusToken: UInt64 = 0
        var allowsInput = true
        var lastBlurToken: UInt64 = 0
        var lastScrollToken: UInt64 = 0
        private var lastScrolledBack: Bool?
        var appliedThemeMode: SeThemeMode?
        /// Set by `makeUIView`; the static dismantle hook has only the
        /// coordinator, not the representable struct.
        var onTeardown: (@MainActor (TerminalCanvasOwner) -> Void)?
        private var lastCols = 0
        private var lastRows = 0
        /// Grid the host replay was authored at, supplied by the surface.
        var replayGrid: TerminalReplayGrid?
        /// Bytes that arrived before this canvas owned a grid. The store hands
        /// the whole buffered replay over at mount, when SwiftTerm is still on
        /// its 80x25 startup grid; painting it there authors the screen at a
        /// grid the canvas is about to leave.
        private var pendingFeed = Data()
        /// The held replay starts mid-sequence (the host dropped history).
        /// Clear the emulator's state before those bytes are interpreted.
        private var pendingFeedNeedsReset = false
        /// True once the replay was applied at the canvas's own grid. From then
        /// on host bytes are live and go straight to the emulator.
        private(set) var didApplyReplay = false
        /// A canvas that never reports a size must not buffer without bound.
        private static let maxPendingFeed = 4 * 1024 * 1024
        /// ESC c (RIS): full terminal reset. A gapped replay begins inside an
        /// escape sequence or a text run authored at an unknown screen state;
        /// interpreting it on top of whatever the emulator holds can leave a
        /// corrupted buffer that no later repaint repairs.
        nonisolated static let gappedReplayReset = "\u{1b}c"
        /// Strong ownership: UIKit holds the accessory view weakly enough that
        /// a dropped hosting controller would blank the strip mid-typing.
        private var accessoryContainer: UIInputView?
        private var accessoryHost: UIHostingController<AnyView>?
        /// Height the hosted row needs; grows while the IME preview is shown.
        var accessoryHeight: CGFloat = 50
        private var pendingAccessoryContent: AnyView?
        private var accessoryUpdateScheduled = false

        init(
            onSend: @escaping (String) -> Void,
            onResize: @escaping (Int, Int) -> Void,
            onTextScaleChange: @escaping (CGFloat, Bool) -> Void
        ) {
            self.onSend = onSend
            self.onResize = onResize
            self.onTextScaleChange = onTextScaleChange
        }

        func attach(_ view: TerminalView) {
            // Seed sentinels, not the view's current grid: a freshly created
            // view still reports SwiftTerm's default 80x24 before its first
            // layout fit. Seeding the real values would swallow the first
            // sizeChanged when the fitted grid happens to equal 80x24 — and
            // that report is the only thing that arms the takeover push.
            lastCols = 0
            lastRows = 0
        }

        /// Release everything this canvas held for a replay that will now never
        /// be painted, and the accessory hosting controller.
        func teardown() {
            pendingFeed = Data()
            pendingFeedNeedsReset = false
            didApplyReplay = false
            accessoryHost = nil
            accessoryContainer = nil
            pendingAccessoryContent = nil
            accessoryUpdateScheduled = false
        }

        /// Host output for this canvas. Everything before the canvas owns a
        /// grid is held back: the replay's cursor moves and wraps are relative
        /// to the grid it was authored at, and the phone's fitted grid is only
        /// known after the first layout pass.
        ///
        /// `reset` means the stream starts mid-sequence: the emulator is reset
        /// first, and any pre-gap bytes still held for layout are discarded
        /// because they belong to the truncated prefix.
        func receive(_ data: Data, reset: Bool = false, into view: PhoneTerminalView) {
            if didApplyReplay {
                if reset { applyReplayReset(into: view) }
                view.feed(byteArray: [UInt8](data)[...])
                return
            }
            if reset {
                pendingFeed.removeAll(keepingCapacity: true)
                pendingFeedNeedsReset = true
            }
            pendingFeed.append(data)
            if pendingFeed.count > Self.maxPendingFeed {
                applyPendingFeed(into: view)
            }
        }

        /// Apply the held replay once the canvas has a real, laid-out grid.
        /// SwiftTerm resizes the emulator before it reports `sizeChanged`, so
        /// at this point the bytes are interpreted at the width the user sees.
        func flushFeedIfFitted(_ view: PhoneTerminalView) {
            guard !didApplyReplay,
                  view.bounds.width > 8,
                  view.bounds.height > 8
            else { return }
            applyPendingFeed(into: view)
        }

        private func applyPendingFeed(into view: PhoneTerminalView) {
            didApplyReplay = true
            if pendingFeedNeedsReset {
                pendingFeedNeedsReset = false
                applyReplayReset(into: view)
            }
            guard !pendingFeed.isEmpty else { return }
            let data = pendingFeed
            pendingFeed = Data()
            view.feed(byteArray: [UInt8](data)[...])
            dropDesktopFrameIfNeeded(in: view)
        }

        /// Clear every mode, buffer and cursor the evicted prefix had set, so
        /// a replay that starts mid-stream cannot corrupt the screen.
        private func applyReplayReset(into view: PhoneTerminalView) {
            view.feed(text: Self.gappedReplayReset)
            HostLog.session.info("Reset the canvas for a gapped replay")
        }

        /// A replay authored at another grid cannot rebuild a full-screen
        /// program. SwiftTerm's alternate buffer is neither reflowed nor trimmed
        /// when the canvas shrinks from the desktop grid to the phone grid, so
        /// the desktop-laid-out frame stays in the buffer and the program's
        /// next (incremental) repaint only overwrites part of it: broken lines
        /// and a mix of old and new content. Drop that frame instead; the fit
        /// below resizes the PTY, and the program repaints on SIGWINCH.
        ///
        /// The normal buffer keeps its replay: it is reflowed to the new width,
        /// so shell scrollback survives a takeover.
        private func dropDesktopFrameIfNeeded(in view: PhoneTerminalView) {
            guard let replayGrid else { return }
            let terminal = view.getTerminal()
            guard terminal.isCurrentBufferAlternate else { return }
            guard terminal.cols != replayGrid.cols || terminal.rows != replayGrid.rows else { return }
            // Through the view, so the cleared screen is queued for display
            // instead of waiting for the next host byte.
            view.feed(text: Self.takeoverScreenHygiene)
            HostLog.session.info("Dropped a takeover frame authored at another grid")
        }

        /// Origin mode off, scroll region reset, SGR reset, clear, home. The
        /// program's repaint after the takeover resize owns the screen again.
        private static let takeoverScreenHygiene = "\u{1b}[?6l\u{1b}[r\u{1b}[0m\u{1b}[2J\u{1b}[H"

        /// Mount or refresh the terminal's keyboard accessory row inside a
        /// proper `UIInputView`. Deferring `rootView` updates keeps SwiftUI from
        /// mutating a nested `UIHostingController` during the parent's `updateUIView`.
        func installAccessory(_ content: AnyView?, on view: PhoneTerminalView) {
            guard let content else {
                if accessoryHost != nil || accessoryContainer != nil {
                    accessoryHost = nil
                    accessoryContainer = nil
                    pendingAccessoryContent = nil
                    view.inputAccessoryView = nil
                }
                return
            }
            let height = max(44, accessoryHeight)
            if accessoryHost != nil {
                pendingAccessoryContent = content
                guard !accessoryUpdateScheduled else { return }
                accessoryUpdateScheduled = true
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.accessoryUpdateScheduled = false
                    guard let latest = self.pendingAccessoryContent,
                          let host = self.accessoryHost,
                          let container = self.accessoryContainer else { return }
                    self.pendingAccessoryContent = nil
                    host.rootView = latest
                    let targetHeight = max(44, self.accessoryHeight)
                    if abs(container.frame.height - targetHeight) > 0.5 {
                        container.frame.size.height = targetHeight
                        container.invalidateIntrinsicContentSize()
                    }
                }
                return
            }
            let container = UIInputView(
                frame: CGRect(x: 0, y: 0, width: max(view.bounds.width, 320), height: height),
                inputViewStyle: .keyboard
            )
            container.autoresizingMask = [.flexibleWidth]
            let host = UIHostingController(rootView: content)
            host.view.backgroundColor = .clear
            host.view.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(host.view)
            NSLayoutConstraint.activate([
                host.view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                host.view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                host.view.topAnchor.constraint(equalTo: container.topAnchor),
                host.view.bottomAnchor.constraint(equalTo: container.bottomAnchor)
            ])
            accessoryContainer = container
            accessoryHost = host
            view.inputAccessoryView = container
        }

        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            guard newCols != lastCols || newRows != lastRows else { return }
            lastCols = newCols
            lastRows = newRows
            if let view = source as? PhoneTerminalView {
                // SwiftTerm already resized the emulator, so the held replay can
                // now be interpreted at the grid the user actually sees.
                flushFeedIfFitted(view)
            }
            DispatchQueue.main.async { [weak self] in
                self?.onResize(newCols, newRows)
            }
        }

        func setTerminalTitle(source: TerminalView, title: String) {}

        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

        func send(source: TerminalView, data: ArraySlice<UInt8>) {
            guard allowsInput else { return }
            onSend(String(decoding: data, as: UTF8.self))
        }

        func scrolled(source: TerminalView, position: Double) {
            let scrolledBack = source.isScrolledBackInHistory
            guard scrolledBack != lastScrolledBack else { return }
            lastScrolledBack = scrolledBack
            DispatchQueue.main.async { [weak self] in
                self?.onScrolledBackChange?(scrolledBack)
            }
        }

        func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
            guard let url = URL(string: link) else { return }
            UIApplication.shared.open(url)
        }

        func bell(source: TerminalView) {}

        func clipboardCopy(source: TerminalView, content: Data) {
            UIPasteboard.general.string = String(decoding: content, as: UTF8.self)
        }

        func clipboardRead(source: TerminalView) -> Data? { nil }

        func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}

        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}

/// Phone mode sizes the live grid to the viewport. Desktop mode fits host columns.
final class PhoneTerminalView: TerminalView {
    var allowsInput = true {
        didSet {
            if !allowsInput, isFirstResponder { _ = resignFirstResponder() }
        }
    }

    override var canBecomeFirstResponder: Bool { allowsInput && super.canBecomeFirstResponder }

    override func canSendMouseEvents() -> Bool { allowsInput }

    override func mouseModeChanged(source: Terminal) {
        // Never install SwiftTerm's 1-finger mouse-drag pan on phone/iPad:
        // vertical drags must scroll the TUI (via SGR wheel 64/65) instead of
        // sending left-button drag events.
        disableMousePanGesture()
    }

    override func paste(_ sender: Any?) {
        guard allowsInput else { return }
        super.paste(sender)
    }

    var hostCols: Int = 80 {
        didSet {
            if hostCols != oldValue {
                invalidateFit()
            }
        }
    }

    var lockToHostCols = true {
        didSet {
            if lockToHostCols != oldValue {
                invalidateFit()
            }
        }
    }

    var textScale: CGFloat = TerminalTextScale.defaultValue {
        didSet {
            if abs(textScale - oldValue) >= 0.01 {
                invalidateFit()
            }
        }
    }

    var onTextScaleChange: ((CGFloat, Bool) -> Void)?
    var onSendRawInput: ((String) -> Void)?
    /// Live IME composition string, forwarded to the workbench accessory row.
    var onMarkedTextChanged: ((String) -> Void)?
    private var lastMarkedText: String?
    private var lastLayoutBoundsHeight: CGFloat = 0
    private var markedTextPollTask: Task<Void, Never>?

    private var lastFitKey = ""
    /// The fit the current bounds resolved to. Phone mode uses its font size
    /// (the grid then follows from the cell metrics); desktop mode also forces
    /// its column count onto the terminal.
    private var pendingFit: TerminalGridFit.Fit?
    private var pinchStart: CGFloat = TerminalTextScale.defaultValue
    private var didConfigureMobileMode = false
    private var didInstallPinch = false
    private var didInstallDismissDrag = false
    private var didInstallTUIScroll = false
    private var dismissDragFired = false
    private weak var dismissDragGesture: UIPanGestureRecognizer?
    private weak var tuiScrollGesture: UIPanGestureRecognizer?
    var currentRTTMs: Int? = nil
    var onDiscardPendingScrollInput: (() -> Void)?
    private var panAccumulator = VerticalPanAccumulator()
    private var scrollCoalescer = ScrollWheelCoalescer()
    private var scrollFlushTask: Task<Void, Never>?
    private var lastTUIPanTranslationY: CGFloat = 0
    private var tuiAnchorPoint: CGPoint = .zero
    private var momentumTask: Task<Void, Never>?

    /// Downward travel that reads as "swipe the keyboard away".
    private static let dismissDragDistance: CGFloat = 24

    func configureMobileModeIfNeeded() {
        guard !didConfigureMobileMode else { return }
        didConfigureMobileMode = true
        tapFocusesKeyboardWhenUnfocused = false
        disableMousePanGesture()
        installPinchIfNeeded()
        installTUIScrollIfNeeded()
        installDismissDragIfNeeded()
    }

    var currentScrollRoute: TerminalScrollRoute {
        let terminal = getTerminal()
        return TerminalScrollController.route(
            isAlternateBuffer: isShowingAlternateBuffer,
            mouseModeActive: allowMouseReporting && terminal.mouseMode != .off,
            allowsInput: allowsInput,
            selectionActive: isSelectionActive
        )
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        configureMobileModeIfNeeded()
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        if newWindow == nil {
            cancelMomentumScroll()
            stopMarkedTextPolling(clear: true)
        }
        super.willMove(toWindow: newWindow)
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became {
            startMarkedTextPolling()
        }
        return became
    }

    @discardableResult
    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned {
            stopMarkedTextPolling(clear: true)
        }
        return resigned
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        cancelMomentumScroll()
        super.touchesBegan(touches, with: event)
    }

    override func layoutSubviews() {
        configureMobileModeIfNeeded()
        applyColumnFit()
        super.layoutSubviews()
        lockGridIfNeeded()
        pinToBottomAfterHeightChangeIfNeeded()
    }

    // MARK: - IME composition

    /// Poll `markedTextRange` on the main actor only while this view owns the
    /// keyboard. We must NEVER overwrite `UITextInput.inputDelegate`, because
    /// UIKit's `UIKeyboardImpl` owns that property to drive the iOS keyboard.
    private func startMarkedTextPolling() {
        guard markedTextPollTask == nil else { return }
        markedTextPollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, self.isFirstResponder else { break }
                self.publishMarkedText()
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
    }

    private func stopMarkedTextPolling(clear: Bool) {
        markedTextPollTask?.cancel()
        markedTextPollTask = nil
        if clear, lastMarkedText != "" {
            lastMarkedText = ""
            onMarkedTextChanged?("")
        }
    }

    override func insertText(_ text: String) {
        super.insertText(text)
        publishMarkedText()
        revealCursorAfterInput()
    }

    override func deleteBackward() {
        super.deleteBackward()
        publishMarkedText()
        revealCursorAfterInput()
    }

    var markedTextSnapshot: String {
        guard let range = markedTextRange, let value = self.text(in: range) else { return "" }
        return value
    }

    private func publishMarkedText() {
        let snapshot = markedTextSnapshot
        guard snapshot != lastMarkedText else { return }
        lastMarkedText = snapshot
        onMarkedTextChanged?(snapshot)
        if !snapshot.isEmpty {
            revealCursorAfterInput()
        }
    }

    /// Typing while the user is reading history must not hide the echo behind
    /// the keyboard: every keystroke pulls the canvas back to the cursor line.
    private func revealCursorAfterInput() {
        guard isScrolledBackInHistory else { return }
        scrollToLatestBottom()
    }

    /// The keyboard resizing the canvas changes only the row count; a viewport
    /// that was at the bottom must stay glued to the last (prompt) row so the
    /// input line never falls below the keyboard in phone or desktop fit.
    private func pinToBottomAfterHeightChangeIfNeeded() {
        let height = bounds.height
        defer { lastLayoutBoundsHeight = height }
        guard height > 8 else { return }
        guard TerminalKeyboardFollowPolicy.shouldPinToBottom(
            isScrolledBack: isScrolledBackInHistory,
            previousHeight: lastLayoutBoundsHeight,
            newHeight: height
        ) else { return }
        let target = TerminalKeyboardFollowPolicy.pinnedBottomOffset(
            contentHeight: contentSize.height,
            viewportHeight: bounds.height
        )
        guard abs(contentOffset.y - target) > 0.5 else { return }
        setContentOffset(CGPoint(x: contentOffset.x, y: target), animated: false)
    }

    private func installPinchIfNeeded() {
        guard !didInstallPinch else { return }
        didInstallPinch = true
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch))
        pinch.cancelsTouchesInView = false
        addGestureRecognizer(pinch)
    }

    @objc
    private func handlePinch(_ gesture: UIPinchGestureRecognizer) {
        switch gesture.state {
        case .began:
            pinchStart = textScale
        case .changed:
            let live = TerminalTextScale.clamp(pinchStart * gesture.scale)
            textScale = live
            onTextScaleChange?(live, false)
        case .ended, .cancelled:
            let snapped = TerminalTextScale.snap(pinchStart * gesture.scale)
            textScale = snapped
            TerminalTextScale.current = snapped
            onTextScaleChange?(snapped, true)
            HostLog.session.info("Terminal text scale \(snapped, privacy: .public)")
        default:
            break
        }
    }

    private func invalidateFit() {
        lastFitKey = ""
        setNeedsLayout()
    }

    /// Cell metrics of the live face, measured once per layout rather than
    /// hard-coding SF Mono: the fallback face is whatever the system picks.
    private func measuredMetrics() -> (advance: CGFloat, lineHeight: CGFloat) {
        let sample = UIFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        let advance = max("W".size(withAttributes: [.font: sample]).width / 12, 0.1)
        // Round the row box up: a row taller than SwiftTerm's own cell height
        // would clip the bottom line and its cursor.
        let lineHeight = max(sample.lineHeight.rounded(.up) / 12, 0.5)
        return (advance, lineHeight)
    }

    private func applyColumnFit() {
        let size = bounds.size
        guard size.width > 8 else { return }
        let metrics = measuredMetrics()
        let fit: TerminalGridFit.Fit
        let mode: String
        if lockToHostCols {
            mode = "desktop"
            fit = TerminalGridFit.desktopFit(
                size: size,
                hostCols: hostCols,
                textScale: textScale,
                advanceRatio: metrics.advance,
                lineHeightRatio: metrics.lineHeight
            )
        } else {
            mode = "phone"
            fit = TerminalGridFit.phoneFit(
                size: size,
                textScale: textScale,
                advanceRatio: metrics.advance,
                lineHeightRatio: metrics.lineHeight
            )
        }
        // Height belongs in the key: the keyboard showing/hiding changes only
        // the rows, and the phone grid must be recomputed for it.
        let key = "\(mode):\(Int(size.width.rounded()))x\(Int(size.height.rounded())):\(fit.cols)x\(fit.rows):\(Int((textScale * 100).rounded()))"
        guard key != lastFitKey else { return }
        lastFitKey = key
        pendingFit = fit
        if abs(font.pointSize - fit.fontSize) >= 0.25 {
            font = UIFont.monospacedSystemFont(ofSize: fit.fontSize, weight: .regular)
        }
    }

    /// Hold the host column count in desktop mode.
    ///
    /// Phone mode must not call `resize` here: `TerminalView.resize` runs
    /// `softReset`, which clears cursor-keypad and origin modes — a running TUI
    /// would break on every keyboard toggle. SwiftTerm's own layout fit already
    /// lays out the exact grid `TerminalGridFit` sized the font for, and reports
    /// it through `sizeChanged`, which is what reaches the host.
    private func lockGridIfNeeded() {
        guard lockToHostCols, bounds.height > 8, let fit = pendingFit else { return }
        let cols = max(fit.cols, 1)
        let rows = max(fit.rows, 1)
        let terminal = getTerminal()
        if terminal.cols != cols || terminal.rows != rows {
            resize(cols: cols, rows: rows)
        }
    }

    // MARK: - Vertical TUI scrolling & programmatic scroll

    private func installTUIScrollIfNeeded() {
        guard !didInstallTUIScroll else { return }
        didInstallTUIScroll = true
        let pan = UIPanGestureRecognizer(target: self, action: #selector(handleTUIScroll))
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delegate = self
        addGestureRecognizer(pan)
        tuiScrollGesture = pan
    }

    func cancelMomentumScroll() {
        momentumTask?.cancel()
        momentumTask = nil
    }

    func cancelPendingScroll(discardWireQueue: Bool = false) {
        cancelMomentumScroll()
        scrollFlushTask?.cancel()
        scrollFlushTask = nil
        scrollCoalescer.clear()
        if discardWireQueue {
            onDiscardPendingScrollInput?()
        }
    }

    private func scheduleCoalescedScrollFlush(interval: Duration) {
        guard scrollFlushTask == nil else { return }
        scrollFlushTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: interval)
            guard let self, !Task.isCancelled else { return }
            self.scrollFlushTask = nil
            self.flushCoalescedScroll()
        }
    }

    private func flushCoalescedScroll() {
        guard let batch = scrollCoalescer.drain() else { return }
        emitScrollTicks(up: batch.up, count: batch.count, at: batch.anchor)
    }

    @objc
    private func handleTUIScroll(_ gesture: UIPanGestureRecognizer) {
        switch gesture.state {
        case .began:
            cancelPendingScroll(discardWireQueue: true)
            panAccumulator.reset()
            lastTUIPanTranslationY = 0
            tuiAnchorPoint = gesture.location(in: self)
        case .changed:
            let currentY = gesture.translation(in: self).y
            let deltaY = currentY - lastTUIPanTranslationY
            lastTUIPanTranslationY = currentY
            tuiAnchorPoint = gesture.location(in: self)
            if let batch = panAccumulator.consume(deltaY: deltaY, cellHeight: cellHeightPoints) {
                let route = currentScrollRoute
                if route == .nativeScrollView {
                    emitScrollTicks(up: batch.up, count: batch.count, at: tuiAnchorPoint)
                } else if route == .mouseWheel || route == .alternateCursorKeys {
                    let policy = AdaptiveScrollPolicy.resolve(rttMs: currentRTTMs)
                    let outcome = scrollCoalescer.enqueue(
                        up: batch.up,
                        count: batch.count,
                        anchor: tuiAnchorPoint,
                        maxBatch: policy.maxBatchTicks
                    )
                    if outcome.reversedDirection {
                        // Direction reversed mid-drag: cancel stale pending flush and
                        // discard unsent opposite ticks immediately.
                        scrollFlushTask?.cancel()
                        scrollFlushTask = nil
                        onDiscardPendingScrollInput?()
                    }
                    if outcome.pendingCount >= policy.maxBatchTicks {
                        scrollFlushTask?.cancel()
                        scrollFlushTask = nil
                        flushCoalescedScroll()
                    } else {
                        scheduleCoalescedScrollFlush(interval: policy.coalesceInterval)
                    }
                }
            }
        case .ended:
            let velocityY = gesture.velocity(in: self).y
            let anchor = tuiAnchorPoint
            let policy = AdaptiveScrollPolicy.resolve(rttMs: currentRTTMs)
            scrollFlushTask?.cancel()
            scrollFlushTask = nil
            // Deliberate stop at finger lift (very low velocity): drop any stale
            // unsent scroll backlog so the TUI stops immediately where the user stopped.
            let deliberateStop = abs(velocityY) < 60
            if deliberateStop {
                onDiscardPendingScrollInput?()
                flushCoalescedScroll()
                panAccumulator.reset()
                return
            }
            flushCoalescedScroll()
            let batches = VerticalPanAccumulator.momentumTicks(
                velocityY: velocityY,
                cellHeight: cellHeightPoints,
                policy: policy
            )
            panAccumulator.reset()
            guard !batches.isEmpty else { return }
            momentumTask = Task { @MainActor [weak self] in
                for batch in batches {
                    try? await Task.sleep(for: policy.momentumStepInterval)
                    guard let self, !Task.isCancelled else { return }
                    self.emitScrollTicks(up: batch.up, count: batch.count, at: anchor)
                }
                self?.momentumTask = nil
            }
        case .cancelled, .failed:
            cancelPendingScroll(discardWireQueue: true)
            panAccumulator.reset()
        default:
            break
        }
    }

    func emitScrollTicks(up: Bool, count: Int, at point: CGPoint) {
        guard count > 0 else { return }
        switch currentScrollRoute {
        case .mouseWheel:
            for _ in 0 ..< count {
                sendMouseWheel(up: up, at: point)
            }
        case .alternateCursorKeys:
            let key = TerminalScrollController.cursorSequence(
                up: up,
                applicationCursor: getTerminal().applicationCursor
            )
            let repeated = String(repeating: key, count: count)
            if let onSendRawInput {
                onSendRawInput(repeated)
            } else {
                send(txt: repeated)
            }
        case .nativeScrollView:
            if up {
                scrollUp(lines: count)
            } else {
                scrollDown(lines: count)
            }
        case .none:
            break
        }
    }

    func performScrollCommand(_ command: TerminalScrollCommand) {
        cancelMomentumScroll()
        let center = CGPoint(x: max(1, bounds.midX), y: max(1, bounds.midY))
        let rows = max(4, getTerminal().rows)
        switch command {
        case .stepUp:
            emitScrollTicks(up: true, count: 4, at: center)
        case .stepDown:
            emitScrollTicks(up: false, count: 4, at: center)
        case .pageUp:
            switch currentScrollRoute {
            case .nativeScrollView:
                scrollUp(lines: max(1, rows - 2))
            case .mouseWheel:
                emitScrollTicks(up: true, count: 8, at: center)
            case .alternateCursorKeys:
                pageUp()
            case .none:
                break
            }
        case .pageDown:
            switch currentScrollRoute {
            case .nativeScrollView:
                scrollDown(lines: max(1, rows - 2))
            case .mouseWheel:
                emitScrollTicks(up: false, count: 8, at: center)
            case .alternateCursorKeys:
                pageDown()
            case .none:
                break
            }
        case .bottom:
            if !isShowingAlternateBuffer {
                scrollToLatestBottom()
            } else if currentScrollRoute == .mouseWheel {
                emitScrollTicks(up: false, count: 16, at: center)
            }
        }
    }

    // MARK: - Keyboard dismissal

    /// A downward drag over a short, non-scrollable shell prompt drops the
    /// keyboard. When scrollback or a TUI owns vertical scrolling, this
    /// gesture yields so scrolling never dismisses the keyboard or reflows the PTY.
    private func installDismissDragIfNeeded() {
        guard !didInstallDismissDrag else { return }
        didInstallDismissDrag = true
        let drag = UIPanGestureRecognizer(target: self, action: #selector(handleDismissDrag))
        drag.cancelsTouchesInView = false
        drag.delegate = self
        addGestureRecognizer(drag)
        dismissDragGesture = drag
    }

    @objc
    private func handleDismissDrag(_ gesture: UIPanGestureRecognizer) {
        switch gesture.state {
        case .began:
            dismissDragFired = false
        case .changed:
            guard !dismissDragFired else { return }
            guard TerminalScrollController.allowsSwipeDownKeyboardDismiss(
                isFirstResponder: isFirstResponder,
                route: currentScrollRoute,
                hasNormalScrollback: hasNormalScrollback
            ) else { return }
            let translation = gesture.translation(in: self)
            // Vertical-only: a horizontal pan belongs to SwiftTerm selection or
            // to the accessory strip, never to keyboard dismissal.
            guard translation.y >= Self.dismissDragDistance,
                  abs(translation.y) > 2 * abs(translation.x)
            else { return }
            dismissDragFired = true
            dismissKeyboard()
        case .ended, .cancelled, .failed:
            dismissDragFired = false
        default:
            break
        }
    }

    private func dismissKeyboard() {
        // Either the canvas or the dock's command field can own the keyboard;
        // resign the whole chain so both paths converge on one hidden state.
        if isFirstResponder {
            _ = resignFirstResponder()
        }
        KeyboardGuard.resign()
    }
}

extension PhoneTerminalView: UIGestureRecognizerDelegate {
    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === tuiScrollGesture, let pan = gestureRecognizer as? UIPanGestureRecognizer {
            let velocity = pan.velocity(in: self)
            guard abs(velocity.y) > abs(velocity.x) * 1.15 else { return false }
            switch currentScrollRoute {
            case .mouseWheel, .alternateCursorKeys:
                return true
            case .nativeScrollView, .none:
                return false
            }
        }
        if gestureRecognizer === dismissDragGesture, let pan = gestureRecognizer as? UIPanGestureRecognizer {
            let velocity = pan.velocity(in: self)
            guard velocity.y > 0, abs(velocity.y) > 2 * abs(velocity.x) else { return false }
            return TerminalScrollController.allowsSwipeDownKeyboardDismiss(
                isFirstResponder: isFirstResponder,
                route: currentScrollRoute,
                hasNormalScrollback: hasNormalScrollback
            )
        }
        return super.gestureRecognizerShouldBegin(gestureRecognizer)
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer === tuiScrollGesture || otherGestureRecognizer === tuiScrollGesture {
            return false
        }
        return true
    }
}
