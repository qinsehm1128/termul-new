import SwiftUI
import UIKit

/// Pure local, 120fps read-only snapshot reader for the active terminal.
/// Uses `screen_read` on demand so scrolling long logs or TUI output never
/// sends wheel events to the host PTY or moves the desktop viewport.
struct TerminalSnapshotReaderSheet: View {
    let session: WorkspaceSession
    let terminalId: String
    let title: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme

    @State private var reply: HostScreenReadReply?
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var copiedCount = 0
    @State private var fontSize: CGFloat = 12
    @State private var capturedAt: Date?

    private var snapshotText: String? {
        guard let reply, reply.appliedSeq != nil, reply.status.isReady else { return nil }
        return reply.text
    }

    private var lineCount: Int {
        guard let text = snapshotText, !text.isEmpty else { return 0 }
        return text.components(separatedBy: .newlines).count
    }

    var body: some View {
        NavigationStack {
            Group {
                if loading && snapshotText == nil {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("Loading snapshot…")
                            .font(SeNocturneType.font(12, mono: true))
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let errorMessage, snapshotText == nil {
                    VStack(spacing: 12) {
                        Text(errorMessage)
                            .font(SeNocturneType.font(13))
                            .foregroundStyle(palette.danger)
                            .multilineTextAlignment(.center)
                        Button(String(localized: "Retry")) {
                            Task { await capture() }
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let text = snapshotText {
                    ScrollViewReader { proxy in
                        ScrollView([.vertical, .horizontal]) {
                            VStack(alignment: .leading, spacing: 0) {
                                Text(verbatim: text)
                                    .font(SeNocturneType.font(fontSize, mono: true))
                                    .foregroundStyle(palette.ink)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                                Color.clear
                                    .frame(height: 1)
                                    .id("snapshot-bottom")
                            }
                        }
                        .onAppear {
                            proxy.scrollTo("snapshot-bottom", anchor: .bottom)
                        }
                        .onChange(of: capturedAt) { _, _ in
                            proxy.scrollTo("snapshot-bottom", anchor: .bottom)
                        }
                    }
                    .background(palette.terminalCanvas)
                } else {
                    VStack(spacing: 10) {
                        Text("No snapshot text available")
                            .font(SeNocturneType.font(13))
                            .foregroundStyle(palette.inkSecondary)
                        Button(String(localized: "Refresh")) {
                            Task { await capture() }
                        }
                        .buttonStyle(.bordered)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(theme.sheetSurface)
            .navigationTitle(Text(verbatim: title.isEmpty ? String(localized: "Snapshot") : title))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Done")) { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if lineCount > 0 {
                        Text(verbatim: "\(lineCount)L")
                            .font(SeNocturneType.font(10, mono: true))
                            .foregroundStyle(palette.inkSecondary)
                    }
                    Button {
                        fontSize = max(9, fontSize - 1)
                    } label: {
                        Image(systemName: "textformat.size.smaller")
                    }
                    .accessibilityLabel(Text("Smaller text"))

                    Button {
                        fontSize = min(18, fontSize + 1)
                    } label: {
                        Image(systemName: "textformat.size.larger")
                    }
                    .accessibilityLabel(Text("Larger text"))

                    if let text = snapshotText, !text.isEmpty {
                        Button {
                            UIPasteboard.general.string = text
                            copiedCount &+= 1
                        } label: {
                            Image(systemName: copiedCount > 0 ? "checkmark" : "doc.on.doc")
                        }
                        .accessibilityLabel(Text("Copy snapshot"))
                    }

                    Button {
                        Task { await capture() }
                    } label: {
                        if loading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(loading)
                    .accessibilityLabel(Text("Refresh snapshot"))
                }
            }
        }
        .seHaptic(.selection, trigger: copiedCount)
        .task {
            await capture()
        }
    }

    private func capture() async {
        guard !loading else { return }
        loading = true
        errorMessage = nil
        defer { loading = false }
        do {
            let result = try await session.terminalSocket.screenRead(terminalId: terminalId, maxLines: 500)
            reply = result
            capturedAt = Date()
            if result.appliedSeq == nil || !result.status.isReady {
                errorMessage = ScreenTextPresentation.explanation(result.status.state)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
