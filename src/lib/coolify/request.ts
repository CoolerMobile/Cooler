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
 * @param options abort signal and timeout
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

  return ofetch<T>(`${server.endpoint}/${API_PREFIX}/${path}`, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${server.token}`,
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
    retry: 0,
    signal,
    timeout: timeoutMs,
  })
}
