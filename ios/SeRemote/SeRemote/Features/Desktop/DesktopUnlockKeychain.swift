import Foundation
import LocalAuthentication
import Security
import SwiftUI

/// Per-host Mac login password item (T13 / RV-003).
///
/// Stored with `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` and a
/// `.biometryCurrentSet` access control: it only leaves the Secure Enclave
/// after a fresh Face ID on this exact iPhone, never migrates to another device,
/// and is deleted on forget/unpair. It is never copied to the clipboard and
/// never logged.
nonisolated enum DesktopUnlockKeychain {
    private static let service = "com.se-manager.remote.unlock"

    nonisolated enum Outcome: Equatable, Sendable {
        case saved
        case biometryUnavailable
        case unidentifiedHost
        case keychain(OSStatus)
    }

    nonisolated enum ReadResult: Sendable {
        case password(String)
        case cancelled
        case unavailable
        case missing
    }

    /// An unidentified host must not share a keychain account with any Mac.
    static func account(hostID: String?) -> String? {
        guard let hostID, !hostID.isEmpty else { return nil }
        return "host:\(hostID)"
    }

    static func hasPassword(hostID: String?) -> Bool {
        guard let query = baseQuery(hostID) else { return false }
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        return status == errSecSuccess
    }

    /// Saves the password behind Face ID. Biometric enrollment must be
    /// available on this device; otherwise nothing is stored. The item is a
    /// generic password whose access control requires a fresh biometry on this
    /// device (`biometryCurrentSet`) and never migrates (`WhenPasscodeSetThisDeviceOnly`).
    static func save(_ password: String, hostID: String?) -> Outcome {
        guard let query = baseQuery(hostID) else { return .unidentifiedHost }
        guard LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
            return .biometryUnavailable
        }
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil
        ) else {
            return .keychain(errSecParam)
        }
        SecItemDelete(query as CFDictionary)
        var add = query
        add[kSecValueData as String] = Data(password.utf8)
        add[kSecAttrAccessControl as String] = access
        let status = SecItemAdd(add as CFDictionary, nil)
        return status == errSecSuccess ? .saved : .keychain(status)
    }

    /// Reads the password after a fresh Face ID prompt. `nil` when the
    /// user cancels or no item is stored.
    static func read(hostID: String?) async -> ReadResult {
        guard var query = baseQuery(hostID) else { return .missing }
        let context = LAContext()
        context.localizedReason = String(localized: "Unlock your Mac with Face ID")
        query[kSecReturnData as String] = true
        query[kSecUseAuthenticationContext as String] = context
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        switch status {
        case errSecSuccess:
            guard let data = item as? Data, let value = String(data: data, encoding: .utf8), !value.isEmpty else {
                return .missing
            }
            return .password(value)
        case errSecUserCanceled, errSecAuthFailed:
            return .cancelled
        case errSecItemNotFound:
            return .missing
        default:
            return .unavailable
        }
    }

    static func delete(hostID: String?) {
        guard let query = baseQuery(hostID) else { return }
        SecItemDelete(query as CFDictionary)
    }

    private static func baseQuery(_ hostID: String?) -> [String: Any]? {
        guard let account = account(hostID: hostID) else { return nil }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
    /// Result of an unlock attempt: success, or one honest sentence.
    nonisolated struct Failure: Error, Equatable, Sendable {
        let message: String
    }
}

/// Face ID unlock sheet (prototype 04). Reachable only when the host negotiated
/// `unlock`; the frozen host never does, so this sheet is a fail-closed path
/// that reports the host's stable refusal code honestly.
struct DesktopUnlockSheet: View {
    let hostID: String?
    let lockRevision: UInt64
    let keychain: DesktopUnlockKeychain.Type
    /// Hands the password to the socket, which refuses unless the host
    /// negotiated `unlock`. Returns false when nothing was sent.
    let send: (String, UInt64) -> Bool
    let onResult: (Result<Void, DesktopUnlockKeychain.Failure>) -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.dismiss) private var dismiss
    @State private var state: State = .idle
    @State private var message: String?

    init(
        hostID: String?,
        lockRevision: UInt64,
        keychain: DesktopUnlockKeychain.Type = DesktopUnlockKeychain.self,
        send: @escaping (String, UInt64) -> Bool,
        onResult: @escaping (Result<Void, DesktopUnlockKeychain.Failure>) -> Void
    ) {
        self.hostID = hostID
        self.lockRevision = lockRevision
        self.keychain = keychain
        self.send = send
        self.onResult = onResult
    }

    private enum State: Equatable { case idle, authenticating, sending, failed, done }

    var body: some View {
        VStack(spacing: 14) {
            Capsule()
                .fill(palette.inkTertiary.opacity(0.35))
                .frame(width: 36, height: 4)
                .padding(.top, 14)
            Image(systemName: "faceid")
                .font(.system(size: 28))
                .foregroundStyle(palette.ink)
                .padding(.top, 6)
            Text(String(localized: "Face ID unlock"))
                .font(SeNocturneType.font(19, weight: .semibold))
                .foregroundStyle(palette.ink)
            Text(copy)
                .font(SeNocturneType.font(12))
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 20)
            if let message {
                SeErrorBanner(message: message)
                    .padding(.horizontal, 18)
            }
            SeSolidButton(title: buttonTitle, icon: .lock) { start() }
                .disabled(state == .authenticating || state == .sending || state == .done)
                .padding(.horizontal, 18)
            SeOutlineButton(title: String(localized: "Not now"), icon: .close) { dismiss() }
                .padding(.horizontal, 18)
                .padding(.bottom, 18)
        }
        .background(theme.sheetSurface)
        .presentationDetents([.medium])
    }

    private var buttonTitle: String {
        switch state {
        case .authenticating: String(localized: "Checking Face ID…")
        case .sending: String(localized: "Unlocking…")
        case .done: String(localized: "Unlocked")
        default: String(localized: "Unlock")
        }
    }

    private var copy: String {
        String(localized: "The password is stored only in this iPhone's keychain. After you confirm with Face ID it is sent over the encrypted direct link to this Mac; it is never relayed.")
    }

    private func start() {
        guard state == .idle || state == .failed else { return }
        state = .authenticating
        message = nil
        Task { @MainActor in
            switch await keychain.read(hostID: hostID) {
            case let .password(value):
                state = .sending
                // The socket refuses to send unless the host negotiated `unlock`;
                // the frozen host never does, so this reports the stable code
                // instead of pretending success.
                if send(value, lockRevision) {
                    state = .done
                    message = nil
                    onResult(.success(()))
                } else {
                    state = .failed
                    message = String(localized: "This Mac does not accept remote unlock (UNLOCK_NOT_AVAILABLE). Unlock it on the Mac.")
                    onResult(.failure(.init(message: message ?? "")))
                }
            case .cancelled:
                state = .idle
            case .missing:
                state = .failed
                message = String(localized: "No unlock password is saved for this Mac. Add one in Remote Control settings.")
                onResult(.failure(.init(message: message ?? "")))
            case .unavailable:
                state = .failed
                message = String(localized: "Face ID is not available. Try again later.")
                onResult(.failure(.init(message: message ?? "")))
            }
        }
    }
}
