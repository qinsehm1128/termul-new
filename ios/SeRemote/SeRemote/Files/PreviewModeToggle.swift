import SwiftUI

/// The prototype's Preview / Source switch, shared by the inline preview card
/// and the full-screen terminal file cover.
nonisolated enum PreviewMode: String, CaseIterable, Sendable {
    case rendered
    case source

    var title: String {
        switch self {
        case .rendered: String(localized: "Preview")
        case .source: String(localized: "Source")
        }
    }
}

/// Prototype-sized Preview / Source switch; defaults to rendered.
struct PreviewModeToggle: View {
    @Environment(\.sePalette) private var palette
    @Binding var mode: PreviewMode

    var body: some View {
        HStack(spacing: 2) {
            ForEach(PreviewMode.allCases, id: \.self) { option in
                Button {
                    mode = option
                } label: {
                    Text(option.title)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(mode == option ? palette.onAccent : palette.inkTertiary)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 26)
                        .background(
                            mode == option ? palette.ink : Color.clear,
                            in: Capsule(style: .continuous)
                        )
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(mode == option ? .isSelected : [])
            }
        }
        .padding(2)
        .background(palette.cardAlt, in: Capsule(style: .continuous))
        .overlay {
            Capsule(style: .continuous).stroke(palette.stroke, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Preview mode"))
    }
}
