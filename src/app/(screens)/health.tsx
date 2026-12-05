import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import type { NativeIconName } from "@/components/native/icons"
import { HEALTH_PRESENTATION } from "@/components/native/status"
import { HealthStatus, type HealthIssue, useOverview } from "@/lib/hooks/data/overview"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import { useDataStore } from "@/lib/stores/data"
import { router, Stack } from "expo-router"
import { Platform } from "react-native"

const STATUS_DESCRIPTION: Record<HealthStatus, string> = {
  [HealthStatus.HEALTHY]: "Everything being monitored is running normally.",
  [HealthStatus.DEGRADED]: "Infrastructure is reachable, but one or more resources need attention.",
  [HealthStatus.UNHEALTHY]: "A Coolify connection or deployment server is unreachable.",
  [HealthStatus.UNKNOWN]: "Cooler does not have enough current data to determine health.",
}

const ISSUE_ICON: Record<HealthIssue["kind"], NativeIconName> = {
  connection: "server",
  instance: "instance",
  resource: "resource",
  data: "data",
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

export default function HealthDetailsScreen() {
  const { options } = useScreenOptions()
  const overview = useOverview()
  const statusColors = useStatusColors()
  const status = HEALTH_PRESENTATION[overview.healthStatus]
  const dismissedIssueIds = useDataStore((state) => state.dismissedHealthIssueIds)
  const dismissHealthIssue = useDataStore((state) => state.dismissHealthIssue)
  const restoreHealthIssues = useDataStore((state) => state.restoreHealthIssues)
  const dismissedIssues = new Set(dismissedIssueIds)
  const visibleIssues = overview.healthIssues.filter((issue) => !dismissedIssues.has(issue.id))
  const dismissedCount = overview.healthIssues.length - visibleIssues.length

  const openIssue = (issue: HealthIssue) => {
    if (!issue.target) return
    router.navigate({
      pathname: "/(screens)/(resources)/[id]",
      params: { id: issue.target.id, type: issue.target.type },
    })
  }

  const issuesTitle =
    overview.healthIssues.length === 0
      ? "All Clear"
      : visibleIssues.length === 0
        ? "No Visible Issues"
        : "What Needs Attention"
  const issuesFooter =
    overview.healthIssues.length === 0
      ? "No current infrastructure issues were found."
      : visibleIssues.length === 0
        ? `${plural(dismissedCount, "issue is", "issues are")} currently dismissed.`
        : `${plural(visibleIssues.length, "issue", "issues")} shown from the latest report. ${Platform.OS === "ios" ? "Swipe left" : "Use the close button"} to dismiss.`

  return (
    <>
      <Stack.Screen
        options={options({
          title: "Status Details",
          headerBackButtonDisplayMode: "minimal",
          headerTransparent: Platform.OS === "ios",
        })}
      />

      <NativeForm>
        <NativeForm.Section title="Overall Status">
          <NativeForm.Row
            icon={status.icon}
            iconColor={statusColors[status.tone]}
            title={overview.healthStatus}
            subtitle={STATUS_DESCRIPTION[overview.healthStatus]}
          />
        </NativeForm.Section>

        <NativeForm.Section title={issuesTitle} footer={issuesFooter}>
          {visibleIssues.map((issue) => {
            const tone = HEALTH_PRESENTATION[issue.severity].tone
            return (
              <NativeForm.Row
                key={issue.id}
                icon={ISSUE_ICON[issue.kind]}
                iconColor={statusColors[tone]}
                title={issue.title}
                subtitle={issue.description}
                onPress={issue.target ? () => openIssue(issue) : undefined}
                actions={[
                  {
                    title: "Dismiss",
                    icon: "dismiss",
                    role: "destructive",
                    onPress: () => dismissHealthIssue(issue.id),
                  },
                ]}
              />
            )
          })}
          {dismissedCount > 0 && (
            <NativeForm.Button
              icon="restore"
              title={`Show ${dismissedCount} Dismissed`}
              onPress={restoreHealthIssues}
            />
          )}
        </NativeForm.Section>
      </NativeForm>
    </>
  )
}
