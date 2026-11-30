import Foundation
import Observation

@MainActor
@Observable
final class FileStore {
    var crumbs: [DirectoryEntry] = []
    var entries: [DirectoryEntry] = []
    var preview: FileContent?
    var previewName: String?
    var previewKind: FilePreviewKind?
    var previewImage: Data?
    var previewFailure: FilePreviewFailure?
    var isLoading = false
    var errorMessage: String?

    /// True from the moment a row is opened, so the preview card can show its
    /// loading, failure and rich states instead of disappearing on error.
    var hasPreview: Bool { previewName != nil }

    /// Path of the file the store currently previews (published before the
    /// request, so a cover can render its loading and failure states).
    var currentPreviewPath: String? { previewPath }

    /// Path of the folder at the bottom of the breadcrumb trail.
    var currentRootPath: String? { crumbs.first?.path }

    private var previewPath: String?
    private var http: HostHTTP?

    func attach(http: HostHTTP) {
        self.http = http
    }

    func openRoot(_ path: String) async {
        crumbs = [DirectoryEntry(name: rootName(path), path: path, type: "directory")]
        clearPreview()
        await load(path)
    }

    /// Opens `path` as the listing root only when it is not the current one, so
    /// reopening the terminal file panel keeps its navigation.
    func openRootIfNeeded(_ path: String) async {
        guard FilePanelPresentation.shouldReloadRoot(currentRoot: currentRootPath, requestedRoot: path) else {
            return
        }
        await openRoot(path)
    }

    func open(_ entry: DirectoryEntry) async {
        _ = await openReturningSuccess(entry)
    }

    /// Same as `open`, but reports whether this specific operation succeeded,
    /// so callers never infer the outcome from shared, older error state.
    @discardableResult
    func openReturningSuccess(_ entry: DirectoryEntry) async -> Bool {
        if entry.isDirectory {
            crumbs.append(entry)
            clearPreview()
            return await load(entry.path)
        } else {
            return await read(entry)
        }
    }

    func popTo(_ entry: DirectoryEntry) async {
        guard let index = crumbs.firstIndex(of: entry) else { return }
        crumbs = Array(crumbs.prefix(through: index))
        clearPreview()
        await load(entry.path)
    }

    /// Pull-to-refresh entry point: reload the visible directory, or reopen
    /// the file preview when one is showing. Failures land in `errorMessage`.
    func refresh() async {
        if let path = previewPath, let name = previewName {
            await read(name: name, path: path)
        } else if let current = crumbs.last {
            await load(current.path)
        }
    }

    @discardableResult
    private func load(_ path: String) async -> Bool {
        guard let http else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let list: [DirectoryEntry] = try await http.get("fs/browse", query: ["path": path])
            entries = list.sorted { lhs, rhs in
                if lhs.isDirectory != rhs.isDirectory { return lhs.isDirectory }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
            // A successful load supersedes an earlier failure.
            errorMessage = nil
            return true
        } catch {
            HostLog.session.error("File list load failed")
            errorMessage = error.localizedDescription
            entries = []
            return false
        }
    }

    @discardableResult
    private func read(_ entry: DirectoryEntry) async -> Bool {
        await read(name: entry.name, path: entry.path)
    }

    @discardableResult
    private func read(name: String, path: String) async -> Bool {
        guard let http else { return false }
        isLoading = true
        defer { isLoading = false }

        // Publish identity before the request so refresh can retry a failure.
        previewName = name
        previewPath = path
        preview = nil
        previewImage = nil
        previewFailure = nil
        let initialKind = FilePreviewKind.resolve(name: name, encoding: nil)
        previewKind = initialKind

        if case .unsupportedImage = initialKind {
            previewFailure = .unsupportedImage
            return false
        }

        if initialKind.isImage {
            do {
                previewImage = try await http.fileImage(path: path)
                errorMessage = nil
                return true
            } catch {
                HostLog.session.error("Image preview load failed")
                previewFailure = FilePreviewFailure.resolve(error) ?? .unavailable
                return false
            }
        }

        do {
            let content: FileContent = try await http.get("fs/read", query: ["path": path])
            preview = content
            previewKind = FilePreviewKind.resolve(name: name, encoding: content.encoding)
            errorMessage = nil
            return true
        } catch {
            // Generated reports often exceed the host's `/fs/read` text limit
            // (3 MiB). For HTML the raw asset route still serves up to 16 MiB,
            // so a large report previews instead of failing.
            if initialKind == .html,
               FilePreviewFailure.resolve(error) == .tooLarge,
               let content = await Self.loadLargeHTML(http: http, path: path) {
                preview = content
                previewKind = .html
                errorMessage = nil
                return true
            }
            HostLog.session.error("File preview load failed")
            previewFailure = FilePreviewFailure.resolve(error) ?? .unavailable
            return false
        }
    }

    /// Fetches an oversized HTML document through `/fs/asset` (16 MiB cap) and
    /// decodes it as UTF-8 with compatible fallbacks.
    private static func loadLargeHTML(http: HostHTTP, path: String) async -> FileContent? {
        guard let asset = try? await http.fileAsset(path: path) else { return nil }
        let cap = 16 * 1024 * 1024
        guard asset.data.count <= cap else { return nil }
        guard let text = decodeHTML(asset.data) else { return nil }
        return FileContent(content: text, encoding: "utf-8", size: asset.data.count, modifiedAt: nil)
    }

    private static func decodeHTML(_ data: Data) -> String? {
        if let utf8 = String(data: data, encoding: .utf8) { return utf8 }
        if let utf16 = String(data: data, encoding: .utf16) { return utf16 }
        if let latin1 = String(data: data, encoding: .isoLatin1) { return latin1 }
        return nil
    }

    private func clearPreview() {
        preview = nil
        previewName = nil
        previewPath = nil
        previewKind = nil
        previewImage = nil
        previewFailure = nil
    }

    private func rootName(_ path: String) -> String {
        URL(fileURLWithPath: path).lastPathComponent
    }
}
