import Foundation

nonisolated struct SessionCursor: Decodable, Sendable {
    var sessionId: String
    var watermark: UInt64
}

nonisolated struct CachedTranscript: Codable, Sendable {
    var schemaVersion: Int
    var conversationId: String
    var sessionId: String
    var agentId: String?
    var cwd: String
    var watermark: UInt64
    var messages: [ChatMessage]
    var tools: [ToolCard]
}

enum ChatTranscriptCache {
    nonisolated static let schemaVersion = 2
    /// First visit loads this many seqs from the host tail, not 0 → end.
    nonisolated static let tailWindow: UInt64 = 60
    nonisolated static let pageLimit = 80

    nonisolated static func load(_ conversationId: String) -> CachedTranscript? {
        let current = fileURL(conversationId)
        let url = FileManager.default.fileExists(atPath: current.path)
            ? current
            : fileURL(conversationId, in: legacyDirectoryName)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        do {
            let data = try Data(contentsOf: url)
            var cached = try JSONDecoder().decode(CachedTranscript.self, from: data)
            guard (1 ... schemaVersion).contains(cached.schemaVersion), cached.conversationId == conversationId else {
                return nil
            }
            cached.messages = compactMessages(cached.messages)
            cached.tools = compactTools(cached.tools)
            cached.watermark = max(cached.watermark, watermark(from: cached.messages, tools: cached.tools))
            return cached
        } catch {
            HostLog.session.error("Chat cache decode failed")
            return nil
        }
    }

    nonisolated static func save(_ snapshot: CachedTranscript) {
        let url = fileURL(snapshot.conversationId)
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(snapshot)
            try data.write(to: url, options: .atomic)
        } catch {
            HostLog.session.error("Chat cache write failed")
        }
        evictIfNeeded()
    }

    // MARK: Bounded eviction

    /// Most transcripts the cache retains. Beyond this the oldest-modified
    /// files go first — active conversations rewrite their file constantly,
    /// so recency-by-mtime is exactly the right retention policy.
    nonisolated static let maxCachedTranscripts = 100
    /// Transcripts untouched for this long are evicted regardless of count.
    nonisolated static let maxTranscriptAge: TimeInterval = 30 * 24 * 60 * 60

    /// Drop expired, then oldest, transcript files so the on-disk cache can
    /// never grow phone storage without bound. Best-effort: eviction failure
    /// is a log line, never a save failure. Runs on whatever thread `save`
    /// ran on (already off-main for the debounced path).
    nonisolated static func evictIfNeeded(
        now: Date = Date(),
        maxFiles: Int = maxCachedTranscripts,
        maxAge: TimeInterval = maxTranscriptAge
    ) {
        let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        let directory = root
            .appendingPathComponent(directoryName, isDirectory: true)
            .appendingPathComponent("chat-cache", isDirectory: true)
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        let transcripts = entries.filter { $0.pathExtension == "json" }
        guard !transcripts.isEmpty else { return }
        let dated: [(url: URL, modified: Date)] = transcripts.map { url in
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
                ?? .distantPast
            return (url, modified)
        }
        let cutoff = now.addingTimeInterval(-maxAge)
        var survivors = dated.filter { $0.modified >= cutoff }
        let expired = dated.filter { $0.modified < cutoff }
        for victim in expired {
            try? FileManager.default.removeItem(at: victim.url)
        }
        if survivors.count > maxFiles {
            survivors.sort { $0.modified < $1.modified }
            for victim in survivors.prefix(survivors.count - maxFiles) {
                try? FileManager.default.removeItem(at: victim.url)
            }
        }
    }

    /// Serial queue for the debounced writes, so a snapshot encoded earlier can
    /// never land after a newer one for the same conversation.
    private nonisolated static let writeQueue = DispatchQueue(
        label: "\(HostLog.subsystem).chat-cache",
        qos: .utility
    )

    /// Encode and write off the main actor. A long conversation is megabytes of
    /// text; encoding it and writing it atomically on the main thread dropped
    /// frames exactly when a turn settled. Navigation paths keep using `save`
    /// so leaving a conversation is durable before the view goes away.
    nonisolated static func saveInBackground(_ snapshot: CachedTranscript) {
        writeQueue.async { save(snapshot) }
    }

    nonisolated static func afterSeq(cachedWatermark: UInt64, hostWatermark: UInt64) -> UInt64? {
        if hostWatermark <= cachedWatermark {
            return nil
        }
        if cachedWatermark > 0 {
            return cachedWatermark
        }
        if hostWatermark > tailWindow {
            return hostWatermark - tailWindow
        }
        return 0
    }

    nonisolated static func watermark(from messages: [ChatMessage], tools: [ToolCard] = []) -> UInt64 {
        let messageMark = messages.compactMap(\.seq).max() ?? 0
        let toolMark = tools.compactMap(\.seq).max() ?? 0
        return max(messageMark, toolMark)
    }

    /// Drop replay copies: same id, same seq, or the same turn text stacked again.
    nonisolated static func compactMessages(_ messages: [ChatMessage]) -> [ChatMessage] {
        var seenIds = Set<String>()
        var seenSeqs = Set<UInt64>()
        var seenTurns = Set<String>()
        var result: [ChatMessage] = []
        for message in messages {
            if seenIds.contains(message.id) {
                continue
            }
            if let seq = message.seq, seq > 0 {
                if seenSeqs.contains(seq) {
                    continue
                }
                seenSeqs.insert(seq)
            }
            let trimmed = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                let turnKey = "\(message.role.rawValue)\n\(trimmed)"
                if seenTurns.contains(turnKey) {
                    continue
                }
                seenTurns.insert(turnKey)
            }
            seenIds.insert(message.id)
            result.append(message)
        }
        return result
    }

    nonisolated static func compactTools(_ tools: [ToolCard]) -> [ToolCard] {
        var seen = Set<String>()
        var result: [ToolCard] = []
        for tool in tools.reversed() {
            guard seen.insert(tool.id).inserted else { continue }
            var next = tool
            if next.isBusy {
                next.status = "completed"
            }
            result.append(next)
        }
        return result.reversed()
    }

    /// Application Support subdirectory this build reads and writes.
    private nonisolated static let directoryName = "SeRemote"

    /// Pre-rename subdirectory. `load` falls back to it so transcripts cached
    /// before the rename still open; `save` only ever writes `directoryName`,
    /// so the old tree is copied forward rather than moved, and never deleted.
    private nonisolated static let legacyDirectoryName = "TermulRemote"

    private nonisolated static func fileURL(_ conversationId: String, in directory: String = directoryName) -> URL {
        let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        let safe = conversationId.replacingOccurrences(of: "/", with: "_")
        return root
            .appendingPathComponent(directory, isDirectory: true)
            .appendingPathComponent("chat-cache", isDirectory: true)
            .appendingPathComponent("\(safe).json")
    }
}
