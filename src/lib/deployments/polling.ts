import { retryAfterMs } from "@/lib/coolify/rate-limit"
import type { Deployment } from "@/lib/types/deployment"

/** cadence while something is deploying or watched */
export const ACTIVE_POLL_INTERVAL_MS = 7_500

/** cadence while nothing needs close tracking */
export const IDLE_POLL_INTERVAL_MS = 60_000

/** longest exponential backoff after failed polls */
export const MAX_POLL_BACKOFF_MS = 10 * 60_000

/** longest retry-after delay that is honored */
export const MAX_POLL_RETRY_AFTER_MS = 60 * 60_000

/** queued or running deployments untouched for this long are treated as stuck */
export const STALE_ACTIVE_DEPLOYMENT_MS = 60 * 60_000

export type DeploymentPollState = {
  /** a deployment is live or watched for a notification */
  isUrgent: boolean
  /** polls in a row that were rate limited or failed entirely */
  failureCount: number
  /** delay coolify asked for on the last rate limited poll */
  retryAfterMs: number | null
}

export type DeploymentPollOutcome = {
  /** errors raised while polling */
  errors: unknown[]
  /** every coolify connection failed */
  failedAll: boolean
}

type HttpLikeError = { status?: unknown; statusCode?: unknown; response?: { headers?: unknown } }

/**
 * whether a deployment is still progressing
 *
 * @param deployment deployment to check
 * @param now current time in ms
 *
 * @returns true when queued or running and recently updated
 */
export const isLiveDeployment = (deployment: Deployment, now = Date.now()): boolean =>
  (deployment.status === "queued" || deployment.status === "running") &&
  now - deployment.updatedAt < STALE_ACTIVE_DEPLOYMENT_MS

/**
 * whether deployments need the fast cadence
 *
 * watched deployments count until they look stuck, unknown ones always count
 *
 * @param deployments known deployments
 * @param watchedDeploymentIds deployments waiting for a completion notification
 * @param now current time in ms
 *
 * @returns true when something is live or watched
 */
export const needsFastDeploymentPolling = (
  deployments: Deployment[],
  watchedDeploymentIds: string[],
  now = Date.now()
): boolean => {
  if (deployments.some((deployment) => isLiveDeployment(deployment, now))) return true
  if (watchedDeploymentIds.length === 0) return false

  const byId = new Map(deployments.map((deployment) => [deployment.id, deployment]))
  return watchedDeploymentIds.some((id) => {
    const deployment = byId.get(id)
    return !deployment || now - deployment.updatedAt < STALE_ACTIVE_DEPLOYMENT_MS
  })
}

/**
 * http status carried by a fetch error
 *
 * @param error thrown value
 *
 * @returns status or null
 */
export const errorStatus = (error: unknown): number | null => {
  if (!error || typeof error !== "object") return null
  const { status, statusCode } = error as HttpLikeError
  if (typeof status === "number") return status
  return typeof statusCode === "number" ? statusCode : null
}

/**
 * retry-after delay carried by a rate limited fetch error
 *
 * @param error thrown value
 * @param now current time in ms
 *
 * @returns delay in ms or null
 */
export const errorRetryAfterMs = (error: unknown, now = Date.now()): number | null => {
  if (errorStatus(error) !== 429) return null
  const headers = (error as HttpLikeError).response?.headers
  return headers instanceof Headers ? retryAfterMs(headers, now) : null
}

/**
 * wait for a required request and its best effort companions to all settle
 *
 * best effort failures fall back and are collected so a late rate limit still
 * reaches the poll outcome even when the required request failed first
 *
 * @param required request whose failure fails the whole load
 * @param optional best effort requests
 * @param fallback value used for a failed best effort request
 * @param failures collects best effort errors
 *
 * @returns required value and best effort values in order
 */
export const settleDeploymentRequests = async <T, U>(
  required: Promise<T>,
  optional: Promise<U>[],
  fallback: U,
  failures: unknown[]
): Promise<[T, U[]]> => {
  const [requiredResult, ...optionalResults] = await Promise.allSettled([required, ...optional])
  const values = optionalResults.map((result) => {
    if (result.status === "fulfilled") return result.value as U
    failures.push(result.reason)
    return fallback
  })

  if (requiredResult.status === "rejected") throw requiredResult.reason
  return [requiredResult.value as T, values]
}

/**
 * decide whether a poll should push the next one back
 *
 * rate limits always count, other errors only when every connection failed
 *
 * @param outcome poll outcome
 * @param now current time in ms
 *
 * @returns whether the poll failed and the longest delay coolify asked for
 */
export const deploymentPollBackoff = (
  { errors, failedAll }: DeploymentPollOutcome,
  now = Date.now()
): { failed: boolean; retryAfterMs: number | null } => {
  const rateLimited = errors.filter((error) => errorStatus(error) === 429)
  const delays = rateLimited
    .map((error) => errorRetryAfterMs(error, now))
    .filter((delay): delay is number => delay !== null)

  return {
    failed: failedAll || rateLimited.length > 0,
    retryAfterMs: delays.length > 0 ? Math.max(...delays) : null,
  }
}

/**
 * delay before the next foreground poll
 *
 * @param state current poll state
 *
 * @returns delay in ms
 */
export const nextDeploymentPollDelay = ({
  isUrgent,
  failureCount,
  retryAfterMs,
}: DeploymentPollState): number => {
  const base = isUrgent ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS
  if (failureCount <= 0) return base

  const backoff = Math.min(MAX_POLL_BACKOFF_MS, ACTIVE_POLL_INTERVAL_MS * 2 ** failureCount)
  const retryAfter = Math.min(MAX_POLL_RETRY_AFTER_MS, Math.max(0, retryAfterMs ?? 0))
  return Math.max(base, backoff, retryAfter)
}
