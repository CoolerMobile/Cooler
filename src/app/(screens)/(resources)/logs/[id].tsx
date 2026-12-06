import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { NativeIcons } from "@/components/native/icons"
import { NativeStatusLine } from "@/components/native/status-line"
import { useNativeSurfaces } from "@/components/native/surfaces"
import { Button } from "@/components/ui/button"
import { Icon } from "@/components/ui/icon"
import { MenuView, type MenuAction } from "@/components/ui/menu"
import { type ResourceLogRequestTrace, useCoolifyResourceLogs } from "@/lib/hooks/data/coolify-logs"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import type { ResourceLogsRouteParams } from "@/lib/types/coolify"
import dayjs from "dayjs"
import relativeTime from "dayjs/plugin/relativeTime"
import { Stack, useIsFocused, useLocalSearchParams } from "expo-router"
import { useHeaderHeight } from "expo-router/react-navigation"
import { Ellipsis } from "lucide-react-native"
import { useEffect, useRef, useState } from "react"
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  Text,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  View,
} from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"

dayjs.extend(relativeTime)

const lastChecked = (updatedAt: number | null): string =>
  updatedAt === null ? "Not loaded" : `Checked ${dayjs(updatedAt).fromNow()}`

const cooldownRemaining = (blockedUntil: number, now: number): string => {
  const seconds = Math.max(0, Math.ceil((blockedUntil - now) / 1_000))
  if (seconds < 60) return `${seconds}s`

  const minutes = Math.ceil(seconds / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`
}

const requestDuration = (request: ResourceLogRequestTrace, now: number): string => {
  const durationMs = (request.finishedAt ?? now) - request.startedAt
  return `${Math.max(0, durationMs / 1_000).toFixed(request.finishedAt ? 1 : 0)}s`
}

const latestLogEntry = (content: string | undefined): number | null => {
  if (!content) return null

  const timestamps = content.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g)
  if (!timestamps) return null

  const timestamp = Date.parse(timestamps[timestamps.length - 1])
  return Number.isNaN(timestamp) ? null : timestamp
}

const MONOSPACE = Platform.select({ ios: "Menlo", default: "monospace" })

export default function ResourceLogs() {
  // focus
  const isFocused = useIsFocused()

  // resource
  const resource = useLocalSearchParams<ResourceLogsRouteParams>()
  const [selectedSource, setSelectedSource] = useState<string>()
  const [logInfoOpen, setLogInfoOpen] = useState(false)
  const [requestDetailsOpen, setRequestDetailsOpen] = useState(false)
  const [now, setNow] = useState(Date.now())
  const { logs, isLoading, isRefreshing, error, logsUpdatedAt, requests, requestBlockedUntil, refresh } =
    useCoolifyResourceLogs(resource.id, {
      enabled: isFocused,
      selectedSource,
    })
  const selectedLog = logs.find(({ source }) => source === selectedSource) ?? logs[0]
  const hasLogs = Boolean(selectedLog?.content.length)
  const latestEntryAt = latestLogEntry(selectedLog?.content)
  const logScrollRef = useRef<ScrollView>(null)
  const followsLatestLogRef = useRef(true)
  const activeRequest = [...requests].reverse().find(({ state }) => state === "pending")
  const requestElapsedMs = activeRequest ? Math.max(0, now - activeRequest.startedAt) : 0
  const requestRemainingSeconds = activeRequest
    ? Math.max(0, Math.ceil((activeRequest.timeoutMs - requestElapsedMs) / 1_000))
    : 0
  const requestTimeBudgetUsed = activeRequest
    ? Math.min(100, (requestElapsedMs / activeRequest.timeoutMs) * 100)
    : 0
  const requestBlocked = Boolean(requestBlockedUntil && requestBlockedUntil > now)
  const requestCooldownRemaining = requestBlockedUntil ? cooldownRemaining(requestBlockedUntil, now) : null

  useEffect(() => {
    if (logs.length === 0) {
      setSelectedSource(undefined)
    } else if (!logs.some(({ source }) => source === selectedSource)) {
      setSelectedSource(logs[0].source)
    }
  }, [logs, selectedSource])

  useEffect(() => {
    followsLatestLogRef.current = true
  }, [selectedLog?.source])

  useEffect(() => {
    if (!activeRequest && !requestBlocked) return

    setNow(Date.now())
    const interval = setInterval(() => {
      const current = Date.now()
      setNow(current)
      if (!activeRequest && requestBlockedUntil && current >= requestBlockedUntil) clearInterval(interval)
    }, 1_000)
    return () => clearInterval(interval)
  }, [activeRequest, requestBlocked, requestBlockedUntil])

  const updateFollowState = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const distanceFromEnd =
      nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height - nativeEvent.contentOffset.y
    followsLatestLogRef.current = distanceFromEnd < 48
  }

  // screen options
  const { options } = useScreenOptions()
  const headerHeight = useHeaderHeight()
  const insets = useSafeAreaInsets()
  const surfaces = useNativeSurfaces()
  const statusColors = useStatusColors()

  const statusText = activeRequest
    ? `${activeRequest.label} · ${requestDuration(activeRequest, now)} · Timeout in ${requestRemainingSeconds}s`
    : [
        logs.length > 1 ? selectedLog?.source : undefined,
        requestBlocked && requestCooldownRemaining
          ? `Refresh available in ${requestCooldownRemaining}`
          : logsUpdatedAt === null
            ? "Logs not loaded"
            : latestEntryAt === null
              ? lastChecked(logsUpdatedAt)
              : `Latest log ${dayjs(latestEntryAt).fromNow()} · ${lastChecked(logsUpdatedAt)}`,
      ]
        .filter(Boolean)
        .join(" · ")

  // screen
  return (
    <>
      <Stack.Screen
        options={options({
          title: "Logs",
          headerBackButtonDisplayMode: "minimal",
          headerTransparent: Platform.OS === "ios",
          headerRight: () => (
            <LogsMenu
              sources={logs.map(({ source }) => source)}
              selectedSource={selectedLog?.source}
              loaded={logsUpdatedAt !== null}
              canRefresh={!isRefreshing && !requestBlocked && !activeRequest}
              onRefresh={() => void refresh()}
              onSourceChange={(source) => {
                followsLatestLogRef.current = true
                setSelectedSource(source)
              }}
              onRequests={() => setRequestDetailsOpen(true)}
              onInfo={() => setLogInfoOpen(true)}
            />
          ),
        })}
      />

      <View
        style={{
          flex: 1,
          gap: 12,
          backgroundColor: surfaces.background,
          paddingTop: (Platform.OS === "ios" ? headerHeight : 0) + 12,
          paddingBottom: insets.bottom + 12,
          paddingHorizontal: 16,
        }}>
        <View style={{ paddingHorizontal: 4 }}>
          <NativeStatusLine
            text={statusText}
            progress={activeRequest ? requestTimeBudgetUsed / 100 : undefined}
          />
        </View>

        {/* log output stays react native, so it can follow the latest line and be selected */}
        <View style={{ flex: 1, overflow: "hidden", borderRadius: 26, backgroundColor: surfaces.card }}>
          {error ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6, padding: 24 }}>
              <Text style={{ textAlign: "center", fontSize: 15, color: statusColors.danger }}>{error}</Text>
              <Text style={{ textAlign: "center", fontSize: 13, color: surfaces.secondaryText }}>
                Automatic retries are off to protect your server.
                {requestBlocked && requestCooldownRemaining
                  ? ` Further log requests are paused for ${requestCooldownRemaining}.`
                  : ""}
              </Text>
            </View>
          ) : isLoading || (isRefreshing && !hasLogs) ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 }}>
              <ActivityIndicator />
              <Text style={{ fontSize: 13, color: surfaces.secondaryText }}>
                {selectedLog ? `Loading ${selectedLog.source}…` : "Loading logs…"}
              </Text>
            </View>
          ) : !hasLogs ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
              <Text style={{ textAlign: "center", fontSize: 13, color: surfaces.secondaryText }}>
                {logsUpdatedAt === null
                  ? requestBlocked
                    ? "Log requests are temporarily paused."
                    : "Preparing the first log snapshot…"
                  : "No logs available."}
              </Text>
            </View>
          ) : (
            <ScrollView
              key={selectedLog?.source}
              ref={logScrollRef}
              alwaysBounceVertical={false}
              contentContainerStyle={{ padding: 16 }}
              onContentSizeChange={() => {
                if (followsLatestLogRef.current) logScrollRef.current?.scrollToEnd({ animated: false })
              }}
              onScroll={updateFollowState}
              scrollEventThrottle={100}
              showsVerticalScrollIndicator>
              <Text
                selectable
                style={{ fontFamily: MONOSPACE, fontSize: 12, lineHeight: 18, color: surfaces.text }}>
                {selectedLog?.content}
              </Text>
            </ScrollView>
          )}
        </View>
      </View>

      <LogInfoSheet open={logInfoOpen} onClose={() => setLogInfoOpen(false)} />
      <RequestDetailsSheet
        now={now}
        open={requestDetailsOpen}
        requests={requests}
        onClose={() => setRequestDetailsOpen(false)}
      />
    </>
  )
}

/**
 * native header menu for refreshing, switching sources and log details
 */
function LogsMenu({
  sources,
  selectedSource,
  loaded,
  canRefresh,
  onRefresh,
  onSourceChange,
  onRequests,
  onInfo,
}: {
  sources: string[]
  selectedSource?: string
  loaded: boolean
  canRefresh: boolean
  onRefresh: () => void
  onSourceChange: (source: string) => void
  onRequests: () => void
  onInfo: () => void
}) {
  const actions: MenuAction[] = [
    {
      id: "refresh",
      title: loaded ? "Refresh" : "Load Logs",
      image: NativeIcons.refresh,
      attributes: { disabled: !canRefresh },
    },
    ...(sources.length > 1
      ? [
          {
            id: "source",
            title: "Source",
            image: NativeIcons.terminal,
            subactions: sources.map<MenuAction>((source) => ({
              id: `source:${source}`,
              title: source,
              state: source === selectedSource ? "on" : "off",
            })),
          },
        ]
      : []),
    { id: "requests", title: "Request Details", image: NativeIcons.queued },
    { id: "info", title: "How Logs Work", image: NativeIcons.info },
  ]

  return (
    <MenuView
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const action = nativeEvent.event
        if (action === "refresh") onRefresh()
        else if (action === "requests") onRequests()
        else if (action === "info") onInfo()
        else if (action.startsWith("source:")) onSourceChange(action.slice("source:".length))
      }}>
      <Button variant="ghost" accessibilityLabel="Log options">
        <Icon as={Ellipsis} />
      </Button>
    </MenuView>
  )
}

/**
 * native sheet explaining how log requests work
 */
function LogInfoSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <NativeForm.Sheet open={open} onDismiss={onClose} fraction={0.6}>
      <NativeForm.Section
        title="How Logs Work"
        footer="The bar under the status shows the timeout budget, not completion progress.">
        <NativeForm.Row
          icon="logs"
          title="One Log Snapshot"
          subtitle="Cooler sends one guarded request when this screen opens. After that, refreshing is always explicit."
        />
        <NativeForm.Row
          icon="terminal"
          title="Coolify Contacts Docker"
          subtitle="Coolify finds the running container, checks its state, then runs docker logs on the resource server."
        />
        <NativeForm.Row
          icon="queued"
          title="Automatic Once, Then Bounded"
          subtitle="Requests cannot overlap. Uncertain failures pause only log requests for 2m, then 10m, then 1h. Your resource keeps running normally."
        />
      </NativeForm.Section>
    </NativeForm.Sheet>
  )
}

/**
 * native sheet listing recent log requests
 */
function RequestDetailsSheet({
  now,
  open,
  requests,
  onClose,
}: {
  now: number
  open: boolean
  requests: ResourceLogRequestTrace[]
  onClose: () => void
}) {
  const statusColors = useStatusColors()

  return (
    <NativeForm.Sheet open={open} onDismiss={onClose} fraction={0.75}>
      {requests.length === 0 ? (
        <NativeForm.Empty
          icon="queued"
          title="No Requests Yet"
          description="Log requests will appear here."
        />
      ) : (
        <NativeForm.Section title="Request Details" footer="Up to 20 recent requests.">
          {[...requests].reverse().map((request) => {
            const pending = request.state === "pending"
            const success = request.state === "success"
            return (
              <NativeForm.Row
                key={request.id}
                icon={pending ? "queued" : success ? "healthy" : "failed"}
                iconColor={
                  pending ? statusColors.neutral : success ? statusColors.success : statusColors.danger
                }
                title={request.label}
                value={requestDuration(request, now)}
                subtitle={[
                  `${dayjs(request.startedAt).format("HH:mm:ss")} · ${Math.round(request.timeoutMs / 1_000)}s timeout`,
                  `GET ${request.path}`,
                  pending
                    ? "Waiting for Coolify to respond…"
                    : `${request.statusCode ? `${request.statusCode} · ` : ""}${request.result ?? (success ? "Completed" : "Failed")}`,
                ].join("\n")}
              />
            )
          })}
        </NativeForm.Section>
      )}
    </NativeForm.Sheet>
  )
}
