import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { toolbarIcon } from "@/components/native/icons"
import { SEVERITY_PRESENTATION } from "@/components/native/status"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import { useFlipPrivacy } from "@/lib/hooks/security/flip-privacy"
import {
  HIDDEN_TITLE,
  HIDDEN_VALUE,
  compareByDisplayTime,
  notificationDate,
  notificationSeverity,
  SOURCE_LABELS,
} from "@/lib/notifications/presentation"
import {
  deleteAllNotifications,
  getNotifications,
  type StoredNotification,
} from "@/lib/storage/notifications"
import dayjs from "dayjs"
import { router, Stack, useFocusEffect } from "expo-router"
import { useCallback, useState } from "react"
import { Alert, Platform } from "react-native"

type NotificationOrder = "ascending" | "descending"
type NotificationSource = "all" | StoredNotification["source"]

const ARCHIVE_NOTE =
  "Every notification Cooler receives or sends is encrypted and kept on this device. Uninstalling Cooler permanently deletes them."

/**
 * group notifications under today, yesterday or their date
 *
 * @param notifications sorted notifications
 *
 * @returns {{ label: string, notifications: StoredNotification[] }[]} groups in order
 */
const groupByDay = (notifications: StoredNotification[]) => {
  const groups = new Map<string, StoredNotification[]>()
  const now = dayjs()

  for (const notification of notifications) {
    const date = notificationDate(notification)
    const day = date ? dayjs(date) : null
    const label = !day
      ? "Unknown Date"
      : day.isSame(now, "day")
        ? "Today"
        : day.isSame(now.subtract(1, "day"), "day")
          ? "Yesterday"
          : day.format("MMMM D, YYYY")
    const group = groups.get(label)
    if (group) group.push(notification)
    else groups.set(label, [notification])
  }

  return [...groups.entries()].map(([label, grouped]) => ({ label, notifications: grouped }))
}

export default function NotificationsScreen() {
  // screen options
  const { options } = useScreenOptions()
  const statusColors = useStatusColors()
  const { isHidden } = useFlipPrivacy()

  // notifications
  const [notifications, setNotifications] = useState<StoredNotification[] | null>(null)
  const [order, setOrder] = useState<NotificationOrder>("descending")
  const [source, setSource] = useState<NotificationSource>("all")

  const load = useCallback(async () => {
    setNotifications(await getNotifications())
  }, [])

  // reload whenever the screen comes back into view
  useFocusEffect(
    useCallback(() => {
      void load()
    }, [load])
  )

  const visibleNotifications = (notifications ?? [])
    .filter((notification) => source === "all" || notification.source === source)
    .sort(compareByDisplayTime(order))
  const groups = groupByDay(visibleNotifications)

  const confirmDeleteAll = () => {
    Alert.alert("Delete All Entries?", "This will permanently delete every stored notification.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete All",
        style: "destructive",
        onPress: () => {
          void deleteAllNotifications().then(() => setNotifications([]))
        },
      },
    ])
  }

  // screen
  return (
    <>
      <Stack.Screen
        options={options({
          title: "Notifications",
          headerBackButtonDisplayMode: "minimal",
          headerTransparent: Platform.OS === "ios",
        })}
      />
      <NotificationsToolbar
        order={order}
        source={source}
        hasNotifications={Boolean(notifications?.length)}
        onOrderChange={setOrder}
        onSourceChange={setSource}
        onDeleteAll={confirmDeleteAll}
      />

      <NativeForm onRefresh={load}>
        {notifications === null ? (
          <NativeForm.Loading title="Decrypting notifications…" />
        ) : notifications.length === 0 ? (
          <NativeForm.Empty icon="alerts" title="No Stored Notifications" description={ARCHIVE_NOTE} />
        ) : groups.length === 0 ? (
          <NativeForm.Empty
            icon="filter"
            title="No Matching Notifications"
            description="No notifications match this source."
          />
        ) : (
          groups.map((group, index) => (
            <NativeForm.Section
              key={group.label}
              title={group.label}
              footer={index === groups.length - 1 ? ARCHIVE_NOTE : undefined}>
              {group.notifications.map((notification) => {
                const severity = SEVERITY_PRESENTATION[notificationSeverity(notification)]
                const date = notificationDate(notification)
                return (
                  <NativeForm.Row
                    key={notification.id}
                    icon={severity.icon}
                    iconColor={severity.tone ? statusColors[severity.tone] : undefined}
                    title={isHidden ? HIDDEN_TITLE : (notification.title ?? "Untitled Notification")}
                    subtitle={isHidden ? HIDDEN_VALUE : notification.body}
                    subtitleLines={2}
                    value={date ? dayjs(date).format("HH:mm") : undefined}
                    trailingIcon={notification.source === "local" ? "sourceLocal" : "sourceRemote"}
                    onPress={() =>
                      router.push({
                        pathname: "/(screens)/notifications/[id]",
                        params: { id: String(notification.id) },
                      })
                    }
                  />
                )
              })}
            </NativeForm.Section>
          ))
        )}
      </NativeForm>
    </>
  )
}

/**
 * native header menu for ordering, source filtering and clearing the archive
 */
const NotificationsToolbar = ({
  order,
  source,
  hasNotifications,
  onOrderChange,
  onSourceChange,
  onDeleteAll,
}: {
  order: NotificationOrder
  source: NotificationSource
  hasNotifications: boolean
  onOrderChange: (order: NotificationOrder) => void
  onSourceChange: (source: NotificationSource) => void
  onDeleteAll: () => void
}) => (
  <Stack.Toolbar placement="right">
    <Stack.Toolbar.Menu icon={toolbarIcon("filter")} accessibilityLabel="Filter notifications">
      <Stack.Toolbar.Menu title="Ordering" icon={toolbarIcon("sort")}>
        <Stack.Toolbar.MenuAction isOn={order === "descending"} onPress={() => onOrderChange("descending")}>
          Newest First
        </Stack.Toolbar.MenuAction>
        <Stack.Toolbar.MenuAction isOn={order === "ascending"} onPress={() => onOrderChange("ascending")}>
          Oldest First
        </Stack.Toolbar.MenuAction>
      </Stack.Toolbar.Menu>
      <Stack.Toolbar.Menu title="Source" icon={toolbarIcon("filter")}>
        <Stack.Toolbar.MenuAction isOn={source === "all"} onPress={() => onSourceChange("all")}>
          All
        </Stack.Toolbar.MenuAction>
        <Stack.Toolbar.MenuAction
          icon={toolbarIcon("sourceLocal")}
          isOn={source === "local"}
          onPress={() => onSourceChange("local")}>
          {SOURCE_LABELS.local}
        </Stack.Toolbar.MenuAction>
        <Stack.Toolbar.MenuAction
          icon={toolbarIcon("sourceRemote")}
          isOn={source === "webhook"}
          onPress={() => onSourceChange("webhook")}>
          {SOURCE_LABELS.webhook}
        </Stack.Toolbar.MenuAction>
      </Stack.Toolbar.Menu>
      <Stack.Toolbar.MenuAction
        icon={toolbarIcon("trash")}
        destructive
        disabled={!hasNotifications}
        onPress={onDeleteAll}>
        Delete All Entries
      </Stack.Toolbar.MenuAction>
    </Stack.Toolbar.Menu>
  </Stack.Toolbar>
)
