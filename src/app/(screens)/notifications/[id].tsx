import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { SEVERITY_PRESENTATION } from "@/components/native/status"
import { useFlipPrivacy } from "@/lib/hooks/security/flip-privacy"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import {
  DELIVERY_LABELS,
  eventTypeLabel,
  notificationDate,
  notificationPayload,
  notificationSeverity,
  SEVERITY_LABELS,
  SOURCE_LABELS,
} from "@/lib/notifications/presentation"
import { getNotification, type StoredNotification } from "@/lib/storage/notifications"
import { useDataStore } from "@/lib/stores/data"
import { useDeploymentStore } from "@/lib/stores/deployments"
import dayjs from "dayjs"
import { router, Stack, useLocalSearchParams } from "expo-router"
import { useEffect, useState } from "react"
import { Platform } from "react-native"

const HIDDEN_VALUE = "••••••••"

const SOURCE_DESCRIPTIONS: Record<StoredNotification["source"], string> = {
  local: "Created by Cooler on this device",
  webhook: "Sent by CoolerBridge from your Coolify server",
}

const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined)

export default function NotificationScreen() {
  const { options } = useScreenOptions()
  const { isHidden } = useFlipPrivacy()
  const statusColors = useStatusColors()
  const { id } = useLocalSearchParams<{ id: string }>()

  // undefined while loading, null once it is known to be gone
  const [notification, setNotification] = useState<StoredNotification | null | undefined>(undefined)

  useEffect(() => {
    let isMounted = true
    const notificationId = Number.parseInt(id ?? "", 10)

    if (!Number.isSafeInteger(notificationId)) {
      setNotification(null)
      return
    }

    getNotification(notificationId)
      .then((stored) => {
        if (isMounted) setNotification(stored)
      })
      .catch(() => {
        if (isMounted) setNotification(null)
      })

    return () => {
      isMounted = false
    }
  }, [id])

  // related deployment and resource, when they are still known locally
  const data = notification?.data ?? {}
  const deployment = useDeploymentStore((state) =>
    state.deployments.find(
      (item) =>
        (text(data.deploymentId) && item.id === data.deploymentId) ||
        (text(data.deploymentUuid) && item.uuid === data.deploymentUuid)
    )
  )
  const resource = useDataStore((state) =>
    state.resources.find(
      (item) =>
        text(data.resourceUuid) &&
        item.uuid === data.resourceUuid &&
        (!text(data.connectionId) || item.connectionId === data.connectionId)
    )
  )

  const screen = (
    <Stack.Screen
      options={options({
        title: "Notification",
        headerBackButtonDisplayMode: "minimal",
        headerTransparent: Platform.OS === "ios",
      })}
    />
  )

  if (notification === undefined) {
    return (
      <>
        {screen}
        <NativeForm>
          <NativeForm.Loading title="Decrypting notification…" />
        </NativeForm>
      </>
    )
  }

  if (notification === null) {
    return (
      <>
        {screen}
        <NativeForm>
          <NativeForm.Empty
            icon="alerts"
            title="Notification Unavailable"
            description="This notification is no longer stored on this device."
          />
        </NativeForm>
      </>
    )
  }

  const severity = notificationSeverity(notification)
  const presentation = SEVERITY_PRESENTATION[severity]
  const severityColor = presentation.tone ? statusColors[presentation.tone] : undefined
  const date = notificationDate(notification)
  const eventType = text(data.eventType)
  const resourceName = text(data.resourceName) ?? resource?.name
  const payload = notificationPayload(notification)

  return (
    <>
      {screen}
      <NativeForm>
        {/* summary */}
        <NativeForm.Section>
          <NativeForm.Row
            icon={presentation.icon}
            iconColor={severityColor}
            title={notification.title ?? "Untitled Notification"}
            subtitle={notification.body}
          />
        </NativeForm.Section>

        {/* details */}
        <NativeForm.Section title="Details">
          <NativeForm.Row
            icon={presentation.icon}
            iconColor={severityColor}
            title="Status"
            value={SEVERITY_LABELS[severity]}
            valueColor={severityColor}
          />
          <NativeForm.Row
            icon={notification.source === "local" ? "sourceLocal" : "sourceRemote"}
            title="Source"
            subtitle={SOURCE_DESCRIPTIONS[notification.source]}
            value={SOURCE_LABELS[notification.source]}
          />
          <NativeForm.Row icon="delivery" title="Delivery" value={DELIVERY_LABELS[notification.delivery]} />
          {date ? (
            <NativeForm.Row
              icon="queued"
              title="Time"
              subtitle={dayjs(date).format("dddd, MMMM D, YYYY")}
              value={dayjs(date).format("HH:mm:ss")}
            />
          ) : null}
          {eventType ? <NativeForm.Row icon="event" title="Event" value={eventTypeLabel(eventType)} /> : null}
          {resourceName ? (
            <NativeForm.Row icon="resource" title="Resource" value={isHidden ? HIDDEN_VALUE : resourceName} />
          ) : null}
        </NativeForm.Section>

        {/* related */}
        {deployment || resource ? (
          <NativeForm.Section title="Related">
            {deployment ? (
              <NativeForm.Button
                icon="deployments"
                title="View Deployment"
                onPress={() =>
                  router.push({ pathname: "/(screens)/deployments/[id]", params: { id: deployment.id } })
                }
              />
            ) : null}
            {resource ? (
              <NativeForm.Button
                icon="resource"
                title="View Resource"
                onPress={() =>
                  router.push({
                    pathname: "/(screens)/(resources)/[id]",
                    params: { id: resource.id, type: "resources" },
                  })
                }
              />
            ) : null}
          </NativeForm.Section>
        ) : null}

        {/* payload */}
        {payload.length > 0 ? (
          <NativeForm.Section
            title="Payload"
            footer={
              isHidden
                ? "Values are hidden. Flip or shake your phone to show them."
                : "Raw data included with this notification."
            }>
            {payload.map((entry) => (
              <NativeForm.Row
                key={entry.key}
                icon="payload"
                title={entry.key}
                subtitle={isHidden ? HIDDEN_VALUE : entry.value}
              />
            ))}
          </NativeForm.Section>
        ) : null}
      </NativeForm>
    </>
  )
}
