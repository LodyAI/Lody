import ActivityKit
import Foundation
import SwiftUI
import WidgetKit

@main
struct LodyLiveActivityWidgetBundle: WidgetBundle {
    var body: some Widget {
        LodyHomeScreenWidget()
        LodyTokenUsageWidget()
        LodyProviderQuotaWidget()
        LodyLiveActivityWidget()
    }
}

struct LodyLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        return ActivityConfiguration(for: LodyConversationLiveActivityAttributes.self) { context in
            LodyActivityContentView(context: context)
                .activityBackgroundTint(LodyWidgetAppearance.background)
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    LodyActivityBrand(compact: true)
                        .padding(.leading, 10)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    LodyConversationRows(items: Array(context.state.items.prefix(3)))
                        .padding(.horizontal, 14)
                        .padding(.top, 4)
                }
            } compactLeading: {
                LodyCompactIslandMark(status: context.state.items.first?.status ?? .unread)
            } compactTrailing: {
                Text("\(context.state.totalCount)")
                    .font(.caption.weight(.bold))
                    .monospacedDigit()
                    .foregroundStyle(.white)
            } minimal: {
                LodyMinimalIslandMark(
                    status: context.state.items.first?.status ?? .unread,
                    totalCount: context.state.totalCount
                )
            }
            .keylineTint(statusColor(context.state.items.first?.status ?? .unread))
        }
        .addLodySupplementalActivityFamilies()
    }
}

private extension ActivityConfiguration {
    func addLodySupplementalActivityFamilies() -> some WidgetConfiguration {
        // Keep this as an opaque-return helper with explicit returns: there is no
        // WidgetConfigurationBuilder, and inlining this branch makes body types diverge.
        if #available(iOSApplicationExtension 18.0, *) {
            return self.supplementalActivityFamilies([.small])
        } else {
            return self
        }
    }
}

private struct LodyActivityContentView: View {
    let context: ActivityViewContext<LodyConversationLiveActivityAttributes>

    var body: some View {
        if #available(iOSApplicationExtension 18.0, *) {
            LodySupplementalActivityView(context: context)
        } else {
            LodyLockScreenActivityView(context: context)
        }
    }
}

@available(iOSApplicationExtension 18.0, *)
private struct LodySupplementalActivityView: View {
    @Environment(\.activityFamily) private var activityFamily
    let context: ActivityViewContext<LodyConversationLiveActivityAttributes>

    var body: some View {
        switch activityFamily {
        case .small:
            LodyWatchSmallActivityView(context: context)
        case .medium:
            LodyLockScreenActivityView(context: context)
        @unknown default:
            LodyLockScreenActivityView(context: context)
        }
    }
}

private struct LodyLockScreenActivityView: View {
    let context: ActivityViewContext<LodyConversationLiveActivityAttributes>

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                LodyActivityBrand(compact: false)
            }

            LodyConversationRows(items: Array(context.state.items.prefix(4)))

            if context.state.totalCount > context.state.items.prefix(4).count {
                Text(
                    String(
                        format: lodyLiveActivityLocalized("liveActivity.more"),
                        context.state.totalCount - context.state.items.prefix(4).count
                    )
                )
                    .font(.caption2.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(.white.opacity(0.54))
            }
        }
        .padding(16)
        .foregroundStyle(.white)
    }
}

@available(iOSApplicationExtension 18.0, *)
private struct LodyWatchSmallActivityView: View {
    let context: ActivityViewContext<LodyConversationLiveActivityAttributes>

    private var featuredItem: LodyConversationLiveActivityAttributes.ConversationItem? {
        context.state.items.first
    }

    private var counts: LodyResolvedStatusCounts {
        LodyResolvedStatusCounts(state: context.state)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                Text("Lody")
                    .font(.system(size: 12, weight: .bold, design: .rounded))
                    .lineLimit(1)

                Spacer(minLength: 4)

                HStack(spacing: 4) {
                    LodyStatusDot(status: .running, size: 6)
                    Text("\(counts.running)")
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .monospacedDigit()
                }
                .foregroundStyle(.white.opacity(0.86))
            }

            if let featuredItem {
                HStack(spacing: 4) {
                    LodyStatusDot(status: featuredItem.status, size: 6)
                    Text(lodyLiveActivityConversationLabel(featuredItem))
                        .font(.system(size: 10, weight: .semibold, design: .rounded))
                        .foregroundStyle(statusColor(featuredItem.status))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)

                    Text(featuredItem.title)
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .lineLimit(1)
                        .minimumScaleFactor(0.82)
                }
            }

            HStack(spacing: 4) {
                LodyWatchCountCard(
                    label: lodyLiveActivityLocalized("liveActivity.count.permission"),
                    count: counts.waiting,
                    status: .permission
                )
                LodyWatchCountCard(
                    label: lodyLiveActivityLocalized("liveActivity.count.running"),
                    count: counts.running,
                    status: .running
                )
                LodyWatchCountCard(
                    label: lodyLiveActivityLocalized("liveActivity.count.unread"),
                    count: counts.unread,
                    status: .unread
                )
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .foregroundStyle(.white)
    }
}

private struct LodyWatchCountCard: View {
    let label: String
    let count: Int
    let status: LodyConversationActivityStatus

    var body: some View {
        HStack(spacing: 3) {
            Text(label)
                .font(.system(size: 8, weight: .semibold, design: .rounded))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
            Text("\(count)")
                .font(.system(size: 10, weight: .bold, design: .rounded))
                .monospacedDigit()
                .lineLimit(1)
        }
        .foregroundStyle(.white)
        .frame(maxWidth: .infinity, minHeight: 20)
        .padding(.horizontal, 4)
        .background(statusColor(status).opacity(count > 0 ? 0.26 : 0.12))
        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
}

private struct LodyResolvedStatusCounts {
    let waiting: Int
    let running: Int
    let unread: Int

    init(state: LodyConversationLiveActivityAttributes.ContentState) {
        let statusCounts = state.statusCounts
        waiting = statusCounts.permission + statusCounts.question
        running = statusCounts.running
        unread = statusCounts.unread
    }
}

private struct LodyMiniConversationRow: View {
    let item: LodyConversationLiveActivityAttributes.ConversationItem

    var body: some View {
        HStack(spacing: 6) {
            LodyStatusDot(status: item.status, size: 6)
            Text(lodyLiveActivityConversationLabel(item))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(statusColor(item.status))
                .lineLimit(1)

            Text(item.title)
                .font(.caption2.weight(.medium))
                .foregroundStyle(.white.opacity(0.74))
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 6)

            Text(item.updatedAtLabel)
                .font(.caption2.monospacedDigit().weight(.medium))
                .foregroundStyle(.white.opacity(0.46))
                .lineLimit(1)
        }
    }
}

private struct LodyActivityBrand: View {
    let compact: Bool

    var body: some View {
        HStack(spacing: compact ? 6 : 8) {
            LodyLogoMark(size: compact ? 17 : 22)
            Text("Lody")
                .font((compact ? Font.caption : Font.title3).weight(.bold))
                .foregroundStyle(.white)
                .lineLimit(1)
        }
    }
}

private struct LodyCompactIslandMark: View {
    let status: LodyConversationActivityStatus

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            LodyLogoMark(size: 17)

            LodyStatusDot(status: status, size: 5)
                .background(Circle().fill(.black))
                .offset(x: -1, y: -1)
        }
        .frame(width: 22, height: 20)
    }
}

private struct LodyMinimalIslandMark: View {
    let status: LodyConversationActivityStatus
    let totalCount: Int

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            LodyLogoMark(size: 16)
                .padding(2)
                .background(Circle().fill(.white.opacity(0.10)))
                .overlay(Circle().stroke(statusColor(status), lineWidth: 1.2))
                .frame(width: 22, height: 22)

            Text(minimalCountLabel(totalCount))
                .font(.system(size: 6.5, weight: .black, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(.black)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .padding(.horizontal, 2)
                .frame(minWidth: 10, minHeight: 9)
                .background(Capsule().fill(statusColor(status)))
                .offset(x: -1, y: -1)
        }
        .frame(width: 28, height: 28)
    }
}

private struct LodyConversationRows: View {
    let items: [LodyConversationLiveActivityAttributes.ConversationItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(items, id: \.id) { item in
                LodyConversationRow(item: item)
            }
        }
    }
}

private struct LodyConversationRow: View {
    let item: LodyConversationLiveActivityAttributes.ConversationItem

    var body: some View {
        HStack(spacing: 7) {
            LodyStatusDot(status: item.status)
            Text(lodyLiveActivityConversationLabel(item))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(statusColor(item.status))
                .frame(width: 56, alignment: .leading)
                .lineLimit(1)
                .minimumScaleFactor(0.75)

            LodyAgentLogo(kind: item.agentLogoKind, text: item.agentLogoText)

            Text(item.title)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(0)

            Spacer(minLength: 6)

            Text(item.updatedAtLabel)
                .font(.caption2.monospacedDigit().weight(.medium))
                .foregroundStyle(.white.opacity(0.56))
                .frame(minWidth: 58, alignment: .trailing)
                .lineLimit(1)
                .layoutPriority(2)
        }
    }
}

private struct LodyStatusDot: View {
    let status: LodyConversationActivityStatus
    var size: CGFloat = 8

    var body: some View {
        Circle()
            .fill(statusColor(status))
            .frame(width: size, height: size)
            .shadow(color: statusColor(status).opacity(0.55), radius: 4, x: 0, y: 0)
    }
}

private func statusColor(_ status: LodyConversationActivityStatus) -> Color {
    switch status {
    case .permission:
        return LodyWidgetAppearance.waiting
    case .question:
        return Color(red: 0.50, green: 0.68, blue: 1.0)
    case .running:
        return LodyWidgetAppearance.running
    case .unread:
        return LodyWidgetAppearance.unread
    }
}

private func minimalCountLabel(_ count: Int) -> String {
    if count > 9 {
        return "9+"
    }
    return "\(max(0, count))"
}
