import type { ServerData } from "@/lib/hooks/servers/connection"
import { demoCoolifyRequest, isDemoServer } from "@/lib/demo/runtime"
import { ofetch } from "ofetch"

const API_PREFIX = "api/v1"
const DEFAULT_TIMEOUT_MS = 15_000

/**
 * send a request to a coolify connection's api
 *
 * demo connections are answered in memory and never reach the network
 *
 * @param server saved coolify connection
 * @param path path below /api/v1, with any query
 * @param options abort signal and deadline, the deadline applies with or without a signal
 *
 * @returns the response body
 */
export const coolifyGet = async <T>(
  server: ServerData,
  path: string,
  {
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  }: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<T> => {
  if (isDemoServer(server)) return demoCoolifyRequest<T>(server, path, { signal })

  // ofetch skips its own timeout when a signal is passed, so the deadline is enforced here
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  const forwardAbort = () => deadline.abort()
  if (signal?.aborted) deadline.abort()
  else signal?.addEventListener("abort", forwardAbort, { once: true })

  try {
    return await ofetch<T>(`${server.endpoint}/${API_PREFIX}/${path}`, {
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${server.token}`,
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
      },
      retry: 0,
      signal: deadline.signal,
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", forwardAbort)
  }
}
