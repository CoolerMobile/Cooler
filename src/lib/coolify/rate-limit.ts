/**
 * read how long coolify wants clients to wait from its rate limit headers
 *
 * @param headers response headers
 * @param now current time in ms
 *
 * @returns delay in ms or null when the headers do not say
 */
export const retryAfterMs = (headers: Headers, now = Date.now()): number | null => {
  const retryAfter = headers.get("retry-after")
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000

    const retryAt = Date.parse(retryAfter)
    if (Number.isFinite(retryAt)) return Math.max(0, retryAt - now)
  }

  const resetAtSeconds = Number(headers.get("x-ratelimit-reset"))
  return Number.isFinite(resetAtSeconds) && resetAtSeconds > 0
    ? Math.max(0, resetAtSeconds * 1_000 - now)
    : null
}
