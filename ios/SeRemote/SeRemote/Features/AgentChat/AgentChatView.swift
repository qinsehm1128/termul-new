import SwiftUI

/// Hooked conversations reuse the ACP transcript rows, but never its transport or session store.
struct AgentChatView: View {
    @Bindable var store: AgentChatStore
    var onQuickApprove: (() async -> Void)? = nil
    @Environment(\.sePalette) private var palette
    @FocusState private var composerFocused: Bool
    @State private var confirmStop = false
    @State private var approving = false
    @State private var isNearBottom = true
    /// Materialized once per transcript change (mirrors `ChatView`), never per
    /// `body` evaluation: `body` binds `$store.draft`, so rebuilding here would
    /// re-walk and re-diff the whole transcript on every keystroke.
    @State private var renderedTimeline: [ChatTimelineItem] = []

    private func rebuildTimeline() {
        renderedTimeline = ChatTimeline.build(
            messages: store.messages,
            tools: store.toolCalls.map(\.card),
            activeTurn: false
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            transcript
            if !store.isReady && !store.isLoading && !store.messages.isEmpty {
                Text("Conversation is degraded. Use the terminal to continue.")
                    .font(.footnote).foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 16)
            }
            if let error = store.errorMessage {
                HStack {
                    Text(error).font(.footnote).foregroundStyle(palette.danger)
                    Spacer(minLength: 4)
                    Button("Retry") { Task { await store.retry() } }
                        .frame(minWidth: 44, minHeight: 44)
                }
                .padding(.horizontal, 16)
            }
            if !store.canInput && store.canView {
                Text("Read-only link — use the terminal on the host to reply.")
                    .font(.footnote).foregroundStyle(palette.inkSecondary)
                    .padding(16)
            } else if store.canView {
                composer
            }
        }
        .background(palette.canvas)
        // `initial: true` materializes the timeline on first render, so no
        // separate onAppear pass is needed. `AgentChatToolCall` itself is not
        // Equatable; the card projection is, and it carries exactly the fields
        // the timeline reads.
        .onChange(of: store.messages, initial: true) { _, _ in rebuildTimeline() }
        .onChange(of: store.toolCalls.map(\.card), initial: true) { _, _ in rebuildTimeline() }
        .confirmationDialog("Stop this agent?", isPresented: $confirmStop, titleVisibility: .visible) {
            Button("Stop agent", role: .destructive) { Task { await store.control(.stop) } }
        } message: {
            Text("This stops the agent, not the terminal. The terminal remains available.")
        }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    if store.isBrowsingOlder {
                        Button("Return to latest") { Task { await store.returnToLatest() } }
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .accessibilityIdentifier("agent-chat-return-latest")
                    }
                    if store.olderCursor != nil {
                        Button(store.isLoadingOlder ? "Loading…" : "Load older messages") {
                            let anchor = store.messages.first?.id
                            Task {
                                await store.loadOlder()
                                if let anchor { proxy.scrollTo(anchor, anchor: .top) }
                            }
                        }
                        .disabled(store.isLoadingOlder)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .accessibilityIdentifier("agent-chat-load-older")
                    }
                    if store.messages.isEmpty {
                        emptyState
                    }
                    ForEach(renderedTimeline) { item in
                        switch item {
                        case .user(let message), .agent(let message):
                            MessageBubble(message: message, agentName: store.agent, sourceLabel: "HOOK")
                                .id(message.id)
                        case .activity(let activity):
                            ActivityDisclosure(activity: activity)
                                .id(activity.id)
                        }
                    }
                    ForEach(store.toolCalls.filter { !$0.detail.isEmpty }) { tool in
                        DisclosureGroup(tool.title) {
                            Text(tool.detail).font(.footnote.monospaced()).textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .font(.footnote)
                        .foregroundStyle(palette.inkSecondary)
                    }
                    ForEach(store.deliveries) { delivery in
                        VStack(alignment: .trailing, spacing: 4) {
                            // Deliveries are receipts, not fabricated transcript user messages.
                            Text(delivery.text).textSelection(.enabled)
                            Text(delivery.label).font(.caption).foregroundStyle(palette.inkSecondary)
                            if store.canForceDelivery(delivery.id) {
                                Button("Send now") { Task { await store.forceSend(delivery.id) } }
                                    .disabled(store.isSubmitting)
                                    .accessibilityIdentifier("agent-chat-send-now-\(delivery.id)")
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .padding(12)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                    }
                    Color.clear.frame(height: 1).id("agent-chat-bottom")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - 80
            } action: { _, value in
                isNearBottom = value
            }
            .onChange(of: store.cursor) { _, _ in
                if isNearBottom { proxy.scrollTo("agent-chat-bottom", anchor: .bottom) }
            }
        }
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 8) {
            if store.isLoading {
                ProgressView("Loading conversation…")
            } else if !store.canView {
                Text("This link does not allow viewing terminal conversations.")
            } else if store.isReady {
                Text("No conversation yet").font(.headline)
                Text("Messages appear here when the agent writes its transcript.")
            } else {
                Text("Conversation unavailable").font(.headline)
                Text("Start a supported agent with hooks enabled, or return to the terminal.")
                if store.errorMessage == nil {
                    Button("Retry") { Task { await store.retry() } }
                        .frame(minWidth: 44, minHeight: 44)
                        .accessibilityIdentifier("agent-chat-retry")
                }
            }
            if let reason = store.reason, !reason.isEmpty {
                Text(reason).font(.footnote).textSelection(.enabled)
            }
        }
        .foregroundStyle(palette.inkSecondary)
        .frame(maxWidth: .infinity, minHeight: 160, alignment: .leading)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let kind = store.hookKind,
               kind.localizedCaseInsensitiveContains("permission") || kind.localizedCaseInsensitiveContains("approval") {
                HStack(spacing: 10) {
                    Text("Approval required — continue in the terminal.")
                        .font(.footnote)
                        .foregroundStyle(palette.warning)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    if let onQuickApprove, store.canInput {
                        Button {
                            guard !approving else { return }
                            approving = true
                            Task {
                                await onQuickApprove()
                                approving = false
                            }
                        } label: {
                            Text(verbatim: approving ? "…" : "Approve")
                                .font(SeNocturneType.font(11.5, weight: .semibold))
                                .foregroundStyle(palette.warning)
                                .padding(.horizontal, 10)
                                .frame(height: 28)
                                .background(palette.warningSubtle, in: Capsule(style: .continuous))
                                .overlay {
                                    Capsule(style: .continuous)
                                        .strokeBorder(palette.warning.opacity(0.45), lineWidth: 1)
                                }
                        }
                        .buttonStyle(SePressable())
                        .disabled(approving)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(palette.warningSubtle.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            if let notice = store.submissionNotice, store.deliveries.isEmpty {
                Text(notice).font(.caption).foregroundStyle(palette.inkSecondary)
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Message agent…", text: $store.draft, axis: .vertical)
                    .lineLimit(1...6)
                    .focused($composerFocused)
                    .disabled(!store.isReady || store.isSubmitting)
                    .padding(12)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityIdentifier("agent-chat-composer")
                Button {
                    Task { await store.send() }
                } label: {
                    Image(systemName: "arrow.up")
                        .frame(width: 44, height: 44)
                        .foregroundStyle(store.canSend ? palette.canvas : palette.inkTertiary)
                        .background(store.canSend ? palette.ink : palette.surface, in: Circle())
                }
                .disabled(!store.canSend)
                .accessibilityLabel(Text("Send message"))
                .accessibilityIdentifier("agent-chat-send")
            }
            HStack {
                Button("Interrupt", systemImage: "pause.fill") { Task { await store.control(.interrupt) } }
                    .disabled(!store.canControl)
                    .frame(minHeight: 44)
                Spacer()
                Button("Stop agent", systemImage: "stop.fill", role: .destructive) { confirmStop = true }
                    .disabled(!store.canControl)
                    .frame(minHeight: 44)
                Button {
                    composerFocused = false
                } label: {
                    Image(systemName: "keyboard.chevron.compact.down").frame(width: 44, height: 44)
                }
                .accessibilityLabel(Text("Dismiss keyboard"))
            }
            .font(.footnote)
            .foregroundStyle(palette.inkSecondary)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(palette.canvas)
    }
}
