import type { DeploymentStatus } from "@/lib/types/deployment"

export const STATUS_LABELS: Record<DeploymentStatus, string> = {
  queued: "Queued",
  running: "Deploying",
  success: "Success",
  failed: "Failed",
  cancelled: "Cancelled",
}
