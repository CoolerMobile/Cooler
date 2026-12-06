import type { BridgeEventSeverity } from "@/lib/cooler-cloud/bridge"
import type { NativeIconName } from "@/components/native/icons"
import { STATUS_COLORS } from "@/lib/theme"
import { HealthStatus } from "@/lib/types/coolify"
import type { DeploymentStatus } from "@/lib/types/deployment"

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

/**
 * native icon and color tone for each notification severity, info uses the accent
 */
export const SEVERITY_PRESENTATION: Record<BridgeEventSeverity, { icon: NativeIconName; tone?: StatusTone }> =
  {
    info: { icon: "info" },
    success: { icon: "healthy", tone: "success" },
    warning: { icon: "degraded", tone: "warning" },
    error: { icon: "failed", tone: "danger" },
  }

/**
 * native icon and color tone for each deployment status, running uses the accent
 */
export const DEPLOYMENT_STATUS_PRESENTATION: Record<
  DeploymentStatus,
  { icon: NativeIconName; tone?: StatusTone }
> = {
  queued: { icon: "queued", tone: "warning" },
  running: { icon: "running" },
  success: { icon: "healthy", tone: "success" },
  failed: { icon: "failed", tone: "danger" },
  cancelled: { icon: "failed", tone: "neutral" },
}
