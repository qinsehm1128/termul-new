import SwiftUI

/// Navigation chrome for the read-only terminal text snapshot.
struct ScreenFeatureView: View {
    @Environment(\.sePalette) private var palette
    @Environment(\.dismiss) private var dismiss

    let session: WorkspaceSession

    @State private var selectedTerminalId: String?

    var body: some View {
        ScreenTextFeatureView(session: session, selectedId: $selectedTerminalId)
            .background(palette.canvas.ignoresSafeArea())
            .foregroundStyle(palette.ink)
            .navigationBarBackButtonHidden(true)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
            .toolbarBackground(palette.canvas, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: {
                        SeIconView(icon: .back, size: 15, stroke: 1.7, color: palette.inkSecondary)
                            .frame(width: 32, height: 32)
                            .background(palette.card, in: RoundedRectangle(cornerRadius: NocturneToolMetrics.controlRadius))
                            .overlay {
                                RoundedRectangle(cornerRadius: NocturneToolMetrics.controlRadius)
                                    .strokeBorder(palette.stroke, lineWidth: 1)
                            }
                            .frame(minWidth: NocturneToolMetrics.minimumTarget,
                                   minHeight: NocturneToolMetrics.minimumTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(String(localized: "Back"))
                }

                ToolbarItem(placement: .principal) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Text snapshot")
                            .font(SeNocturneType.font(14, weight: .semibold))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        Text(verbatim: subtitle)
                            .font(SeNocturneType.monoSmall)
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                    }
                }
            }
    }

    private var subtitle: String {
        let host = session.origin.host() ?? String(localized: "Host")
        guard let terminal = session.terminals.terminals.first(where: { $0.id == selectedTerminalId })
        else { return host }
        let title = terminal.title.isEmpty ? terminal.id : terminal.title
        return "\(host) · \(title)"
    }
}
