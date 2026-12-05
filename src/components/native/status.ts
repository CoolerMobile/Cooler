import type { NativeIconName } from "@/components/native/icons"
import { STATUS_COLORS } from "@/lib/theme"
import { HealthStatus } from "@/lib/types/coolify"

type StatusTone = keyof (typeof STATUS_COLORS)["light"]

/**
 * native icon and color tone for each health status
 */
export const HEALTH_PRESENTATION: Record<HealthStatus, { icon: NativeIconName; tone: StatusTone }> = {
  [HealthStatus.HEALTHY]: { icon: "healthy", tone: "success" },
  [HealthStatus.DEGRADED]: { icon: "degraded", tone: "warning" },
  [HealthStatus.UNHEALTHY]: { icon: "unhealthy", tone: "danger" },
  [HealthStatus.UNKNOWN]: { icon: "unknown", tone: "neutral" },
}
