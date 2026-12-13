import { NativeForm } from "@/components/native/form"
import { useNotifications } from "@/lib/hooks/notifications"
import { testSentryConnection } from "@/lib/sentry-test"
import * as Sentry from "@sentry/react-native"
import { useState } from "react"
import { Alert } from "react-native"

const errorMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback)

type DebugNotificationSheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * debug sheet exercising the expo remote notification pipeline
 */
export const DebugNotificationSheet = ({ open, onOpenChange }: DebugNotificationSheetProps) => {
  const { getExpoPushToken, scheduleExpoPushToSelf } = useNotifications()

  // flow selection
  const [flow, setFlow] = useState<"expo" | "token" | null>(null)
  const [busy, setBusy] = useState(false)

  // full-expo-flow options (time selector is optional)
  const [schedule, setSchedule] = useState(false)
  const [fireDate, setFireDate] = useState(() => new Date())

  // print-token flow
  const [token, setToken] = useState<string | null>(null)

  const resetState = () => {
    setFlow(null)
    setBusy(false)
    setSchedule(false)
    setFireDate(new Date())
    setToken(null)
  }

  const close = () => {
    onOpenChange(false)
    resetState()
  }

  // option 1: full Expo flow - deliver a remote push to this device
  const sendExpoNotification = async () => {
    try {
      setBusy(true)
      const target = schedule ? fireDate : null
      const { scheduledFor } = await scheduleExpoPushToSelf(
        {
          title: "Debug",
          body: target
            ? `Scheduled for: ${target.toLocaleString()}`
            : `Triggered at: ${new Date().toLocaleString()}`,
        },
        target
      )
      close()
      Alert.alert(
        scheduledFor ? "Notification scheduled" : "Notification sent",
        scheduledFor
          ? `Expo will deliver it around ${scheduledFor.toLocaleString()}. Keep the app running until then.`
          : "Expo is delivering the remote notification now."
      )
    } catch (error) {
      Alert.alert(
        "Notification failed",
        errorMessage(error, "The remote notification could not be sent through Expo.")
      )
    } finally {
      setBusy(false)
    }
  }

  // option 2: print the device's Expo push token for off-app API testing
  const printToken = async () => {
    try {
      setBusy(true)
      setFlow("token")
      const value = await getExpoPushToken()
      // printed to the console so it can be copied for off-app push testing
      console.log("[debug] Expo push token:", value)
      setToken(value)
    } catch (error) {
      close()
      Alert.alert("Token unavailable", errorMessage(error, "The Expo push token could not be obtained."))
    } finally {
      setBusy(false)
    }
  }

  return (
    <NativeForm.Sheet
      title={
        flow === "expo" ? "Remote Notification" : flow === "token" ? "Expo Push Token" : "Debug Notification"
      }
      open={open}
      onDismiss={close}
      fraction={0.5}>
      {/* flow selection */}
      {flow === null ? (
        <NativeForm.Section footer="Remote delivery runs through Expo. Printing the token lets you push to this device from your own API.">
          <NativeForm.Button
            icon="send"
            title="Emulate Remote Notification"
            onPress={() => setFlow("expo")}
          />
          <NativeForm.Button icon="key" title="Print Expo Push Token" onPress={() => void printToken()} />
        </NativeForm.Section>
      ) : null}

      {/* option 1: full expo flow with an optional time selector */}
      {flow === "expo" ? (
        <>
          <NativeForm.Section
            footer={
              schedule
                ? "If the chosen time has already passed, it is sent immediately."
                : "Sends a push to this device through Expo, emulating a real remote notification."
            }>
            <NativeForm.Toggle
              icon="duration"
              title="Schedule"
              value={schedule}
              onValueChange={setSchedule}
            />
            {schedule ? (
              <NativeForm.Time
                icon="started"
                title="Delivery Time"
                value={fireDate}
                onValueChange={setFireDate}
              />
            ) : null}
          </NativeForm.Section>

          <NativeForm.Section>
            <NativeForm.Button
              icon="send"
              title={busy ? "Sending…" : schedule ? "Schedule Notification" : "Send Notification"}
              onPress={() => void sendExpoNotification()}
              disabled={busy}
            />
            <NativeForm.Button title="Back" onPress={() => setFlow(null)} disabled={busy} />
          </NativeForm.Section>
        </>
      ) : null}

      {/* option 2: printed token */}
      {flow === "token" ? (
        busy || !token ? (
          <NativeForm.Loading title="Requesting token…" />
        ) : (
          <>
            <NativeForm.Section footer="Also printed to the console.">
              <NativeForm.Row icon="key" title="Token" subtitle={token} />
            </NativeForm.Section>
            <NativeForm.Section>
              <NativeForm.Button title="Done" onPress={close} />
            </NativeForm.Section>
          </>
        )
      ) : null}
    </NativeForm.Sheet>
  )
}

/**
 * debug prompt sending a handled exception through the real sentry transport
 */
export const confirmTestException = () => {
  Alert.alert("Trigger Test Exception", "Send a handled test exception to GlitchTip?", [
    {
      style: "destructive",
      text: "Send Exception",
      onPress: async () => {
        try {
          const eventId = await testSentryConnection(Sentry)
          Alert.alert("Test exception sent", `Event ID: ${eventId}`)
        } catch (error) {
          Alert.alert("Exception failed", errorMessage(error, "The test exception could not be sent."))
        }
      },
    },
    {
      text: "Cancel",
    },
  ])
}
