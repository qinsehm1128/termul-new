import Foundation

/// Public, non-secret identity discovery. Old hosts may return 404 or have no
/// identity field; this optional request must never become a connection gate.
struct HostIdentityClient: Sendable {
    var session: URLSession = .shared

    nonisolated func fetch(origin: URL) async -> String? {
        var request = URLRequest(url: origin.appendingPathComponent("info"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1.5)
        request.httpMethod = "GET"
        request.assumesHTTP3Capable = false
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return nil }
            return Self.decode(data)
        } catch {
            return nil
        }
    }

    nonisolated static func decode(_ data: Data) -> String? {
        guard let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let raw = body["hostId"] as? String else { return nil }
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }
        return UUID(uuidString: value)?.uuidString.lowercased() ?? value
    }

    /// `/info` and `/pair` may carry a `transport` object: the host's QUIC
    /// descriptor (including direct `candidates` and hybrid `endpoints`).
    /// Absent on older hosts, and never a connection gate.
    nonisolated static func decodeTransport(_ data: Data) -> SeWireTransportDescriptor? {
        guard let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let raw = body["transport"] ?? body["transportDescriptor"] else { return nil }
        guard let payload = try? JSONSerialization.data(withJSONObject: raw) else { return nil }
        guard let descriptor = try? JSONDecoder().decode(SeWireTransportDescriptor.self, from: payload) else { return nil }
        return descriptor.isUsable ? descriptor : nil
    }

    /// Decode any hybrid endpoints advertised directly inside a `/info` or
    /// `/remote/transport` payload even if QUIC itself is disabled.
    nonisolated static func decodeEndpoints(_ data: Data) -> [RemoteEndpoint] {
        if let descriptor = decodeTransport(data) {
            return descriptor.resolvedEndpoints
        }
        guard let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return [] }
        let rawEndpoints = body["endpoints"] ?? (body["data"] as? [String: Any])?["endpoints"]
        guard let rawEndpoints,
              let payload = try? JSONSerialization.data(withJSONObject: rawEndpoints),
              let decoded = try? JSONDecoder().decode([RemoteEndpoint].self, from: payload) else {
            return []
        }
        return RemoteEndpoint.deduplicateAndSort(decoded)
    }
}

/// Authenticated `GET /remote/transport`: discovers or refreshes the host's
/// QUIC descriptor for an already-paired phone. Bounded by a short timeout
/// and never fatal: an older host answers 404, a blocked network times out,
/// and both simply return `nil`.
struct HostTransportClient: Sendable {
    var session: URLSession = .shared

    nonisolated func fetch(origin: URL, credentials: HostCredentials, timeout: TimeInterval = 3) async -> SeWireTransportDescriptor? {
        let url = origin.appendingPathComponent("remote").appendingPathComponent("transport")
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.assumesHTTP3Capable = false
        // Same two headers `HostCredentials.apply` sets, without hopping to
        // the main actor: this probe runs off-main and must never block UI.
        if let bearer = credentials.bearer, !bearer.isEmpty {
            request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        request.setValue(origin.originString, forHTTPHeaderField: "Origin")
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else { return nil }
            return Self.decode(data)
        } catch {
            return nil
        }
    }

    nonisolated static func decode(_ data: Data) -> SeWireTransportDescriptor? {
        // Accept top-level descriptor, `{ data: {...} }` (IpcResult envelope),
        // or `{ transport / transportDescriptor: {...} }`.
        if let descriptor = try? JSONDecoder().decode(SeWireTransportDescriptor.self, from: data), descriptor.isUsable {
            return descriptor
        }
        if let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let wrapped = body["data"],
           let payload = try? JSONSerialization.data(withJSONObject: wrapped),
           let descriptor = try? JSONDecoder().decode(SeWireTransportDescriptor.self, from: payload),
           descriptor.isUsable {
            return descriptor
        }
        return HostIdentityClient.decodeTransport(data)
    }
}
