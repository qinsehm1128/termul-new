import Foundation

/// Pure presentation and target policy; never adopts a host PTY into a workspace.
nonisolated enum QuickTerminalPresentation {
    static func creationTargets(isProjectSession: Bool, projectId: String?, projectRoot: String?) -> [QuickTerminalTargetWire] {
        guard isProjectSession,
              let projectId, !projectId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let projectRoot, !projectRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return [.workspace]
        }
        // Use the active project's exact host path, not a guessed local/worktree path.
        return [.workspace, .projectRoot(projectId: projectId, projectRoot: projectRoot)]
    }

    /// True when `value` is a canonical 36-character UUID (`8-4-4-4-12` hex).
    static func isUUID(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count == 36 && UUID(uuidString: trimmed) != nil
    }

    /// True when any path component of `value` is a 36-character UUID.
    static func containsUUIDSegment(_ value: String) -> Bool {
        value
            .split(whereSeparator: { $0 == "/" || $0 == "\\" })
            .contains { isUUID(String($0)) }
    }

    static func title(_ record: QuickTerminalRecordWire) -> String {
        let title = record.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !title.isEmpty, !isUUID(title), !containsUUIDSegment(title) else {
            return String(localized: "Untitled quick terminal")
        }
        return title
    }

    /// A host path with the home directory folded to `~` and 36-char UUID
    /// workspace directories hidden.
    ///
    /// If the path contains a UUID segment with meaningful child folders after
    /// it (e.g. `.../<uuid>/scripts`), only the child tail is returned; if the
    /// UUID is the terminal segment (e.g. `.../<uuid>`), returns `nil`.
    static func displayPath(_ path: String?) -> String? {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        guard !isUUID(raw) else { return nil }

        var folded = raw
        for prefix in ["/Users/", "/home/"] where folded.hasPrefix(prefix) {
            let rest = folded.dropFirst(prefix.count)
            if let slash = rest.firstIndex(of: "/") {
                folded = "~" + rest[slash...]
            } else {
                folded = "~"
            }
            break
        }

        let segments = folded.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
        if let lastUUIDIndex = segments.lastIndex(where: { isUUID($0) }) {
            let tail = segments.dropFirst(lastUUIDIndex + 1)
            guard !tail.isEmpty else { return nil }
            return tail.joined(separator: "/")
        }
        return folded
    }

    /// Display title for a live shell: host title, then cwd tail, then shell
    /// executable name, then `"Terminal"`. Canonical 36-char UUIDs (and paths
    /// containing UUID workspace segments) are never surfaced as titles.
    static func sanitizedShellTitle(hostTitle: String?, cwd: String?, shell: String?) -> String {
        if let hostTitle = hostTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !hostTitle.isEmpty,
           !isUUID(hostTitle),
           !containsUUIDSegment(hostTitle) {
            return hostTitle
        }
        if let tail = cwdTail(cwd), !isUUID(tail) {
            return tail
        }
        if let shell = shell?.trimmingCharacters(in: .whitespacesAndNewlines), !shell.isEmpty {
            let name = (shell as NSString).lastPathComponent
            if !name.isEmpty, name != "/", !isUUID(name) {
                return name
            }
            if !isUUID(shell) {
                return shell
            }
        }
        return String(localized: "Terminal")
    }

    private static func cwdTail(_ cwd: String?) -> String? {
        guard var path = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty else {
            return nil
        }
        while path.count > 1 && path.hasSuffix("/") {
            path.removeLast()
        }
        let tail = (path as NSString).lastPathComponent
        guard !tail.isEmpty, tail != "/" else { return nil }
        return tail
    }

    static func targetLabel(_ target: QuickTerminalTargetWire) -> String {
        switch target {
        case .workspace: String(localized: "Host workspace")
        case .projectRoot: String(localized: "Project root")
        case .worktree: String(localized: "Existing worktree")
        case .unknown: String(localized: "Unknown target")
        }
    }

    static func targetDetail(_ target: QuickTerminalTargetWire) -> String? {
        switch target {
        case .workspace: nil
        case .projectRoot(let projectId, _): projectId
        case .worktree(let projectId, _, let branch): "\(projectId) · \(branch)"
        case .unknown(let kind): kind
        }
    }

    static func liveTerminalIds(_ record: QuickTerminalRecordWire) -> [String] {
        var seen = Set<String>()
        return (record.terminalIds + [record.terminalId].compactMap { $0 })
            .filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// The claim the standalone console may present to the host's `attach` op.
    ///
    /// `open` mirrors the spawn claim once and never reissues it for a reused
    /// PTY; whitespace-only is absence, not a claim.
    static func attachClaim(_ opened: QuickTerminalOpenedWire) -> String? {
        let claim = opened.claim?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return claim.isEmpty ? nil : claim
    }

    /// Copy for a shell that exists but cannot be attached from this device
    /// because the host minted no claim for it. `nil` when attach can proceed.
    static func consoleUnattachableNotice(_ opened: QuickTerminalOpenedWire) -> String? {
        guard attachClaim(opened) == nil else { return nil }
        return String(localized: "This shell is already running on the host, but this device holds no claim for it, so it cannot be attached. The shell keeps running.")
    }

    /// Failure copy for the console: name the claim limitation only when the
    /// host actually refused authorization, otherwise keep its own message so
    /// a transport failure is never reported as a claim problem.
    static func consoleFailureMessage(_ opened: QuickTerminalOpenedWire, error: Error) -> String {
        if case HostError.ipc(_, let code) = error, code == "UNAUTHORIZED",
           let notice = consoleUnattachableNotice(opened) {
            return notice
        }
        return error.localizedDescription
    }
}
