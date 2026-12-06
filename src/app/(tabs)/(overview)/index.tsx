import { NewServerSheet } from "@/components/custom/new-server"
import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { toolbarIcon } from "@/components/native/icons"
import { HEALTH_PRESENTATION } from "@/components/native/status"
import { refreshCoolifyData } from "@/lib/hooks/data/coolify"
import { HealthStatus, useOverview } from "@/lib/hooks/data/overview"
import { useDemoMode } from "@/lib/hooks/demo/mode"
import { useDataStore } from "@/lib/stores/data"
import { isAppleDevice } from "@/lib/utils"
import { router, Stack } from "expo-router"
import { useState } from "react"

const HEALTH_DESCRIPTION: Record<HealthStatus, string> = {
  [HealthStatus.HEALTHY]: "Everything being monitored is running normally.",
  [HealthStatus.DEGRADED]: "A resource is stopped or failing and needs your attention.",
  [HealthStatus.UNHEALTHY]: "A Coolify connection or deployment target is unreachable.",
  [HealthStatus.UNKNOWN]: "There is not enough resource data to determine health yet.",
}

type InfraId = "servers" | "instances" | "resources"

const openInfra = (id: InfraId) => router.navigate({ pathname: "/infra/[id]", params: { id } })
const openNotifications = () => router.navigate("/notifications")

export default function OverviewScreen() {
  // data
  const overviewData = useOverview()
  const statusColors = useStatusColors()
  const health = HEALTH_PRESENTATION[overviewData.healthStatus]
  const healthDescription =
    overviewData.healthStatus === HealthStatus.HEALTHY && overviewData.dismissedHealthIssueCount > 0
      ? `${overviewData.dismissedHealthIssueCount} current ${overviewData.dismissedHealthIssueCount === 1 ? "issue is" : "issues are"} dismissed.`
      : overviewData.failedServerCount > 0
        ? `${overviewData.failedServerCount} Coolify ${overviewData.failedServerCount === 1 ? "connection could" : "connections could"} not be refreshed.`
        : HEALTH_DESCRIPTION[overviewData.healthStatus]
  const showHealthDetails = overviewData.healthIssues.length > 0

  // demo
  const hasHydrated = useDataStore((state) => state.hasHydrated)
  const { isDemo, busy: demoBusy, startDemo } = useDemoMode()
  const [newServerOpen, setNewServerOpen] = useState(false)
  const showGetStarted = hasHydrated && !isDemo && overviewData.servers.length === 0

  // ui
  return (
    <>
      {/* notifications sit on the leading side on apple devices, beside add elsewhere */}
      {isAppleDevice() ? (
        <Stack.Toolbar placement="left">
          <Stack.Toolbar.Button
            icon={toolbarIcon("notify")}
            accessibilityLabel="Notifications"
            onPress={openNotifications}
          />
        </Stack.Toolbar>
      ) : null}
      <Stack.Toolbar placement="right">
        {isAppleDevice() ? null : (
          <Stack.Toolbar.Button
            icon={toolbarIcon("notify")}
            accessibilityLabel="Notifications"
            onPress={openNotifications}
          />
        )}
        <Stack.Toolbar.Button
          icon={toolbarIcon("add")}
          accessibilityLabel="Add a server"
          onPress={() => setNewServerOpen(true)}
        />
      </Stack.Toolbar>

      <NativeForm onRefresh={refreshCoolifyData}>
        {isDemo && (
          <NativeForm.Section>
            <NativeForm.Row
              icon="demo"
              title="Demo Mode"
              subtitle="You're exploring the demo with sample data. Exit it anytime in Settings."
            />
          </NativeForm.Section>
        )}

        {showGetStarted && (
          <NativeForm.Section
            title="Connect Your First Server"
            footer="Add a Coolify server to start monitoring, or try the demo to explore Cooler with sample data.">
            <NativeForm.Button
              icon="add"
              title="Add a Server"
              disabled={demoBusy}
              onPress={() => setNewServerOpen(true)}
            />
            <NativeForm.Button
              icon="demo"
              title={demoBusy ? "Starting Demo…" : "Try the Demo"}
              disabled={demoBusy}
              onPress={() => void startDemo()}
            />
          </NativeForm.Section>
        )}

        <NativeForm.Section title="Status">
          <NativeForm.Row
            icon={health.icon}
            iconColor={statusColors[health.tone]}
            title={overviewData.healthStatus}
            subtitle={healthDescription}
            onPress={showHealthDetails ? () => router.navigate({ pathname: "/(screens)/health" }) : undefined}
          />
          <NativeForm.Row title="Servers" value={overviewData.servers.length} />
          <NativeForm.Row title="Monitored Resources" value={overviewData.resources.length} />
        </NativeForm.Section>

        <NativeForm.Section title="Infrastructure" footer="What Cooler can currently see.">
          <NativeForm.Row
            icon="server"
            title="Servers"
            subtitle="Coolify connections"
            value={overviewData.servers.length}
            onPress={() => openInfra("servers")}
          />
          <NativeForm.Row
            icon="instance"
            title="Instances"
            subtitle="Deployment targets"
            value={overviewData.instances.length}
            onPress={() => openInfra("instances")}
          />
          <NativeForm.Row
            icon="resource"
            title="Resources"
            subtitle="Apps, databases, and services"
            value={overviewData.resources.length}
            onPress={() => openInfra("resources")}
          />
        </NativeForm.Section>
      </NativeForm>

      <NewServerSheet open={newServerOpen} onOpenChange={setNewServerOpen} />
    </>
  )
}
