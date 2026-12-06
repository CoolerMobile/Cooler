import { STATUS_LABELS } from "@/components/custom/deployments/status"
import { NativeForm, type FormPickerOption } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { NativeIcons, type NativeIconName } from "@/components/native/icons"
import { Button } from "@/components/ui/button"
import { Icon } from "@/components/ui/icon"
import { MenuView, type MenuAction } from "@/components/ui/menu"
import { deploymentDuration, deploymentStages, shortCommit } from "@/lib/deployments/presentation"
import { cancelDeployment, deploymentErrorMessage, refreshDeployments } from "@/lib/hooks/data/deployments"
import { useNotifications } from "@/lib/hooks/notifications"
import { useDataStore } from "@/lib/stores/data"
import { useDeploymentStore } from "@/lib/stores/deployments"
import { registerDeploymentBackgroundTask } from "@/lib/tasks/deployment-monitor"
import type {
  Deployment,
  DeploymentFilters,
  DeploymentStatus,
  DeploymentStatusFilter,
} from "@/lib/types/deployment"
import dayjs from "dayjs"
import relativeTime from "dayjs/plugin/relativeTime"
import { router, Stack } from "expo-router"
import { SlidersHorizontal } from "lucide-react-native"
import { useMemo, useState } from "react"
import { Alert } from "react-native"

dayjs.extend(relativeTime)

const STATUS_FILTERS: FormPickerOption<DeploymentStatusFilter>[] = [
  { value: "all", label: "All" },
  { value: "running", label: "Running" },
  { value: "failed", label: "Failed" },
  { value: "success", label: "Success" },
]

const STATUS_ICON: Record<
  DeploymentStatus,
  { icon: NativeIconName; tone?: "success" | "warning" | "danger" | "neutral" }
> = {
  queued: { icon: "queued", tone: "warning" },
  running: { icon: "running" },
  success: { icon: "healthy", tone: "success" },
  failed: { icon: "failed", tone: "danger" },
  cancelled: { icon: "failed", tone: "neutral" },
}

type FilterKey = "server" | "project" | "resource"

const isActive = (deployment: Deployment) => ["queued", "running"].includes(deployment.status)

const openDeployment = (deployment: Deployment) => {
  router.push({ pathname: "/(screens)/deployments/[id]", params: { id: deployment.id } })
}

const deploymentLocation = (deployment: Deployment) =>
  [deployment.environmentName, deployment.serverName].filter(Boolean).join(" · ")

export default function DeploymentsScreen() {
  const deployments = useDeploymentStore((state) => state.deployments)
  const filters = useDeploymentStore((state) => state.filters)
  const setFilters = useDeploymentStore((state) => state.setFilters)
  const watchedDeploymentIds = useDeploymentStore((state) => state.watchedDeploymentIds)
  const watchDeployment = useDeploymentStore((state) => state.watchDeployment)
  const unwatchDeployment = useDeploymentStore((state) => state.unwatchDeployment)
  const isLoading = useDeploymentStore((state) => state.isLoading)
  const error = useDeploymentStore((state) => state.error)
  const servers = useDataStore((state) => state.servers)
  const { enableLocalNotifications } = useNotifications()
  const statusColors = useStatusColors()
  const [notificationBusyId, setNotificationBusyId] = useState<string | null>(null)

  const activeDeployments = useMemo(() => deployments.filter(isActive), [deployments])
  const history = useMemo(
    () =>
      deployments.filter((deployment) => {
        if (isActive(deployment)) return false
        if (filters.status !== "all" && deployment.status !== filters.status) return false
        if (filters.server && deployment.serverName !== filters.server) return false
        if (filters.project && deployment.projectName !== filters.project) return false
        if (filters.resource && deployment.resourceName !== filters.resource) return false
        const query = filters.query.trim().toLowerCase()
        if (!query) return true
        return [
          deployment.resourceName,
          deployment.projectName,
          deployment.environmentName,
          deployment.serverName,
          deployment.commit,
          deployment.commitMessage,
        ].some((value) => value?.toLowerCase().includes(query))
      }),
    [deployments, filters]
  )
  const groupedHistory = useMemo(() => groupDeployments(history), [history])

  const toggleNotification = async (deployment: Deployment) => {
    if (watchedDeploymentIds.includes(deployment.id)) {
      unwatchDeployment(deployment.id)
      return
    }
    setNotificationBusyId(deployment.id)
    try {
      const notificationsEnabled = await enableLocalNotifications()
      if (!notificationsEnabled) {
        Alert.alert(
          "Notifications are off",
          "Allow notifications in system settings to be notified when this deployment finishes."
        )
        return
      }
      watchDeployment(deployment.id)
      try {
        await registerDeploymentBackgroundTask()
      } catch (backgroundError) {
        unwatchDeployment(deployment.id)
        throw backgroundError
      }
    } catch (notificationError) {
      Alert.alert(
        "Notifications unavailable",
        notificationError instanceof Error
          ? notificationError.message
          : "Please try again on a physical device."
      )
    } finally {
      setNotificationBusyId(null)
    }
  }

  const confirmCancel = (deployment: Deployment) => {
    Alert.alert(
      "Cancel deployment?",
      `${deployment.resourceName} may be left on its currently deployed version.`,
      [
        { text: "Keep running", style: "cancel" },
        {
          text: "Cancel deployment",
          style: "destructive",
          onPress: () =>
            void cancelDeployment(deployment).catch((actionError) =>
              Alert.alert("Could not cancel deployment", deploymentErrorMessage(actionError))
            ),
        },
      ]
    )
  }

  return (
    <>
      <Stack.Screen
        options={{
          headerSearchBarOptions: {
            placeholder: "Search deployments",
            autoCapitalize: "none",
            hideWhenScrolling: false,
            onChangeText: ({ nativeEvent }) => setFilters({ query: nativeEvent.text }),
            onCancelButtonPress: () => setFilters({ query: "" }),
          },
          headerRight: () => <DeploymentFiltersMenu />,
        }}
      />

      <NativeForm onRefresh={() => refreshDeployments()}>
        <NativeForm.Segmented
          value={filters.status}
          options={STATUS_FILTERS}
          onValueChange={(status) => setFilters({ status })}
        />

        {activeDeployments.map((deployment) => {
          const stages = deploymentStages(deployment)
          const stageIndex = Math.max(
            0,
            stages.findIndex((stage) => stage.status === "current")
          )
          const progress = deployment.status === "queued" ? 0.08 : (stageIndex + 0.5) / stages.length
          const busy = notificationBusyId === deployment.id

          return (
            <NativeForm.Section key={deployment.id} title="Active Deployment">
              <NativeForm.Row
                icon={STATUS_ICON[deployment.status].icon}
                title={deployment.resourceName}
                subtitle={deploymentLocation(deployment)}
                value={STATUS_LABELS[deployment.status]}
                onPress={() => openDeployment(deployment)}
              />
              <NativeForm.Progress
                title={stages[stageIndex]?.name ?? "Starting"}
                subtitle={`Running for ${deploymentDuration(deployment)}`}
                value={progress}
                label={`${Math.round(progress * 100)}%`}
              />
              <NativeForm.Toggle
                icon="notify"
                title="Notify When Finished"
                value={watchedDeploymentIds.includes(deployment.id)}
                disabled={busy}
                onValueChange={() => void toggleNotification(deployment)}
              />
              <NativeForm.Button
                icon="logs"
                title="View Live Logs"
                onPress={() => openDeployment(deployment)}
              />
              <NativeForm.Button
                icon="cancel"
                title="Cancel Deployment"
                role="destructive"
                onPress={() => confirmCancel(deployment)}
              />
            </NativeForm.Section>
          )
        })}

        {error ? (
          <NativeForm.Section>
            <NativeForm.Row
              icon="degraded"
              iconColor={statusColors.warning}
              title="Some deployments could not be loaded"
              subtitle={error}
            />
          </NativeForm.Section>
        ) : null}

        {isLoading && deployments.length === 0 ? (
          <NativeForm.Loading title="Loading deployments…" />
        ) : groupedHistory.length > 0 ? (
          groupedHistory.map((group) => (
            <NativeForm.Section key={group.label} title={group.label}>
              {group.deployments.map((deployment) => {
                const status = STATUS_ICON[deployment.status]
                return (
                  <NativeForm.Row
                    key={deployment.id}
                    icon={status.icon}
                    iconColor={status.tone ? statusColors[status.tone] : undefined}
                    title={deployment.resourceName}
                    subtitle={[
                      deploymentLocation(deployment),
                      [shortCommit(deployment.commit), deployment.commitMessage].filter(Boolean).join("  "),
                      `${deploymentDuration(deployment)} · ${dayjs(deployment.createdAt).fromNow()}`,
                    ]
                      .filter(Boolean)
                      .join("\n")}
                    subtitleLines={4}
                    value={STATUS_LABELS[deployment.status]}
                    valueColor={deployment.status === "failed" ? statusColors.danger : undefined}
                    onPress={() => openDeployment(deployment)}
                  />
                )
              })}
            </NativeForm.Section>
          ))
        ) : (
          <EmptyDeployments hasServers={servers.length > 0} hasFilters={hasAnyFilter(filters)} />
        )}
      </NativeForm>
    </>
  )
}

function EmptyDeployments({ hasServers, hasFilters }: { hasServers: boolean; hasFilters: boolean }) {
  return (
    <NativeForm.Empty
      icon={hasFilters ? "filter" : hasServers ? "deployments" : "server"}
      title={
        hasFilters
          ? "No Matching Deployments"
          : hasServers
            ? "No Deployments Yet"
            : "Connect a Coolify Server"
      }
      description={
        hasFilters
          ? "Try changing your search or filters."
          : hasServers
            ? "Deployment history will appear here after an application has been deployed."
            : "Add a server from the Overview tab to see active deployments and history."
      }
    />
  )
}

/**
 * native filter menu for the header, one submenu per filter
 */
function DeploymentFiltersMenu() {
  const deployments = useDeploymentStore((state) => state.deployments)
  const filters = useDeploymentStore((state) => state.filters)
  const setFilters = useDeploymentStore((state) => state.setFilters)
  const activeFilterCount = [filters.server, filters.project, filters.resource].filter(Boolean).length

  const options: Record<FilterKey, string[]> = {
    server: unique(deployments.map((deployment) => deployment.serverName)),
    project: unique(deployments.map((deployment) => deployment.projectName)),
    resource: unique(deployments.map((deployment) => deployment.resourceName)),
  }

  const submenu = (key: FilterKey, title: string, image: MenuAction["image"]): MenuAction => ({
    id: key,
    title: filters[key] ? `${title}: ${filters[key]}` : title,
    image,
    subactions: [
      { id: `${key}:`, title: "Any", state: filters[key] === null ? "on" : "off" },
      ...options[key].map<MenuAction>((option) => ({
        id: `${key}:${option}`,
        title: option,
        state: filters[key] === option ? "on" : "off",
      })),
    ],
  })

  return (
    <MenuView
      title={activeFilterCount ? `${activeFilterCount} active` : undefined}
      onPressAction={({ nativeEvent }) => {
        const action = nativeEvent.event
        if (action === "reset") {
          setFilters({ server: null, project: null, resource: null })
          return
        }
        const separator = action.indexOf(":")
        if (separator === -1) return
        const key = action.slice(0, separator) as FilterKey
        const value = action.slice(separator + 1)
        setFilters({ [key]: value || null })
      }}
      actions={[
        submenu("server", "Server", NativeIcons.server),
        submenu("project", "Project", NativeIcons.project),
        submenu("resource", "Resource", NativeIcons.resource),
        {
          id: "reset",
          title: "Reset Filters",
          image: NativeIcons.reset,
          attributes: { destructive: true, disabled: activeFilterCount === 0 },
        },
      ]}>
      <Button
        variant="ghost"
        accessibilityLabel={`Filters${activeFilterCount ? `, ${activeFilterCount} active` : ""}`}>
        <Icon
          as={SlidersHorizontal}
          className={activeFilterCount ? "text-teal-600 dark:text-pink-500" : undefined}
        />
      </Button>
    </MenuView>
  )
}

function unique(values: (string | null)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort()
}

function hasAnyFilter(filters: DeploymentFilters): boolean {
  return Boolean(
    filters.query || filters.status !== "all" || filters.server || filters.project || filters.resource
  )
}

function groupDeployments(deployments: Deployment[]): { label: string; deployments: Deployment[] }[] {
  const groups = new Map<string, Deployment[]>()
  const now = dayjs()
  for (const deployment of deployments) {
    const date = dayjs(deployment.createdAt)
    const label = date.isSame(now, "day")
      ? "Today"
      : date.isSame(now.subtract(1, "day"), "day")
        ? "Yesterday"
        : date.format("MMMM D, YYYY")
    groups.set(label, [...(groups.get(label) ?? []), deployment])
  }
  return [...groups.entries()].map(([label, groupedDeployments]) => ({
    label,
    deployments: groupedDeployments,
  }))
}
