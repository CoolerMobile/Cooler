import { NewServerSheet } from "@/components/custom/new-server"
import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { NativeIcons } from "@/components/native/icons"
import { Button } from "@/components/ui/button"
import { Icon } from "@/components/ui/icon"
import { MenuView } from "@/components/ui/menu"
import { refreshCoolifyData } from "@/lib/hooks/data/coolify"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import { ServerData } from "@/lib/hooks/servers/connection"
import { useDataStore } from "@/lib/stores/data"
import { useDeploymentStore } from "@/lib/stores/deployments"
import { deleteNotificationsForServer } from "@/lib/storage/notifications"
import { Instance, Resource } from "@/lib/types/coolify"
import { upperFirstLetter } from "@/lib/utils"
import { router, Stack, useLocalSearchParams } from "expo-router"
import { Ellipsis } from "lucide-react-native"
import { useEffect, useRef, useState } from "react"
import { Alert, AppState, Platform } from "react-native"

type InfraType = "servers" | "instances" | "resources"

type ItemState = "healthy" | "unhealthy" | "unknown"
type ItemFilter = "all" | ItemState
type ItemOrder = "ascending" | "descending"

type ResourceSection = {
  key: string
  title: string
  resources: Resource[]
}

const STATE_TONE = {
  healthy: "success",
  unhealthy: "danger",
  unknown: "neutral",
} as const satisfies Record<ItemState, string>

const InfraMoreMenu = ({
  filter,
  order,
  isRefreshing,
  onFilterChange,
  onOrderChange,
  onRefresh,
}: {
  filter: ItemFilter
  order: ItemOrder
  isRefreshing: boolean
  onFilterChange: (filter: ItemFilter) => void
  onOrderChange: (order: ItemOrder) => void
  onRefresh: () => void
}) => (
  <MenuView
    onPressAction={({ nativeEvent }) => {
      const action = nativeEvent.event
      if (["all", "healthy", "unhealthy", "unknown"].includes(action)) {
        onFilterChange(action as ItemFilter)
      } else if (action === "ascending" || action === "descending") {
        onOrderChange(action)
      } else if (action === "refresh") {
        onRefresh()
      }
    }}
    actions={[
      {
        id: "refresh",
        title: isRefreshing ? "Refreshing…" : "Refresh",
        image: NativeIcons.refresh,
        attributes: { disabled: isRefreshing },
      },
      {
        id: "filter",
        title: "Filter",
        image: NativeIcons.filter,
        subactions: [
          { id: "all", title: "All", state: filter === "all" ? "on" : "off" },
          { id: "healthy", title: "Healthy", state: filter === "healthy" ? "on" : "off" },
          { id: "unhealthy", title: "Needs Attention", state: filter === "unhealthy" ? "on" : "off" },
          { id: "unknown", title: "Unknown", state: filter === "unknown" ? "on" : "off" },
        ],
      },
      {
        id: "ordering",
        title: "Ordering",
        image: NativeIcons.sort,
        subactions: [
          { id: "ascending", title: "Name: A–Z", state: order === "ascending" ? "on" : "off" },
          { id: "descending", title: "Name: Z–A", state: order === "descending" ? "on" : "off" },
        ],
      },
    ]}>
    <Button variant="ghost" accessibilityLabel="More list options">
      <Icon as={Ellipsis} />
    </Button>
  </MenuView>
)

export default function Infra() {
  // screen options
  const { options } = useScreenOptions()
  const statusColors = useStatusColors()

  // params
  const { id } = useLocalSearchParams<{ id: InfraType }>()

  // live store data replaces the navigation snapshot after a refresh
  const servers = useDataStore((state) => state.servers)
  const resources = useDataStore((state) => state.resources)
  const instances = useDataStore((state) => state.instances)
  const failedServerIds = useDataStore((state) => state.failedServerIds)

  const [filter, setFilter] = useState<ItemFilter>("all")
  const [order, setOrder] = useState<ItemOrder>("ascending")
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [serverIdBeingEdited, setServerIdBeingEdited] = useState<string | null>(null)
  const [serverBeingRemoved, setServerBeingRemoved] = useState<string | null>(null)

  // synchronous copies, so alert callbacks never act on a stale render
  const removingServer = useRef(false)
  const foregroundSession = useRef(0)

  // a background transition relocks the app, so any open removal
  // confirmation belongs to a session that is no longer authorized
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") foregroundSession.current += 1
    })
    return () => subscription.remove()
  }, [])

  const serverBeingEdited = servers.find((server) => server.id === serverIdBeingEdited) ?? null
  const failedServers = new Set(failedServerIds)
  const connectionsById = new Map(servers.map((server) => [server.id, server]))
  const instancesById = new Map(instances.map((instance) => [instance.id, instance]))
  const stateMatches = (state: ItemState) => filter === "all" || filter === state
  const normalizedSearch = searchQuery.trim().toLocaleLowerCase()
  const matchesSearch = (...values: Array<string | null | undefined>) =>
    !normalizedSearch || values.some((value) => value?.toLocaleLowerCase().includes(normalizedSearch))
  const serverState = (item: ServerData): ItemState =>
    failedServers.has(item.id)
      ? "unhealthy"
      : item.health === "ok"
        ? "healthy"
        : item.health === "unknown"
          ? "unknown"
          : "unhealthy"
  const instanceState = (item: Instance): ItemState => (item.isReachable ? "healthy" : "unhealthy")
  const resourceState = (item: Resource): ItemState =>
    !item.isReachable
      ? "unhealthy"
      : item.status === "running"
        ? "healthy"
        : item.status === "unknown"
          ? "unknown"
          : "unhealthy"
  const serverMatchesSearch = (item: ServerData) =>
    matchesSearch(item.nickname, item.endpoint, item.version, item.health)
  const instanceMatchesSearch = (item: Instance) => {
    const connection = connectionsById.get(item.connectionId)
    return matchesSearch(item.name, item.description, item.uuid, connection?.nickname, connection?.endpoint)
  }
  const resourceMatchesSearch = (item: Resource) => {
    const instance = instancesById.get(item.instanceId)
    const connection = connectionsById.get(item.connectionId)
    return matchesSearch(
      item.name,
      item.uuid,
      item.type,
      item.status,
      item.rawStatus,
      item.projectName,
      item.environmentName,
      instance?.name,
      connection?.nickname,
      connection?.endpoint
    )
  }
  const compareNames = (a: string, b: string) => {
    const comparison = a.localeCompare(b)
    return order === "ascending" ? comparison : -comparison
  }

  /**
   * one section per server and project, ordered by name
   *
   * @param items matching resources
   *
   * @returns {ResourceSection[]} sections
   */
  const resourceSections = (items: Resource[]): ResourceSection[] => {
    const sections = new Map<string, ResourceSection & { server: string; project: string }>()

    for (const resource of items) {
      const instance = instancesById.get(resource.instanceId)
      const connection = connectionsById.get(resource.connectionId)
      const server = instance?.name ?? connection?.nickname ?? "Unknown server"
      const project = resource.projectName ?? "Unknown project"
      const key = `${resource.instanceId}:${resource.projectId ?? "unknown-project"}`

      const section = sections.get(key)
      if (section) section.resources.push(resource)
      else sections.set(key, { key, title: `${server} · ${project}`, server, project, resources: [resource] })
    }

    return [...sections.values()]
      .sort((a, b) => compareNames(a.server, b.server) || compareNames(a.project, b.project))
      .map(({ key, title, resources: sectionResources }) => ({
        key,
        title,
        resources: sectionResources.sort((a, b) => compareNames(a.name, b.name)),
      }))
  }

  const openDetails = (type: InfraType, itemId: string) =>
    router.navigate({ pathname: "/(screens)/(resources)/[id]", params: { id: itemId, type } })

  /**
   * ask before removing a server, listing the local data that goes with it
   *
   * @param server server to remove
   */
  const confirmRemoveServer = (server: ServerData) => {
    if (removingServer.current) {
      Alert.alert("Removal in progress", "Wait for the current server to finish being removed.")
      return
    }

    const lostData = ["Overall configuration", "Scheduled deployments", "Notification rules", "API token"]
    const session = foregroundSession.current

    Alert.alert(
      `Remove ${server.nickname}?`,
      `If you remove this server, its local data will be lost:\n\n${lostData.join("\n")}`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => {
            if (session !== foregroundSession.current) {
              Alert.alert(
                "Confirmation expired",
                "Cooler was locked while this was open. Remove the server again to confirm."
              )
              return
            }
            void handleRemoveServer(server.id)
          },
        },
      ]
    )
  }

  const handleRemoveServer = async (serverId: string) => {
    if (removingServer.current) return

    const server = useDataStore.getState().servers.find((item) => item.id === serverId)
    if (!server) {
      Alert.alert("Server unavailable", "This server has already been removed.")
      return
    }

    removingServer.current = true
    setServerBeingRemoved(server.nickname)
    try {
      await deleteNotificationsForServer(serverId)
      useDeploymentStore.getState().removeServerData(serverId, server.nickname)
      useDataStore.getState().removeServerData(serverId)
      Alert.alert("Server removed", `${server.nickname} and its local data were removed.`)
    } catch (error) {
      Alert.alert(
        "Could not remove server",
        error instanceof Error ? error.message : "The server's local data could not be removed."
      )
    } finally {
      removingServer.current = false
      setServerBeingRemoved(null)
    }
  }

  const refresh = async () => {
    if (isRefreshing) return
    setIsRefreshing(true)
    try {
      await refreshCoolifyData()
    } finally {
      setIsRefreshing(false)
    }
  }

  // matching items
  const matchingServers =
    id === "servers"
      ? servers
          .filter((item) => stateMatches(serverState(item)) && serverMatchesSearch(item))
          .sort((a, b) => compareNames(a.nickname, b.nickname))
      : []
  const matchingInstances =
    id === "instances"
      ? instances
          .filter((item) => stateMatches(instanceState(item)) && instanceMatchesSearch(item))
          .sort((a, b) => compareNames(a.name, b.name))
      : []
  const matchingResources =
    id === "resources"
      ? resources.filter((item) => stateMatches(resourceState(item)) && resourceMatchesSearch(item))
      : []

  const total = id === "servers" ? servers.length : id === "instances" ? instances.length : resources.length
  const visibleCount = matchingServers.length + matchingInstances.length + matchingResources.length
  const countFooter = serverBeingRemoved
    ? `Removing ${serverBeingRemoved}…`
    : visibleCount === total
      ? `Total: ${total}`
      : `Showing ${visibleCount} of ${total}`

  // list ui
  const renderList = () => {
    if (visibleCount === 0) {
      const searching = Boolean(normalizedSearch) || filter !== "all"
      return (
        <NativeForm.Empty
          icon={
            searching ? "filter" : id === "servers" ? "server" : id === "instances" ? "instance" : "resource"
          }
          title={searching ? "No Matches" : `No ${upperFirstLetter(id)}`}
          description={
            searching
              ? "Try another search or adjust the active filter."
              : "Nothing is currently available in this list."
          }
        />
      )
    }

    if (id === "servers") {
      return (
        <NativeForm.Section footer={countFooter}>
          {matchingServers.map((item) => (
            <NativeForm.Row
              key={item.id}
              icon="server"
              iconColor={statusColors[STATE_TONE[serverState(item)]]}
              title={item.nickname}
              subtitle={item.endpoint}
              subtitleLines={1}
              onPress={() => openDetails("servers", item.id)}
              actions={[
                { title: "Edit", icon: "edit", onPress: () => setServerIdBeingEdited(item.id) },
                {
                  title: "Remove",
                  icon: "trash",
                  role: "destructive",
                  onPress: () => confirmRemoveServer(item),
                },
              ]}
            />
          ))}
        </NativeForm.Section>
      )
    }

    if (id === "instances") {
      return (
        <NativeForm.Section footer={countFooter}>
          {matchingInstances.map((item) => (
            <NativeForm.Row
              key={item.id}
              icon="instance"
              iconColor={statusColors[STATE_TONE[instanceState(item)]]}
              title={item.name}
              subtitle={item.description || (item.isReachable ? "Reachable" : "Unreachable")}
              subtitleLines={2}
              onPress={() => openDetails("instances", item.id)}
            />
          ))}
        </NativeForm.Section>
      )
    }

    const sections = resourceSections(matchingResources)
    return sections.map((section, index) => (
      <NativeForm.Section
        key={section.key}
        title={section.title}
        footer={index === sections.length - 1 ? countFooter : undefined}>
        {section.resources.map((resource) => (
          <NativeForm.Row
            key={resource.id}
            icon="resource"
            iconColor={statusColors[STATE_TONE[resourceState(resource)]]}
            title={resource.name}
            subtitle={[
              resource.environmentName,
              upperFirstLetter(resource.type),
              resource.isReachable ? upperFirstLetter(resource.status) : "Unreachable",
            ]
              .filter(Boolean)
              .join(" · ")}
            subtitleLines={1}
            onPress={() => openDetails("resources", resource.id)}
          />
        ))}
      </NativeForm.Section>
    ))
  }

  // screen
  return (
    <>
      <Stack.Screen
        options={options({
          title: upperFirstLetter(id),
          headerBackButtonDisplayMode: "minimal",
          headerTransparent: Platform.OS === "ios",
          headerSearchBarOptions: {
            placeholder: `Search ${id}`,
            autoCapitalize: "none",
            hideWhenScrolling: false,
            onChangeText: ({ nativeEvent }) => setSearchQuery(nativeEvent.text),
            onCancelButtonPress: () => setSearchQuery(""),
          },
          headerRight: () => (
            <InfraMoreMenu
              filter={filter}
              order={order}
              isRefreshing={isRefreshing}
              onFilterChange={setFilter}
              onOrderChange={setOrder}
              onRefresh={() => void refresh()}
            />
          ),
        })}
      />

      <NativeForm onRefresh={refreshCoolifyData}>{renderList()}</NativeForm>

      {id === "servers" ? (
        <NewServerSheet
          key={serverBeingEdited?.id ?? "server-editor"}
          open={Boolean(serverBeingEdited)}
          onOpenChange={(open) => {
            if (!open) setServerIdBeingEdited(null)
          }}
          server={serverBeingEdited}
        />
      ) : null}
    </>
  )
}
