import { ProgressBar } from "@/components/custom/progress"
import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { toolbarIcon, type NativeIconName } from "@/components/native/icons"
import {
  canRequestCoolifyResourceAction,
  coolifyResourceActionErrorMessage,
  refreshCoolifyResourceAfterAction,
  requestCoolifyResourceAction,
  supportsCoolifyResourceActions,
  type CoolifyResourceAction,
} from "@/lib/hooks/data/coolify"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import { useServerResources, type ServerHardware } from "@/lib/hooks/servers/resources"
import { useFlipPrivacy } from "@/lib/hooks/security/flip-privacy"
import { HIDDEN_VALUE } from "@/lib/privacy"
import { useDataStore } from "@/lib/stores/data"
import type { Resource } from "@/lib/types/coolify"
import { upperFirstLetter } from "@/lib/utils"
import { router, Stack, useIsFocused, useLocalSearchParams } from "expo-router"
import { useEffect, useRef, useState } from "react"
import { Alert, Platform, Text } from "react-native"

type DetailType = "servers" | "instances" | "resources"
type DetailState = "healthy" | "unhealthy" | "unknown"
type ResourceActionFeedbackPhase = "requesting" | "updating" | "accepted" | "complete" | "error"

type ResourceActionFeedback = {
  phase: ResourceActionFeedbackPhase
  title: string
  message: string
}

type DetailSummary = {
  icon: NativeIconName
  title: string
  subtitle: string
  state: DetailState
  status: string
  rows: [string, string][]
}

const STATE_TONE = {
  healthy: "success",
  unhealthy: "danger",
  unknown: "neutral",
} as const satisfies Record<DetailState, string>

const FEEDBACK_PRESENTATION: Record<
  ResourceActionFeedbackPhase,
  { icon: NativeIconName; tone?: "success" | "danger" }
> = {
  requesting: { icon: "running" },
  updating: { icon: "running" },
  accepted: { icon: "healthy", tone: "success" },
  complete: { icon: "healthy", tone: "success" },
  error: { icon: "failed", tone: "danger" },
}

const ACTION_ICONS: Record<CoolifyResourceAction, NativeIconName> = {
  start: "play",
  restart: "refresh",
  stop: "stop",
}

const ACTION_TITLES: Record<CoolifyResourceAction, string> = {
  start: "Start",
  restart: "Restart",
  stop: "Stop",
}

const ACTION_PROGRESS_TITLES: Record<CoolifyResourceAction, string> = {
  start: "Starting...",
  restart: "Restarting...",
  stop: "Stopping...",
}

const ACTION_PAST_TENSE: Record<CoolifyResourceAction, string> = {
  start: "started",
  restart: "restarted",
  stop: "stopped",
}

// only what the resources section shows is sampled
const RESOURCE_TYPES = ["cpu", "memory"] as const

/**
 * processor as shown beside its usage
 *
 * @param hardware host hardware, null until read
 *
 * @returns label such as `AMD EPYC 7763 4-Core`, null when unknown
 */
const cpuLabel = (hardware: ServerHardware | null): string | null => {
  if (!hardware) return null
  const cores = hardware.cpuCores ? `${hardware.cpuCores}-Core` : null
  return [hardware.cpuModel, cores].filter(Boolean).join(" ") || null
}

/**
 * memory size as shown beside its usage
 *
 * the kernel keeps some memory for itself, so a 16 GB host reports about 15.6
 * and is rounded back up
 *
 * @param bytes memory the kernel manages
 *
 * @returns label such as `16 GB`, null when unknown
 */
const memoryLabel = (bytes: number | null | undefined): string | null => {
  if (!bytes) return null
  const gigabytes = bytes / 1_024 ** 3
  return gigabytes >= 2 ? `${Math.round(gigabytes)} GB` : `${gigabytes.toFixed(1)} GB`
}

/**
 * usage as shown above its bar
 *
 * @param value percent, null when unknown
 */
const percentLabel = (value: number | null) => (value === null ? "--" : `${Math.round(value)}%`)

/**
 * usage as shown above its bar, telling apart a value the server stopped reporting
 *
 * @param value percent, null when unknown
 * @param unavailable whether the latest update lacked this value
 */
const usageLabel = (value: number | null, unavailable: boolean) => {
  if (!unavailable) return percentLabel(value)
  return value === null ? "Unavailable" : `${percentLabel(value)}, last known`
}

/**
 * usage as its bar takes it
 *
 * @param value percent, null when unknown
 */
const progress = (value: number | null) => (value === null ? 0 : Math.min(1, Math.max(0, value / 100)))

/**
 * open the logs screen for a resource
 *
 * @param resource resource to show logs for
 */
const openLogs = (resource: Resource) =>
  router.push({
    pathname: "/logs/[id]",
    params: {
      id: resource.id,
      uuid: resource.uuid,
      name: resource.name,
      type: resource.type,
      connectionId: resource.connectionId,
      instanceId: resource.instanceId,
    },
  })

export default function ResourceScreen() {
  const { options } = useScreenOptions()
  const { isHidden } = useFlipPrivacy()
  const statusColors = useStatusColors()
  const { id, type } = useLocalSearchParams<{ id: string; type: DetailType }>()
  const servers = useDataStore((state) => state.servers)
  const instances = useDataStore((state) => state.instances)
  const resources = useDataStore((state) => state.resources)
  const failedServerIds = useDataStore((state) => state.failedServerIds)
  const [pendingAction, setPendingAction] = useState<CoolifyResourceAction | null>(null)
  const [actionFeedback, setActionFeedback] = useState<ResourceActionFeedback | null>(null)
  const actionInFlight = useRef(false)
  const actionOperationId = useRef(0)
  const refreshController = useRef<AbortController | null>(null)

  const server = type === "servers" ? servers.find((item) => item.id === id) : undefined
  const instance = type === "instances" ? instances.find((item) => item.id === id) : undefined
  const selectedResource = type === "resources" ? resources.find((item) => item.id === id) : undefined

  // ssh targets a machine, a connection is only unambiguous when it manages one
  const serverInstances = server
    ? instances.filter((item) => item.connectionId === server.id)
    : []
  const sshInstanceId =
    instance?.id ?? (serverInstances.length === 1 ? serverInstances[0].id : undefined)

  // live usage of that machine, only while this screen is in front
  const isFocused = useIsFocused()
  const serverResources = useServerResources(sshInstanceId, {
    types: RESOURCE_TYPES,
    enabled: isFocused,
  })

  useEffect(() => {
    actionOperationId.current += 1
    actionInFlight.current = false
    refreshController.current?.abort()
    refreshController.current = null
    setPendingAction(null)
    setActionFeedback(null)

    return () => refreshController.current?.abort()
  }, [id])

  const performResourceAction = async (action: CoolifyResourceAction) => {
    if (
      actionInFlight.current ||
      !selectedResource ||
      !canRequestCoolifyResourceAction(selectedResource, action)
    ) {
      return
    }

    const operationId = ++actionOperationId.current
    const isCurrentOperation = () => actionOperationId.current === operationId
    actionInFlight.current = true
    setPendingAction(action)
    setActionFeedback({
      phase: "requesting",
      title: `${ACTION_PROGRESS_TITLES[action]}`,
      message: "Sending the request to Coolify...",
    })

    try {
      const result = await requestCoolifyResourceAction(selectedResource.id, action)
      if (!isCurrentOperation()) return

      setActionFeedback({
        phase: "updating",
        title: `${ACTION_TITLES[action]} queued`,
        message: `${result.message} Refreshing its status now...`,
      })

      const controller = new AbortController()
      refreshController.current = controller
      const refreshResult = await refreshCoolifyResourceAfterAction(
        selectedResource.id,
        action,
        controller.signal
      )
      if (!isCurrentOperation() || controller.signal.aborted) return

      setActionFeedback(
        refreshResult.settled
          ? {
              phase: "complete",
              title: `Resource ${ACTION_PAST_TENSE[action]}`,
              message: "The status shown here is now up to date with Coolify.",
            }
          : {
              phase: "accepted",
              title: `${ACTION_TITLES[action]} queued`,
              message: refreshResult.refreshed
                ? "The latest status is shown here. Monitoring will continue in the background."
                : "Coolify accepted the request. Monitoring will continue in the background.",
            }
      )
    } catch (error) {
      if (!isCurrentOperation()) return
      setActionFeedback({
        phase: "error",
        title: "Action could not be queued",
        message: coolifyResourceActionErrorMessage(error),
      })
    } finally {
      if (isCurrentOperation()) {
        actionInFlight.current = false
        refreshController.current = null
        setPendingAction(null)
      }
    }
  }

  /**
   * stop takes the resource down, so it asks first like the old destructive menu item did
   *
   * @param action resource action to run
   */
  const confirmResourceAction = (action: CoolifyResourceAction) => {
    if (action !== "stop") {
      void performResourceAction(action)
      return
    }

    const name = isHidden || !selectedResource ? "This resource" : selectedResource.name
    Alert.alert("Stop resource?", `${name} will stop running until it is started again.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: () => void performResourceAction(action) },
    ])
  }

  // summary for whichever kind of item this is
  const summary: DetailSummary | null = server
    ? (() => {
        const refreshFailed = failedServerIds.includes(server.id)
        return {
          icon: "server",
          title: server.nickname,
          subtitle: "Coolify connection",
          state: refreshFailed
            ? "unhealthy"
            : server.health === "ok"
              ? "healthy"
              : server.health === "unknown"
                ? "unknown"
                : "unhealthy",
          status: refreshFailed
            ? "Refresh Failed"
            : server.health === "ok"
              ? "Healthy"
              : upperFirstLetter(server.health.replaceAll("_", " ")),
          rows: [
            ["Endpoint", server.endpoint],
            ["Version", server.version || "Unknown"],
            ["Connection ID", server.id],
          ],
        }
      })()
    : instance
      ? {
          icon: "instance",
          title: instance.name,
          subtitle: instance.description || "Deployment target",
          state: instance.isReachable ? "healthy" : "unhealthy",
          status: instance.isReachable ? "Reachable" : "Unreachable",
          rows: [
            ["UUID", instance.uuid],
            ["Connection ID", instance.connectionId],
            ["Instance ID", instance.id],
          ],
        }
      : selectedResource
        ? {
            icon: "resource",
            title: selectedResource.name,
            subtitle: upperFirstLetter(selectedResource.type),
            state: !selectedResource.isReachable
              ? "unhealthy"
              : selectedResource.status === "running"
                ? "healthy"
                : selectedResource.status === "unknown"
                  ? "unknown"
                  : "unhealthy",
            status: selectedResource.isReachable ? upperFirstLetter(selectedResource.status) : "Unreachable",
            rows: [
              ["Reported Status", selectedResource.rawStatus],
              ["Reachability", selectedResource.isReachable ? "Reachable" : "Unreachable"],
              ["UUID", selectedResource.uuid],
              ["Instance ID", selectedResource.instanceId],
              ["Connection ID", selectedResource.connectionId],
            ],
          }
        : null

  const mask = (value: string) => (isHidden ? HIDDEN_VALUE : value)

  const screen = (
    <>
      <Stack.Screen
        options={options({
          title: isHidden || !summary ? "Details" : summary.title,
          headerBackButtonDisplayMode: "minimal",
          headerTransparent: Platform.OS === "ios",
        })}
      />

      {/* ssh access - for a coolify server, or a connection that manages exactly one */}
      {sshInstanceId ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button
            icon={toolbarIcon("terminal")}
            accessibilityLabel="SSH Access"
            disabled={isHidden}
            onPress={() =>
              router.navigate({ pathname: "/infra/ssh", params: { instanceId: sshInstanceId } })
            }
          />
        </Stack.Toolbar>
      ) : null}
    </>
  )

  if (!summary) {
    return (
      <>
        {screen}
        <NativeForm>
          <NativeForm.Empty
            icon={type === "servers" ? "server" : type === "instances" ? "instance" : "resource"}
            title="Item Not Found"
            description="This item may have been removed during the latest refresh."
          />
        </NativeForm>
      </>
    )
  }

  const tone = STATE_TONE[summary.state]
  const feedback = actionFeedback ? FEEDBACK_PRESENTATION[actionFeedback.phase] : null
  const canShowLogs = selectedResource
    ? selectedResource.status === "running" || selectedResource.status === "unknown"
    : false
  const supportsActions = selectedResource ? supportsCoolifyResourceActions(selectedResource) : false

  // resource colors
  const resourceColor = {
    cpu: "green",
    ram: "orange",
  }

  // where the usage comes from, or why there is none
  const { usage, hardware, unavailableTypes } = serverResources
  const resourcesFooter = (() => {
    const { status, source, error, refreshIntervalMs } = serverResources
    if (status === "idle" || status === "loading") return "Loading usage..."
    if (status === "error" || status === "unsupported" || status === "disabled")
      return error ?? "Usage is unavailable for this server."

    const cadence = refreshIntervalMs ? ` every ${Math.round(refreshIntervalMs / 1_000)} seconds` : ""
    const origin =
      status === "stale"
        ? `Showing the last known usage. ${error ?? ""}`.trim()
        : source === "ssh"
          ? `Live over SSH, updated${cadence}.`
          : `From Coolify, updated${cadence}.`
    return source === "api" && !hardware ? `${origin} Set up SSH Access to see hardware details.` : origin
  })()
  const cpuHardware = cpuLabel(hardware)
  const memoryHardware = memoryLabel(hardware?.memoryBytes)

  // screen
  return (
    <>
      {screen}
      <NativeForm>
        {/* action progress */}
        {actionFeedback && feedback ? (
          <NativeForm.Section>
            <NativeForm.Row
              icon={feedback.icon}
              iconColor={feedback.tone ? statusColors[feedback.tone] : undefined}
              title={actionFeedback.title}
              subtitle={actionFeedback.message}
            />
          </NativeForm.Section>
        ) : null}

        {/* summary */}
        <NativeForm.Section>
          <NativeForm.Row
            icon={summary.icon}
            iconColor={statusColors[tone]}
            title={mask(summary.title)}
            subtitle={mask(summary.subtitle)}
            value={mask(summary.status)}
            valueColor={isHidden ? undefined : statusColors[tone]}
          />
        </NativeForm.Section>

        {/* details */}
        <NativeForm.Section
          title="Details"
          footer={isHidden ? "Values are hidden. Flip or shake your phone to show them." : undefined}>
          {summary.rows.map(([label, value]) => (
            <NativeForm.Row key={label} title={label} subtitle={mask(value)} copyable={!isHidden} />
          ))}
        </NativeForm.Section>

        {/* server resources - for the machine behind this item, a connection only shows it when it manages one */}
        {sshInstanceId ? (
          <NativeForm.Section title="Resources" footer={resourcesFooter}>
            <NativeForm.Row
              icon="resources.cpu"
              iconColor={resourceColor.cpu}
              title="CPU Usage"
              subtitle={
                <NativeForm.View className="flex flex-row items-center justify-between">
                  <Text className="text-muted-foreground">{usageLabel(usage.cpu, unavailableTypes.includes("cpu"))}</Text>
                  {cpuHardware ? <Text className="text-muted-foreground">{mask(cpuHardware)}</Text> : null}
                </NativeForm.View>
              }>
              <ProgressBar color={resourceColor.cpu} current={progress(usage.cpu)} />
            </NativeForm.Row>
            <NativeForm.Row
              icon="resources.ram"
              iconColor={resourceColor.ram}
              title="RAM Usage"
              subtitle={
                <NativeForm.View className="flex flex-row items-center justify-between">
                  <Text className="text-muted-foreground">{usageLabel(usage.memory, unavailableTypes.includes("memory"))}</Text>
                  {memoryHardware ? <Text className="text-muted-foreground">{mask(memoryHardware)}</Text> : null}
                </NativeForm.View>
              }>
              <ProgressBar color={resourceColor.ram} current={progress(usage.memory)} />
            </NativeForm.Row>
          </NativeForm.Section>
        ) : null}

        {/* actions */}
        {selectedResource ? (
          <NativeForm.Section
            title="Actions"
            footer={canShowLogs ? undefined : "Logs are available while the resource is running."}>
            <NativeForm.Button
              icon="logs"
              title="View Logs"
              disabled={!canShowLogs}
              onPress={() => openLogs(selectedResource)}
            />
            {supportsActions
              ? (["start", "restart", "stop"] as const).map((action) => (
                  <NativeForm.Button
                    key={action}
                    icon={ACTION_ICONS[action]}
                    title={pendingAction === action ? ACTION_PROGRESS_TITLES[action] : ACTION_TITLES[action]}
                    role={action === "stop" ? "destructive" : "default"}
                    disabled={
                      pendingAction !== null || !canRequestCoolifyResourceAction(selectedResource, action)
                    }
                    onPress={() => confirmResourceAction(action)}
                  />
                ))
              : null}
          </NativeForm.Section>
        ) : null}
      </NativeForm>
    </>
  )
}
