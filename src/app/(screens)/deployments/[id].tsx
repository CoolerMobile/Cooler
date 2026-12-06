import { STATUS_LABELS } from "@/components/custom/deployments/status"
import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { DEPLOYMENT_STATUS_PRESENTATION } from "@/components/native/status"
import { NativeMessage } from "@/components/native/message"
import { NativeSheetHeader } from "@/components/native/sheet-header"
import { useNativeSurfaces } from "@/components/native/surfaces"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { deploymentDuration, deploymentProgress, shortCommit } from "@/lib/deployments/presentation"
import {
  cancelDeployment,
  deploymentErrorMessage,
  redeployDeployment,
  rollbackDeployment,
} from "@/lib/hooks/data/deployments"
import { useNotifications } from "@/lib/hooks/notifications"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import { useDeploymentStore } from "@/lib/stores/deployments"
import { registerDeploymentBackgroundTask } from "@/lib/tasks/deployment-monitor"
import type { Deployment } from "@/lib/types/deployment"
import { upperFirstLetter } from "@/lib/utils"
import dayjs from "dayjs"
import { Stack, useLocalSearchParams } from "expo-router"
import { useEffect, useRef, useState } from "react"
import { Alert, Platform, ScrollView, StyleSheet, Text, View } from "react-native"

type DeploymentAction = "cancel" | "redeploy" | "rollback"

const PENDING_TITLES: Record<DeploymentAction, string> = {
  cancel: "Cancelling…",
  redeploy: "Redeploying…",
  rollback: "Rolling Back…",
}

export default function DeploymentDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const deployment = useDeploymentStore((state) => state.deployments.find((item) => item.id === id))
  const watchedDeploymentIds = useDeploymentStore((state) => state.watchedDeploymentIds)
  const watchDeployment = useDeploymentStore((state) => state.watchDeployment)
  const unwatchDeployment = useDeploymentStore((state) => state.unwatchDeployment)
  const { enableLocalNotifications } = useNotifications()
  const { options } = useScreenOptions()
  const statusColors = useStatusColors()
  const [pendingAction, setPendingAction] = useState<DeploymentAction | null>(null)
  const [notificationBusy, setNotificationBusy] = useState(false)
  const [logsOpen, setLogsOpen] = useState(false)

  const watched = deployment ? watchedDeploymentIds.includes(deployment.id) : false
  const active = deployment ? ["queued", "running"].includes(deployment.status) : false

  const toggleNotification = async () => {
    if (!deployment || notificationBusy) return
    if (watched) {
      unwatchDeployment(deployment.id)
      return
    }

    setNotificationBusy(true)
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
    } catch (error) {
      Alert.alert(
        "Notifications unavailable",
        error instanceof Error ? error.message : "Please try again on a physical device."
      )
    } finally {
      setNotificationBusy(false)
    }
  }

  const runAction = async (action: DeploymentAction) => {
    if (!deployment || pendingAction) return
    setPendingAction(action)
    try {
      if (action === "cancel") await cancelDeployment(deployment)
      else if (action === "redeploy") await redeployDeployment(deployment)
      else await rollbackDeployment(deployment)

      Alert.alert(
        action === "cancel"
          ? "Deployment cancelled"
          : action === "redeploy"
            ? "Redeploy queued"
            : "Rollback queued",
        action === "cancel"
          ? "Coolify accepted the cancellation request."
          : "Coolify accepted the deployment request. It will appear at the top of Deployments shortly."
      )
    } catch (error) {
      Alert.alert(`${action[0].toUpperCase()}${action.slice(1)} failed`, deploymentErrorMessage(error))
    } finally {
      setPendingAction(null)
    }
  }

  const confirmAction = (action: DeploymentAction) => {
    if (!deployment) return
    if (action === "cancel") {
      Alert.alert(
        "Cancel deployment?",
        `${deployment.resourceName} will remain on its currently deployed version.`,
        [
          { text: "Keep running", style: "cancel" },
          { text: "Cancel deployment", style: "destructive", onPress: () => void runAction("cancel") },
        ]
      )
      return
    }
    if (action === "redeploy") {
      Alert.alert(
        "Redeploy application?",
        `This will queue a new deployment for ${deployment.resourceName}.`,
        [
          { text: "Not now", style: "cancel" },
          { text: "Redeploy", onPress: () => void runAction("redeploy") },
        ]
      )
      return
    }
    Alert.alert(
      "Rollback application?",
      `This changes ${deployment.resourceName} to commit ${shortCommit(deployment.commit)} and immediately starts a forced deployment. This can affect production traffic.`,
      [
        { text: "Not now", style: "cancel" },
        { text: "Rollback and deploy", style: "destructive", onPress: () => void runAction("rollback") },
      ]
    )
  }

  const screen = (
    <Stack.Screen
      options={options({
        title: deployment?.resourceName ?? "Deployment",
        headerBackButtonDisplayMode: "minimal",
        headerTransparent: Platform.OS === "ios",
      })}
    />
  )

  if (!deployment) {
    return (
      <>
        {screen}
        <NativeForm>
          <NativeForm.Empty
            icon="deployments"
            title="Deployment Not Found"
            description="Refresh the Deployments screen and try again."
          />
        </NativeForm>
      </>
    )
  }

  const status = DEPLOYMENT_STATUS_PRESENTATION[deployment.status]
  const statusColor = status.tone ? statusColors[status.tone] : undefined
  const progress = active ? deploymentProgress(deployment) : null
  const started = dayjs(deployment.createdAt)
  const canRedeploy = Boolean(deployment.resourceUuid)
  const canRollback = Boolean(deployment.resourceUuid && deployment.commit)

  return (
    <>
      {screen}

      <NativeForm>
        {/* summary */}
        <NativeForm.Section>
          <NativeForm.Row
            icon={status.icon}
            iconColor={statusColor}
            title={deployment.resourceName}
            subtitle={
              [deployment.projectName, deployment.environmentName].filter(Boolean).join(" · ") ||
              "Application deployment"
            }
            value={STATUS_LABELS[deployment.status]}
            valueColor={statusColor}
          />
        </NativeForm.Section>

        {/* progress */}
        {progress ? (
          <NativeForm.Section title="Progress">
            <NativeForm.Progress
              title={progress.stage}
              subtitle={`Running for ${deploymentDuration(deployment)}`}
              value={progress.value}
              label={`${Math.round(progress.value * 100)}%`}
            />
            <NativeForm.Toggle
              icon="notify"
              title="Notify When Finished"
              value={watched}
              disabled={notificationBusy}
              onValueChange={() => void toggleNotification()}
            />
          </NativeForm.Section>
        ) : null}

        {/* details */}
        <NativeForm.Section title="Details">
          <NativeForm.Row icon="server" title="Server" value={deployment.serverName} />
          <NativeForm.Row
            icon="commit"
            title="Commit"
            subtitle={deployment.commitMessage ?? undefined}
            subtitleLines={3}
            value={shortCommit(deployment.commit)}
          />
          <NativeForm.Row
            icon="trigger"
            title="Trigger"
            value={`${upperFirstLetter(deployment.trigger)}${deployment.isRollback ? " · Rollback" : ""}`}
          />
          <NativeForm.Row
            icon="started"
            title="Started"
            subtitle={started.format("dddd, MMMM D, YYYY")}
            value={started.format("HH:mm:ss")}
          />
          <NativeForm.Row icon="duration" title="Duration" value={deploymentDuration(deployment)} />
          <NativeForm.Row icon="identifier" title="Deployment ID" subtitle={deployment.uuid} copyable />
        </NativeForm.Section>

        {/* actions */}
        <NativeForm.Section
          title="Actions"
          footer={
            !active && !canRollback
              ? "Rolling back needs the resource and commit to be reported by Coolify."
              : undefined
          }>
          <NativeForm.Button
            icon="terminal"
            title={active ? "View Live Logs" : "View Build Logs"}
            onPress={() => setLogsOpen(true)}
          />
          {active ? (
            <NativeForm.Button
              icon="cancel"
              title={pendingAction === "cancel" ? PENDING_TITLES.cancel : "Cancel Deployment"}
              role="destructive"
              disabled={pendingAction !== null}
              onPress={() => confirmAction("cancel")}
            />
          ) : (
            <>
              <NativeForm.Button
                icon="redeploy"
                title={pendingAction === "redeploy" ? PENDING_TITLES.redeploy : "Redeploy"}
                disabled={pendingAction !== null || !canRedeploy}
                onPress={() => confirmAction("redeploy")}
              />
              <NativeForm.Button
                icon="rollback"
                title={pendingAction === "rollback" ? PENDING_TITLES.rollback : "Rollback to This Commit"}
                role="destructive"
                disabled={pendingAction !== null || !canRollback}
                onPress={() => confirmAction("rollback")}
              />
            </>
          )}
        </NativeForm.Section>
      </NativeForm>

      <DeploymentLogsSheet deployment={deployment} open={logsOpen} onClose={() => setLogsOpen(false)} />
    </>
  )
}

function DeploymentLogsSheet({
  deployment,
  open,
  onClose,
}: {
  deployment: Deployment
  open: boolean
  onClose: () => void
}) {
  const logScrollRef = useRef<ScrollView>(null)
  const surfaces = useNativeSurfaces()
  const active = ["queued", "running"].includes(deployment.status)
  const logLines = deployment.logs ? deployment.logs.split(/\r\n|\r|\n/) : []
  const lineCount = logLines.length

  useEffect(() => {
    if (open && active) {
      const frame = requestAnimationFrame(() => logScrollRef.current?.scrollToEnd({ animated: false }))
      return () => cancelAnimationFrame(frame)
    }
  }, [active, deployment.logs, open])

  return (
    <BottomSheet
      key={`deployment-logs-${deployment.id}`}
      index={open ? 0 : -1}
      onDismiss={onClose}
      enablePanDownToClose
      snapPoints={["85%"]}>
      <View style={{ flex: 1, gap: 12, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 20 }}>
        <NativeSheetHeader
          title={active ? "Live Logs" : "Build Logs"}
          subtitle={[
            active ? "Streaming from Coolify" : `Saved ${dayjs(deployment.updatedAt).format("MMM D, HH:mm")}`,
            deployment.resourceName,
            `${lineCount} ${lineCount === 1 ? "line" : "lines"}`,
          ].join(" · ")}
          onDone={onClose}
        />

        {/* log output stays react native, so it can follow the latest line and be selected */}
        {deployment.logs ? (
          <ScrollView
            ref={logScrollRef}
            style={{ flex: 1, borderRadius: 26, backgroundColor: surfaces.card }}
            contentContainerStyle={{ paddingVertical: 12 }}
            showsVerticalScrollIndicator>
            {logLines.map((line, index) => (
              <View
                key={`${index}-${line.slice(0, 16)}`}
                style={{ flexDirection: "row", paddingHorizontal: 12, paddingVertical: 2 }}>
                <Text style={[styles.logLine, styles.lineNumber, { color: surfaces.secondaryText }]}>
                  {index + 1}
                </Text>
                <Text selectable style={[styles.logLine, { flex: 1, minWidth: 0, color: surfaces.text }]}>
                  {line || " "}
                </Text>
              </View>
            ))}
          </ScrollView>
        ) : (
          <View
            style={{
              flex: 1,
              justifyContent: "center",
              padding: 24,
              borderRadius: 26,
              backgroundColor: surfaces.card,
            }}>
            <NativeMessage
              icon="terminal"
              title={
                !deployment.logsAvailable
                  ? "Logs Unavailable"
                  : active
                    ? "Waiting for Logs"
                    : "No Logs Retained"
              }
              description={
                !deployment.logsAvailable
                  ? `${active ? "Live deployment logs" : "Build logs"} require a Coolify API token with Read Sensitive or Root permission.`
                  : active
                    ? "Waiting for Coolify to publish logs…"
                    : "No deployment logs were retained."
              }
            />
          </View>
        )}
      </View>
    </BottomSheet>
  )
}

const styles = StyleSheet.create({
  logLine: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: 12,
    lineHeight: 20,
  },
  lineNumber: {
    width: 40,
    flexShrink: 0,
    paddingRight: 12,
    textAlign: "right",
  },
})
