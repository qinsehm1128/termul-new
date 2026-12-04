import SwiftUI

@MainActor
struct SettingsView: View {
    @Bindable var settings: AppSettings
    var store: ConnectionStore? = nil
    /// The connected host's session, so Remote Control settings can bind real
    /// capabilities. `nil` on the home screen keeps host rows honest.
    var session: WorkspaceSession? = nil
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        SettingsScreen(settings: settings, store: store, onBack: { dismiss() })
            .environment(\.remoteControlSession, session)
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
    }
}

/// Environment carrier for the connected session (Settings is presented as a
/// shell sheet; the session is not otherwise reachable from the sheet).
private struct RemoteControlSessionKey: EnvironmentKey {
    static let defaultValue: WorkspaceSession? = nil
}

extension EnvironmentValues {
    var remoteControlSession: WorkspaceSession? {
        get { self[RemoteControlSessionKey.self] }
        set { self[RemoteControlSessionKey.self] = newValue }
    }
}
