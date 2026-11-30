import Foundation
import Observation
import UniformTypeIdentifiers

extension DesktopShotTarget {
    var isAgentChat: Bool {
        if case .agentChat = self { return true }
        return false
    }
}

/// A file the sheet sends through the generic staging route (any type, not just
/// PNG/JPEG). `fileName` is the original picker name, forwarded to the host.
nonisolated struct StagedFileUpload: Equatable, Sendable {
    let data: Data
    let mimeType: String
    let fileName: String?
}

/// Pure preflight for non-image picks: non-empty, at most 25 MiB, MIME inferred
/// from the extension. Keeps the model free of picker and network concerns.
nonisolated enum AttachmentFilePolicy {
    static let maxBytes = 25 * 1024 * 1024

    enum Outcome: Equatable, Sendable {
        case ready(mimeType: String)
        case empty
        case tooLarge
    }

    static func prepare(data: Data, name: String) -> Outcome {
        guard !data.isEmpty else { return .empty }
        guard data.count <= maxBytes else { return .tooLarge }
        return .ready(mimeType: mimeType(for: name))
    }

    static func mimeType(for name: String) -> String {
        let fileExtension = (name as NSString).pathExtension
        guard !fileExtension.isEmpty,
              let type = UTType(filenameExtension: fileExtension),
              let mime = type.preferredMIMEType else { return "application/octet-stream" }
        return mime
    }

    /// PNG/JPEG bytes still go through `AttachmentImagePolicy` (downscale + EXIF
    /// stripping). Everything else is staged byte-for-byte.
    static func looksLikeHostImage(data: Data, name: String) -> Bool {
        if data.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return true }
        if data.starts(with: [0xFF, 0xD8, 0xFF]) { return true }
        let fileExtension = (name as NSString).pathExtension.lowercased()
        return fileExtension == "png"
            || fileExtension == "jpg"
            || fileExtension == "jpeg"
            || fileExtension == "jfif"
    }
}

/// State and delivery for the attach sheet: where the file goes, whether it is
/// uploading, and the one sentence to show when it fails.
///
/// The sheet owns no transport: it injects `deliver` (images) and `deliverFile`
/// (any other file), which in production are `DesktopShotSender.send` and
/// `DesktopShotSender.sendFile`. Tests replace them with closures, so the
/// target rule, the success path and the failure path are all asserted without
/// a host.
@MainActor
@Observable
final class AttachmentPickerModel {
    /// Agent when the terminal's agent is ready, otherwise the terminal itself.
    var target: DesktopShotTarget

    let terminalID: String
    let terminalTitle: String
    let agentReady: Bool

    private(set) var isUploading = false
    /// Success sentence. The sheet closes right after it is set; the caller
    /// shows the same text in the terminal.
    private(set) var notice: String?
    private(set) var errorMessage: String?
    /// The sheet was dismissed by a successful upload, not by the user.
    private(set) var isClosed = false

    private let deliver: (ShotAttachment, DesktopShotTarget) async throws -> Void
    private let deliverFile: (StagedFileUpload, DesktopShotTarget) async throws -> Void
    private let close: () -> Void

    init(
        terminalID: String,
        terminalTitle: String,
        agentReady: Bool,
        deliver: @escaping (ShotAttachment, DesktopShotTarget) async throws -> Void,
        deliverFile: @escaping (StagedFileUpload, DesktopShotTarget) async throws -> Void = { _, _ in },
        close: @escaping () -> Void = {}
    ) {
        self.terminalID = terminalID
        self.terminalTitle = terminalTitle
        self.agentReady = agentReady
        self.deliver = deliver
        self.deliverFile = deliverFile
        self.close = close
        self.target = DesktopShotTargetResolver.attachment(terminalID: terminalID, agentReady: agentReady)
    }

    /// Production wiring: staging plus the two destinations the workbench
    /// already supports (PTY write, agent composer draft).
    convenience init(
        http: HostHTTP,
        terminalID: String,
        terminalTitle: String,
        agentReady: Bool,
        onWriteTerminal: @escaping (String) async -> Void,
        onDraftAgent: @escaping (String, String) -> Void,
        onClose: @escaping () -> Void
    ) {
        let sender = DesktopShotSender(
            http: http,
            writeTerminal: onWriteTerminal,
            draftAgentChat: onDraftAgent
        )
        self.init(
            terminalID: terminalID,
            terminalTitle: terminalTitle,
            agentReady: agentReady,
            deliver: { shot, target in try await sender.send(shot, to: target) },
            deliverFile: { upload, target in try await sender.sendFile(upload, to: target) },
            close: onClose
        )
    }

    var targetIsAgent: Bool { target.isAgentChat }

    /// The title shown after “Send to”.
    var targetName: String {
        target.isAgentChat ? String(localized: "Agent") : terminalTitle
    }

    /// The trailing chip: which destination the row currently means.
    var targetBadge: String {
        target.isAgentChat ? String(localized: "Agent") : String(localized: "Current terminal")
    }

    func sendToTerminal() {
        target = .terminal(id: terminalID)
    }

    func sendToAgent() {
        guard agentReady else { return }
        target = .agentChat(id: terminalID)
    }

    /// Files row: PNG/JPEG still go through the image policy; every other file
    /// is staged byte-for-byte with its inferred MIME and original name.
    func send(data: Data, name: String) async {
        await send(data: data, name: name, photo: false)
    }

    /// Photos and camera captures always go through `AttachmentImagePolicy`
    /// (HEIC decode, downscale, EXIF strip), so they must be real images.
    func sendPhoto(data: Data, name: String) async {
        await send(data: data, name: name, photo: true)
    }

    /// Preflights the bytes, stages them, then reports success or the one
    /// sentence to show. A failure leaves the sheet open with `errorMessage`.
    private func send(data: Data, name: String, photo: Bool) async {
        guard !isUploading else { return }
        errorMessage = nil
        notice = nil
        isUploading = true
        defer { isUploading = false }

        let destination = target

        if photo || AttachmentFilePolicy.looksLikeHostImage(data: data, name: name) {
            if let shot = await AttachmentImagePolicy.preparedDetached(data: data, name: name) {
                do {
                    try await deliver(shot, destination)
                } catch let error as AttachmentStageError {
                    errorMessage = error.message
                    return
                } catch let error as DesktopShotSendError {
                    errorMessage = error.message
                    return
                } catch {
                    errorMessage = String(localized: "The image could not be sent.")
                    return
                }
                complete(name: name, destination: destination)
                return
            }
            if photo {
                errorMessage = String(localized: "The photo could not be read.")
                return
            }
            // A PNG/JPEG that the image policy could not re-encode is still a
            // valid file: fall through and stage it byte-for-byte.
        }

        switch AttachmentFilePolicy.prepare(data: data, name: name) {
        case .empty:
            errorMessage = String(localized: "That file is empty.")
        case .tooLarge:
            errorMessage = String(localized: "The file is larger than 25 MiB.")
        case let .ready(mimeType):
            let upload = StagedFileUpload(data: data, mimeType: mimeType, fileName: name)
            do {
                try await deliverFile(upload, destination)
            } catch let error as AttachmentStageError {
                errorMessage = error.message
                return
            } catch let error as DesktopShotSendError {
                errorMessage = error.message
                return
            } catch {
                errorMessage = String(localized: "The file could not be sent.")
                return
            }
            complete(name: name, destination: destination)
        }
    }

    private func complete(name: String, destination: DesktopShotTarget) {
        notice = destination.isAgentChat
            ? String(localized: "Uploaded \(name) · drafted to the agent")
            : String(localized: "Uploaded \(name) · path written to terminal")
        isClosed = true
        close()
    }

    /// A picker that produced no readable bytes (a cancelled iCloud download,
    /// an unreadable file URL) reports through the same error area.
    func fail(_ message: String) {
        errorMessage = message
    }
}
