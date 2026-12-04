import Foundation
import Network

nonisolated enum HostNetwork {
    /// After an iPhone reboot, Wi-Fi can be associated while DNS/Cloudflare
    /// still fail. Wait for a usable path before the first health probe.
    nonisolated static func waitUntilReady(timeoutSeconds: Double = 12) async {
        let gate = PathGate()
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { path in
            if path.status == .satisfied {
                gate.open()
            }
        }
        // Same bundle-derived stem as the log subsystem: this label shows up in
        // crash reports and the debugger, so it should name the app that shipped.
        monitor.start(queue: DispatchQueue(label: "\(HostLog.subsystem).path"))
        defer { monitor.cancel() }
        await gate.wait(timeoutSeconds: timeoutSeconds)
    }
}

nonisolated private final class PathGate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var continuation: CheckedContinuation<Void, Never>?

    func open() {
        lock.lock()
        opened = true
        let waiting = continuation
        continuation = nil
        lock.unlock()
        waiting?.resume()
    }

    func wait(timeoutSeconds: Double) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            lock.lock()
            if opened {
                lock.unlock()
                continuation.resume()
                return
            }
            self.continuation = continuation
            lock.unlock()
            DispatchQueue.global().asyncAfter(deadline: .now() + timeoutSeconds) { [weak self] in
                self?.open()
            }
        }
    }
}

/// The shared HTTP pool. Stale HTTP/1.1 Keep-Alive sockets survive a network
/// path change (Wi-Fi ↔ cellular, VPN up/down, foreground resume) and make
/// the next request hang for the full 20 s request timeout on a connection
/// that will never answer. Flushing the pool replaces the `URLSession`, so
/// those sockets are discarded instead of being reused.
nonisolated enum HostURLSession {
    private static let lock = NSLock()
    private nonisolated(unsafe) static var _generation = 0
    private nonisolated(unsafe) static var _shared: URLSession = makeSession()

    /// Monotonic counter bumped by every `resetPool`. Lets tests and callers
    /// prove a reset actually happened without relying on object identity.
    nonisolated static var generation: Int {
        lock.lock()
        defer { lock.unlock() }
        return _generation
    }

    nonisolated static var shared: URLSession {
        lock.lock()
        defer { lock.unlock() }
        return _shared
    }

    /// Execute a request against the current pooled `URLSession`, creating the
    /// `URLSessionDataTask` synchronously under `lock` so `resetPool(reason:)`
    /// can never call `finishTasksAndInvalidate()` before task creation finishes.
    /// Eliminates `NSGenericException: Task created in a session that has been
    /// invalidated` (`SIGABRT`) on concurrent network path changes / retries.
    nonisolated static func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        let holder = DataTaskHolder()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let task: URLSessionDataTask = lock.withLock {
                    _shared.dataTask(with: request) { data, response, error in
                        if let error {
                            continuation.resume(throwing: error)
                        } else if let response {
                            continuation.resume(returning: (data ?? Data(), response))
                        } else {
                            continuation.resume(throwing: URLError(.badServerResponse))
                        }
                    }
                }
                let shouldCancel = holder.install(task)
                task.resume()
                if shouldCancel {
                    task.cancel()
                }
            }
        } onCancel: {
            holder.cancel()
        }
    }

    /// Replace the pool. New requests use a fresh session, so stale idle
    /// sockets are never reused. In-flight requests are left to finish (or
    /// hit their own timeout) on the old session: a VPN such as Shadowrocket
    /// reports dozens of path changes per minute, and cancelling then aborted
    /// healthy uploads mid-body (host answered 400 "failed to buffer body").
    nonisolated static func resetPool(reason: String) {
        lock.lock()
        let old = _shared
        _shared = makeSession()
        _generation += 1
        let generation = _generation
        lock.unlock()
        old.finishTasksAndInvalidate()
        HostLog.session.info("HTTP pool reset (#\(generation, privacy: .public)): \(reason, privacy: .public)")
    }

    nonisolated private static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        // PathGate already waited for a usable route. Waiting again lets a
        // cold-launch health probe sit on the spinner until the process dies.
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 45
        return URLSession(configuration: configuration)
    }
}

nonisolated private final class DataTaskHolder: @unchecked Sendable {
    private let lock = NSLock()
    private var task: URLSessionDataTask?
    private var cancelled = false

    /// Store the created task; returns `true` if cancellation already fired.
    func install(_ task: URLSessionDataTask) -> Bool {
        lock.withLock {
            self.task = task
            return cancelled
        }
    }

    func cancel() {
        let active: URLSessionDataTask? = lock.withLock {
            cancelled = true
            return task
        }
        active?.cancel()
    }
}
