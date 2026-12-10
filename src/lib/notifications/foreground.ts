/**
 * notification received while the app is open
 */
export type ForegroundNotification = {
  // archive id, used to open the notification details
  id?: number
  title?: string
  body?: string
  data?: Record<string, unknown>
}

type ForegroundListener = (notification: ForegroundNotification) => void

const listeners = new Set<ForegroundListener>()

/**
 * listen for notifications received while the app is open
 *
 * @param listener called with each notification
 *
 * @returns {() => void} unsubscribe
 */
export const onForegroundNotification = (listener: ForegroundListener) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * whether something can present foreground notifications in the app
 *
 * @returns {boolean} true when a listener is mounted
 */
export const canPresentInApp = () => listeners.size > 0

/**
 * hand a foreground notification to the in-app presenters
 *
 * @param notification notification to present
 *
 * @returns {boolean} true when at least one presenter showed it, so the system banner can be skipped
 */
export const presentInApp = (notification: ForegroundNotification) => {
  let presented = false

  for (const listener of listeners) {
    try {
      listener(notification)
      presented = true
    } catch (error) {
      console.error("[notifications] in-app presenter failed:", error)
    }
  }

  return presented
}
