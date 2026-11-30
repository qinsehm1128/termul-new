import Foundation
import UniformTypeIdentifiers

extension HostHTTP {
    /// `GET /fs/image?path=...` returns raw image bytes, not an IPC envelope.
    /// The host authorises GET file reads with the `view` scope and confines
    /// the canonical path to its project boundary.
    func fileImage(path: String) async throws -> Data {
        guard let url = Self.fileImageURL(origin: origin, path: path) else {
            throw HostError.unexpected("Invalid image URL")
        }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "GET"
        request.assumesHTTP3Capable = false
        // Image previews are read-only snapshots: never serve a cached copy.
        request.cachePolicy = .reloadIgnoringLocalCacheData
        credentials.apply(to: &request)
        let (data, response) = try await HostURLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw HostError.network(String(localized: "The tunnel returned an unexpected response."))
        }
        if let failure = Self.fileResponseError(statusCode: http.statusCode, data: data) {
            failure.publishAccessFailure(origin: origin)
            throw failure
        }
        return data
    }

    /// `GET /fs/asset?path=...` returns the raw bytes of any project file with
    /// its real `Content-Type`. A sandboxed HTML preview uses it to fetch the
    /// sibling CSS/JS/image files that its relative URLs point at. The host
    /// authorises it exactly like `/fs/image` (`view` scope, Bearer header) and
    /// caps the response at 16 MiB.
    func fileAsset(path: String) async throws -> (data: Data, mimeType: String) {
        guard let url = Self.fileAssetURL(origin: origin, path: path) else {
            throw HostError.unexpected("Invalid asset URL")
        }
        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = "GET"
        request.assumesHTTP3Capable = false
        // Preview assets are never cached: the file may have changed on disk.
        request.cachePolicy = .reloadIgnoringLocalCacheData
        credentials.apply(to: &request)
        let (data, response) = try await HostURLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw HostError.network(String(localized: "The tunnel returned an unexpected response."))
        }
        if let failure = Self.fileResponseError(statusCode: http.statusCode, data: data) {
            failure.publishAccessFailure(origin: origin)
            throw failure
        }
        return (data, Self.assetMimeType(path: path, contentType: http.mimeType))
    }

    /// Pure URL construction so the query encoding is testable.
    nonisolated static func fileImageURL(origin: URL, path: String) -> URL? {
        var base = origin.absoluteString
        while base.hasSuffix("/") {
            base.removeLast()
        }
        guard var components = URLComponents(string: base + "/fs/image") else { return nil }
        components.queryItems = [URLQueryItem(name: "path", value: path)]
        return components.url
    }

    /// Same query encoding as `/fs/image`, for the generic asset route.
    nonisolated static func fileAssetURL(origin: URL, path: String) -> URL? {
        var base = origin.absoluteString
        while base.hasSuffix("/") {
            base.removeLast()
        }
        guard var components = URLComponents(string: base + "/fs/asset") else { return nil }
        components.queryItems = [URLQueryItem(name: "path", value: path)]
        return components.url
    }

    /// The host answers with the file's real `Content-Type`; the extension is
    /// only a fallback for a response that lacks one.
    nonisolated static func assetMimeType(path: String, contentType: String?) -> String {
        let declared = contentType?
            .split(separator: ";", maxSplits: 1)
            .first
            .map { String($0).trimmingCharacters(in: .whitespaces) }
        if let declared, !declared.isEmpty, declared != "application/octet-stream" {
            return declared
        }
        let fileExtension = (path as NSString).pathExtension
        if !fileExtension.isEmpty,
           let type = UTType(filenameExtension: fileExtension),
           let mime = type.preferredMIMEType {
            return mime
        }
        if let declared, !declared.isEmpty { return declared }
        return "application/octet-stream"
    }

    /// `/fs/image` answers with `{ success: false, error, code }` on failure and
    /// raw bytes on success. Access failures keep their existing handling.
    nonisolated static func fileResponseError(statusCode: Int, data: Data) -> HostError? {
        if statusCode == 401 || statusCode == 403,
           let accessError = responseError(statusCode: statusCode, data: data) {
            return accessError
        }
        guard !(200 ..< 300).contains(statusCode) else { return nil }
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        if let code = object?["code"] as? String, !code.isEmpty {
            return .ipc(object?["error"] as? String ?? code, code)
        }
        return .network("HTTP \(statusCode)")
    }
}
