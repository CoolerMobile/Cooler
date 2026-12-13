import { demoCoolifyRequest, isDemoServer } from "@/lib/demo/runtime"
import {
  ACTIVE_POLL_INTERVAL_MS,
  deploymentPollBackoff,
  errorStatus,
  needsFastDeploymentPolling,
  nextDeploymentPollDelay,
  settleDeploymentRequests,
  type DeploymentPollOutcome,
} from "@/lib/deployments/polling"
import type { ServerData } from "@/lib/hooks/servers/connection"
import { createLocalNotification } from "@/lib/hooks/notifications"
import { useAccountStore } from "@/lib/stores/account"
import { useDataStore } from "@/lib/stores/data"
import { useDeploymentStore } from "@/lib/stores/deployments"
import type { Deployment, DeploymentStatus, DeploymentTrigger } from "@/lib/types/deployment"
import type { Resource } from "@/lib/types/coolify"
import { FetchError, ofetch } from "ofetch"
import { useEffect } from "react"
import { AppState } from "react-native"

const API_PREFIX = "api/v1"
const REQUEST_TIMEOUT_MS = 15_000
const HISTORY_TAKE = 20

type CoolifyDeployment = {
  id?: unknown
  application_id?: unknown
  application_uuid?: unknown
  deployment_uuid?: unknown
  force_rebuild?: unknown
  commit?: unknown
  status?: unknown
  is_webhook?: unknown
  is_api?: unknown
  created_at?: unknown
  updated_at?: unknown
  logs?: unknown
  application_name?: unknown
  server_name?: unknown
  rollback?: unknown
  commit_message?: unknown
}

type DeploymentHistoryResponse = { deployments?: unknown } | CoolifyDeployment[]

const text = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value).trim() : ""

const timestamp = (value: unknown, fallback = Date.now()): number => {
  const parsed = Date.parse(text(value))
  return Number.isNaN(parsed) ? fallback : parsed
}

const status = (value: unknown): DeploymentStatus => {
  const normalized = text(value).toLowerCase().replaceAll("-", "_")
  if (["finished", "success", "successful", "completed"].includes(normalized)) return "success"
  if (["failed", "error"].includes(normalized)) return "failed"
  if (normalized.includes("cancel")) return "cancelled"
  if (normalized === "queued" || normalized === "pending") return "queued"
  return "running"
}

const trigger = (raw: CoolifyDeployment): DeploymentTrigger => {
  if (raw.rollback === true) return "rollback"
  if (raw.is_webhook === true) return "webhook"
  if (raw.is_api === true) return "api"
  return "manual"
}

const deploymentLogs = (value: unknown, depth = 0): string => {
  if (typeof value === "string") {
    const trimmed = value.trim()

    // Coolify versions have returned this field both as plain text and as a
    // JSON-encoded log array/string. Decode the envelope before normalizing
    // escaped line endings so the viewer receives actual lines.
    if (depth < 2 && (/^[\[{\"]/.test(trimmed) || trimmed === "null")) {
      try {
        const decoded: unknown = JSON.parse(trimmed)
        if (decoded !== value) return deploymentLogs(decoded, depth + 1)
      } catch {
        // It is regular log output that happens to begin with JSON syntax.
      }
    }

    return (
      value
        .replace(/\\r\\n/g, "\n")
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\n")
        .replace(/\r\n?/g, "\n")
        // Deployment output is terminal text. Remove ANSI/OSC sequences and
        // non-printing controls that otherwise create apparently blank rows in
        // React Native's text layout.
        .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
        .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g, "")
    )
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (typeof entry === "string") return deploymentLogs(entry, depth + 1)
        if (!entry || typeof entry !== "object") return ""
        const item = entry as Record<string, unknown>
        return [text(item.timestamp), deploymentLogs(item.message ?? item.output ?? item.command, depth + 1)]
          .filter(Boolean)
          .join("  ")
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

const normalizeDeployment = (
  raw: CoolifyDeployment,
  server: ServerData,
  resource?: Resource
): Deployment | null => {
  const uuid = text(raw.deployment_uuid) || text(raw.id)
  if (!uuid) return null

  const createdAt = timestamp(raw.created_at)
  const updatedAt = timestamp(raw.updated_at, createdAt)
  const rawApplicationId = text(raw.application_uuid) || text(raw.application_id)

  return {
    id: `${server.id}:${uuid}`,
    uuid,
    connectionId: server.id,
    resourceUuid: resource?.uuid ?? (rawApplicationId || null),
    resourceName: text(raw.application_name) || resource?.name || "Unknown application",
    projectName: resource?.projectName ?? null,
    environmentName: resource?.environmentName ?? null,
    serverName: text(raw.server_name) || server.nickname,
    status: status(raw.status),
    commit: text(raw.commit) || null,
    commitMessage: text(raw.commit_message) || null,
    trigger: trigger(raw),
    createdAt,
    updatedAt,
    logs: deploymentLogs(raw.logs),
    logsAvailable: Object.prototype.hasOwnProperty.call(raw, "logs"),
    isRollback: raw.rollback === true,
  }
}

const deploymentRequest = async <T>(
  server: ServerData,
  path: string,
  options: { method?: "GET" | "POST" | "PATCH"; body?: Record<string, unknown> } = {}
): Promise<T> => {
  // demo connections are answered in memory and never reach the network
  if (isDemoServer(server)) return demoCoolifyRequest<T>(server, path, options)

  return ofetch<T>(`${server.endpoint}/${API_PREFIX}/${path}`, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${server.token}`,
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
    method: options.method ?? "GET",
    body: options.body,
    retry: 0,
    timeout: REQUEST_TIMEOUT_MS,
  })
}

const asDeploymentArray = (value: unknown): CoolifyDeployment[] => {
  if (Array.isArray(value)) return value as CoolifyDeployment[]
  if (value && typeof value === "object" && Array.isArray((value as { deployments?: unknown }).deployments)) {
    return (value as { deployments: CoolifyDeployment[] }).deployments
  }
  return []
}

const resourceForActiveDeployment = (raw: CoolifyDeployment, resources: Resource[]): Resource | undefined => {
  const applicationId = text(raw.application_uuid) || text(raw.application_id)
  const applicationName = text(raw.application_name)
  return resources.find(
    (resource) =>
      resource.uuid === applicationId ||
      resource.id === applicationId ||
      (applicationName.length > 0 && resource.name === applicationName)
  )
}

const loadServerDeployments = async (
  server: ServerData,
  resources: Resource[],
  failures: unknown[] = []
): Promise<Deployment[]> => {
  const connectionResources = resources.filter(
    (resource) => resource.connectionId === server.id && resource.type === "application"
  )

  // history stays best effort but its errors still feed the poll backoff
  const [activeResponse, historyResponses] = await settleDeploymentRequests<
    unknown,
    DeploymentHistoryResponse
  >(
    deploymentRequest<unknown>(server, "deployments"),
    connectionResources.map((resource) =>
      deploymentRequest<DeploymentHistoryResponse>(
        server,
        `deployments/applications/${encodeURIComponent(resource.uuid)}?skip=0&take=${HISTORY_TAKE}`
      )
    ),
    { deployments: [] },
    failures
  )

  const active = asDeploymentArray(activeResponse)
    .map((item) => normalizeDeployment(item, server, resourceForActiveDeployment(item, connectionResources)))
    .filter((item): item is Deployment => item !== null)

  const history = historyResponses.flatMap((response, index) =>
    asDeploymentArray(response)
      .map((item) => normalizeDeployment(item, server, connectionResources[index]))
      .filter((item): item is Deployment => item !== null)
  )

  const deployments = new Map(history.map((item) => [item.id, item]))
  for (const deployment of active) deployments.set(deployment.id, deployment)
  return [...deployments.values()]
}

const loadWatchedDeployment = async (deploymentId: string): Promise<Deployment> => {
  const separatorIndex = deploymentId.indexOf(":")
  if (separatorIndex < 1 || separatorIndex === deploymentId.length - 1) {
    throw Error(`Invalid watched deployment id: ${deploymentId}`)
  }

  const connectionId = deploymentId.slice(0, separatorIndex)
  const deploymentUuid = deploymentId.slice(separatorIndex + 1)
  const { servers, resources } = useDataStore.getState()
  const server = servers.find((item) => item.id === connectionId)
  if (!server) throw Error(`Missing Coolify connection for deployment ${deploymentUuid}`)

  const raw = await deploymentRequest<CoolifyDeployment>(
    server,
    `deployments/${encodeURIComponent(deploymentUuid)}`
  )
  const deployment = normalizeDeployment(
    raw,
    server,
    resourceForActiveDeployment(
      raw,
      resources.filter((resource) => resource.connectionId === connectionId)
    )
  )

  if (!deployment) throw Error(`Coolify returned an invalid deployment for ${deploymentUuid}`)
  return deployment
}

let refreshPromise: Promise<DeploymentPollOutcome> | null = null

/**
 * reload the deployment list for every coolify connection
 *
 * @returns errors met on the way so pollers can back off
 */
const reloadDeployments = async ({ showRefreshIndicator = false } = {}): Promise<DeploymentPollOutcome> => {
  if (refreshPromise) return refreshPromise

  refreshPromise = (async (): Promise<DeploymentPollOutcome> => {
    const deploymentStore = useDeploymentStore.getState()
    const { servers, resources } = useDataStore.getState()
    deploymentStore.setRequestState({
      isLoading: deploymentStore.updatedAt === null,
      isRefreshing: showRefreshIndicator && deploymentStore.updatedAt !== null,
      error: null,
    })

    if (servers.length === 0) {
      deploymentStore.setDeployments([])
      deploymentStore.setRequestState({ isLoading: false, isRefreshing: false })
      return { errors: [], failedAll: false }
    }

    const errors: unknown[] = []
    const results = await Promise.allSettled(
      servers.map((server) =>
        loadServerDeployments(
          server,
          resources.filter((resource) => resource.connectionId === server.id),
          errors
        )
      )
    )
    const activeServerIds = new Set(useDataStore.getState().servers.map((server) => server.id))
    const activeResults = results.filter((_, index) => activeServerIds.has(servers[index].id))
    const deployments = activeResults.flatMap((result) => (result.status === "fulfilled" ? result.value : []))
    const failedCount = activeResults.filter((result) => result.status === "rejected").length
    for (const result of activeResults) if (result.status === "rejected") errors.push(result.reason)

    deploymentStore.setDeployments(deployments.sort((a, b) => b.createdAt - a.createdAt))
    deploymentStore.setRequestState({
      isLoading: false,
      isRefreshing: false,
      error:
        activeResults.length > 0 && failedCount === activeResults.length
          ? "Deployments could not be refreshed. Pull down to try again."
          : failedCount > 0
            ? `${failedCount} Coolify connection${failedCount === 1 ? "" : "s"} could not be refreshed.`
            : null,
    })

    return { errors, failedAll: activeResults.length > 0 && failedCount === activeResults.length }
  })().finally(() => {
    refreshPromise = null
  })

  return refreshPromise
}

export const refreshDeployments = async (options: { showRefreshIndicator?: boolean } = {}): Promise<void> => {
  await reloadDeployments(options)
}

const serverForDeployment = (deployment: Deployment): ServerData => {
  const server = useDataStore.getState().servers.find((item) => item.id === deployment.connectionId)
  if (!server) throw Error("The Coolify connection is no longer available.")
  return server
}

export const cancelDeployment = async (deployment: Deployment): Promise<void> => {
  const server = serverForDeployment(deployment)
  await deploymentRequest(server, `deployments/${encodeURIComponent(deployment.uuid)}/cancel`, {
    method: "POST",
  })
  useDeploymentStore.getState().updateDeployment(deployment.id, {
    status: "cancelled",
    updatedAt: Date.now(),
  })
  void refreshDeployments()
}

export const redeployDeployment = async (deployment: Deployment): Promise<void> => {
  if (!deployment.resourceUuid) throw Error("This deployment is not linked to an application.")
  const server = serverForDeployment(deployment)
  await deploymentRequest(server, "deploy", {
    method: "POST",
    body: { uuid: deployment.resourceUuid },
  })
  void refreshDeployments()
}

export const rollbackDeployment = async (deployment: Deployment): Promise<void> => {
  if (!deployment.resourceUuid || !deployment.commit) {
    throw Error("This deployment does not include the application and commit needed for rollback.")
  }
  const server = serverForDeployment(deployment)
  await deploymentRequest(server, `applications/${encodeURIComponent(deployment.resourceUuid)}`, {
    method: "PATCH",
    body: { git_commit_sha: deployment.commit },
  })
  await deploymentRequest(server, "deploy", {
    method: "POST",
    body: { uuid: deployment.resourceUuid, force: true },
  })
  void refreshDeployments()
}

export const deploymentErrorMessage = (error: unknown): string => {
  if (error instanceof FetchError) {
    if (error.status === 401) return "The Coolify API token is no longer valid."
    if (error.status === 403) return "The API token does not have permission for this action."
    if (error.status === 404) return "Coolify could not find this deployment."
    if (error.status === 409) return "The deployment state changed before the action could run."
    if (typeof error.status === "number") return `Coolify rejected the request (${error.status}).`
    return "Could not reach the Coolify API."
  }
  return error instanceof Error ? error.message : "The deployment action could not be completed."
}

export type DeploymentNotifyOutcome = DeploymentPollOutcome & { notificationCount: number }

let refreshAndNotifyPromise: Promise<DeploymentNotifyOutcome> | null = null

/** Refreshes deployments and delivers locally generated completion notifications. */
export const refreshDeploymentsAndNotify = async (): Promise<DeploymentNotifyOutcome> => {
  if (refreshAndNotifyPromise) return refreshAndNotifyPromise

  refreshAndNotifyPromise = (async (): Promise<DeploymentNotifyOutcome> => {
    const { errors, failedAll } = await reloadDeployments()
    const state = useDeploymentStore.getState()
    const watchedIds = state.watchedDeploymentIds
    const watchedResults = await Promise.allSettled(watchedIds.map(loadWatchedDeployment))
    const deploymentsById = new Map(state.deployments.map((deployment) => [deployment.id, deployment]))

    watchedResults.forEach((result, index) => {
      if (result.status === "fulfilled") {
        deploymentsById.set(result.value.id, result.value)
        return
      }

      errors.push(result.reason)
      console.error("[deployments] watched deployment refresh failed:", result.reason)

      // coolify no longer knows this deployment so it can never finish
      if (errorStatus(result.reason) === 404) state.unwatchDeployment(watchedIds[index])
    })

    const activeServerIds = new Set(useDataStore.getState().servers.map((server) => server.id))
    state.setDeployments(
      [...deploymentsById.values()]
        .filter((deployment) => activeServerIds.has(deployment.connectionId))
        .sort((a, b) => b.createdAt - a.createdAt)
    )
    let notificationCount = 0

    // when signed into coolercloud the bridge delivers push, so the local
    // polling notifications are suppressed to avoid duplicates
    const signedIn = useAccountStore.getState().session !== null

    for (const deployment of deploymentsById.values()) {
      const isFinished = ["success", "failed", "cancelled"].includes(deployment.status)
      const currentWatches = useDeploymentStore.getState().watchedDeploymentIds
      const serverStillExists = useDataStore
        .getState()
        .servers.some((server) => server.id === deployment.connectionId)
      if (!isFinished || !serverStillExists || !currentWatches.includes(deployment.id)) continue

      // the bridge already notified so drop the watch or it keeps fast polling alive
      if (signedIn) {
        state.unwatchDeployment(deployment.id)
        continue
      }

      try {
        await createLocalNotification({
          title: `${deployment.resourceName} ${deployment.status === "success" ? "deployed" : deployment.status}`,
          body:
            deployment.status === "success"
              ? "The deployment finished successfully."
              : `The deployment finished with status: ${deployment.status}.`,
          data: {
            deploymentId: deployment.id,
            deploymentUuid: deployment.uuid,
            connectionId: deployment.connectionId,
            resourceName: deployment.resourceName,
            ...(deployment.resourceUuid ? { resourceUuid: deployment.resourceUuid } : {}),
            eventType: `deployment_${deployment.status}`,
            severity:
              deployment.status === "success"
                ? "success"
                : deployment.status === "failed"
                  ? "error"
                  : "warning",
          },
          channelId: "deployments",
        })
        state.unwatchDeployment(deployment.id)
        notificationCount += 1
      } catch (error) {
        // Keep watching so a later foreground or background pass can retry.
        console.error("[deployments] local notification delivery failed:", error)
        state.setRequestState({
          error: "The deployment finished, but its notification could not be delivered. Cooler will retry.",
        })
      }
    }

    return { errors, failedAll, notificationCount }
  })().finally(() => {
    refreshAndNotifyPromise = null
  })

  return refreshAndNotifyPromise
}

/** foreground poll backoff shared by every monitor mount in this process */
const pollBackoff = { failureCount: 0, retryAfterMs: null as number | null, blockedUntil: 0 }

/** Polls while the app is active, quickly only while a deployment is live or watched. */
export const useDeploymentMonitor = () => {
  const hasHydrated = useDataStore((state) => state.hasHydrated)
  const servers = useDataStore((state) => state.servers)

  useEffect(() => {
    if (!hasHydrated) return

    let cancelled = false
    let polling = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    let dueAt = 0

    const schedule = (delay: number) => {
      if (timeout) clearTimeout(timeout)
      dueAt = Date.now() + delay
      timeout = setTimeout(() => void poll(), delay)
    }

    const poll = async () => {
      if (timeout) clearTimeout(timeout)
      timeout = undefined
      if (cancelled || polling || AppState.currentState !== "active") return

      polling = true
      const outcome = await refreshDeploymentsAndNotify().catch((error: unknown): DeploymentPollOutcome => ({
        errors: [error],
        failedAll: true,
      }))
      polling = false

      const { failed, retryAfterMs } = deploymentPollBackoff(outcome)
      pollBackoff.failureCount = failed ? pollBackoff.failureCount + 1 : 0
      pollBackoff.retryAfterMs = failed ? retryAfterMs : null

      const { deployments, watchedDeploymentIds } = useDeploymentStore.getState()
      const delay = nextDeploymentPollDelay({
        isUrgent: needsFastDeploymentPolling(deployments, watchedDeploymentIds),
        failureCount: pollBackoff.failureCount,
        retryAfterMs: pollBackoff.retryAfterMs,
      })
      pollBackoff.blockedUntil = failed ? Date.now() + delay : 0

      // a backgrounded app resumes from the app state listener instead
      if (!cancelled && AppState.currentState === "active") schedule(delay)
    }

    /** poll now unless a backoff is still running */
    const resume = () => {
      const wait = pollBackoff.blockedUntil - Date.now()
      if (wait > 0) schedule(wait)
      else void poll()
    }

    resume()

    const appStateSubscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "background" && timeout) {
        clearTimeout(timeout)
        timeout = undefined
      } else if (nextState === "active" && !timeout) {
        resume()
      }
    })

    // a new live or watched deployment switches an idle schedule to the fast one
    const unsubscribe = useDeploymentStore.subscribe((state, previous) => {
      if (!timeout || polling || pollBackoff.blockedUntil > Date.now()) return
      if (dueAt - Date.now() <= ACTIVE_POLL_INTERVAL_MS) return
      if (needsFastDeploymentPolling(previous.deployments, previous.watchedDeploymentIds)) return
      if (needsFastDeploymentPolling(state.deployments, state.watchedDeploymentIds)) {
        schedule(ACTIVE_POLL_INTERVAL_MS)
      }
    })

    return () => {
      cancelled = true
      if (timeout) clearTimeout(timeout)
      appStateSubscription.remove()
      unsubscribe()
    }
  }, [hasHydrated, servers])
}
