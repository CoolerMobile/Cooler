import { CoolerCloudSheet } from "@/components/custom/account/cooler-cloud-sheet"
import { confirmTestException, DebugNotificationSheet } from "@/components/custom/settings/debug"
import { SourceCodeSheet } from "@/components/custom/settings/source-code"
import { useAppTheme } from "@/components/custom/theme"
import { NativeForm, type FormPickerOption } from "@/components/native/form"
import { toolbarIcon } from "@/components/native/icons"
import { useDemoMode } from "@/lib/hooks/demo/mode"
import { useBiometrics } from "@/lib/hooks/security/biometrics"
import { useAccountStore } from "@/lib/stores/account"
import { useSettingsStore } from "@/lib/stores/settings"
import type { ColorSchemePreference } from "@/lib/theme"
import type { SettingKey } from "@/lib/types/settings"
import { Stack } from "expo-router"
import { useEffect, useState } from "react"
import { ReactNativeLegal } from "react-native-legal"

type AlertSettingKey = Extract<
  SettingKey,
  "deploymentAlerts" | "backupAlerts" | "scheduledTaskAlerts" | "serverAlerts"
>

const IS_DEV = process.env.NODE_ENV === "development"

const THEME_OPTIONS: FormPickerOption<ColorSchemePreference>[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
]

export default function SettingsScreen() {
  // launch oss licenses list
  const launchNotice = () => {
    ReactNativeLegal.launchLicenseListScreen("OSS Notice")
  }

  // validate biometrics on mount
  const { checkBioSupport, authenticate } = useBiometrics()
  const [bioSupported, setBioSupported] = useState(false)
  useEffect(() => {
    let isMounted = true

    checkBioSupport()
      .then((supported) => {
        if (isMounted) setBioSupported(supported)
      })
      .catch(() => {
        if (isMounted) setBioSupported(false)
      })

    return () => {
      isMounted = false
    }
  }, [checkBioSupport])

  // demo
  const { isDemo, busy: demoBusy, confirmExitDemo } = useDemoMode()

  // settings store
  const settings = useSettingsStore((state) => state.settings)
  const hasHydrated = useSettingsStore((state) => state.hasHydrated)
  const setSetting = useSettingsStore((state) => state.set)
  const getSetting = useSettingsStore((state) => state.get)

  const toggleAlertRule = (key: AlertSettingKey, checked: boolean) => {
    if (!hasHydrated) return
    setSetting(key, checked)
  }

  /**
   * guard a security setting change behind biometrics
   *
   * @param key setting to change
   * @param checked new value
   * @param prompt biometric prompt description
   */
  const toggleSecured = async (
    key: "appLock" | "protectProductionActions" | "hideSensitiveValues",
    checked: boolean,
    prompt: string
  ) => {
    if (!hasHydrated || !bioSupported) return

    const authResult = await authenticate({ promptDescription: prompt })
    if (authResult.success) setSetting(key, checked)
  }

  // sheets states
  const [alertOpen, setAlertOpen] = useState(false)
  const [quietOpen, setQuietOpen] = useState(false)

  // header sheets
  const signedIn = useAccountStore((state) => state.session !== null)
  const [cloudOpen, setCloudOpen] = useState(false)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [debugOpen, setDebugOpen] = useState(false)

  // quiet hours
  const currentQuietFrom = getSetting("quietFrom")
  const currentQuietTo = getSetting("quietTo")

  // theme
  const { colorSchemePreference, setColorScheme } = useAppTheme()

  const securityDisabled = !hasHydrated || !bioSupported

  // ui
  return (
    <>
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button
          icon={toolbarIcon(signedIn ? "cloudLinked" : "cloud")}
          accessibilityLabel="CoolerCloud account"
          onPress={() => setCloudOpen(true)}
        />
      </Stack.Toolbar>
      <Stack.Toolbar placement="right">
        {/* toolbar items are read directly, so dev only items hide rather than sit in a fragment */}
        <Stack.Toolbar.Button
          icon={toolbarIcon("notify")}
          accessibilityLabel="Trigger debug notification"
          hidden={!IS_DEV}
          onPress={() => setDebugOpen(true)}
        />
        <Stack.Toolbar.Button
          icon={toolbarIcon("bug")}
          accessibilityLabel="Trigger test exception"
          hidden={!IS_DEV}
          onPress={confirmTestException}
        />
        <Stack.Toolbar.Button
          icon={toolbarIcon("github")}
          accessibilityLabel="Source code"
          onPress={() => setSourceOpen(true)}
        />
      </Stack.Toolbar>

      <NativeForm>
        {/* demo */}
        {isDemo && (
          <NativeForm.Section title="Demo">
            <NativeForm.Button
              icon="demo"
              title="Exit Demo"
              role="destructive"
              disabled={demoBusy}
              onPress={confirmExitDemo}
            />
          </NativeForm.Section>
        )}

        {/* visuals */}
        <NativeForm.Section title="Visuals">
          <NativeForm.Picker
            icon="theme"
            title="App Theme"
            value={colorSchemePreference}
            options={THEME_OPTIONS}
            onValueChange={(theme) => {
              void setColorScheme(theme).catch(() => undefined)
            }}
          />
        </NativeForm.Section>

        {/* notifications */}
        <NativeForm.Section
          title="Notifications"
          footer="While Cooler is open, notifications appear inside the app instead of as a system banner.">
          <NativeForm.Row
            icon="alerts"
            title="Alert Rules"
            subtitle="When you should be notified"
            onPress={() => setAlertOpen(true)}
          />
          <NativeForm.Row
            icon="quietHours"
            title="Quiet Hours"
            subtitle="When you shouldn't be notified"
            onPress={() => setQuietOpen(true)}
          />
          <NativeForm.Toggle
            icon="delivery"
            title="Keep In-App Alerts"
            subtitle="Also add them to the system list"
            value={settings.listInAppNotifications}
            disabled={!hasHydrated}
            onValueChange={(checked) => {
              if (hasHydrated) setSetting("listInAppNotifications", checked)
            }}
          />
        </NativeForm.Section>

        {/* security */}
        <NativeForm.Section
          title="Security"
          footer={bioSupported ? undefined : "Security options need biometrics to be set up on this device."}>
          <NativeForm.Toggle
            icon="appLock"
            title="App Lock"
            subtitle="Use biometrics to lock the app"
            value={settings.appLock}
            disabled={securityDisabled}
            onValueChange={(checked) =>
              void toggleSecured("appLock", checked, "Confirm App Lock via Biometrics")
            }
          />
          <NativeForm.Toggle
            icon="protectedActions"
            title="Protected Actions"
            subtitle="Prevent unwanted actions"
            value={settings.protectProductionActions}
            disabled={securityDisabled}
            onValueChange={(checked) =>
              void toggleSecured(
                "protectProductionActions",
                checked,
                "Confirm Protected Actions via Biometrics"
              )
            }
          />
          <NativeForm.Toggle
            icon="hideSensitive"
            title="Hide Sensitive Values"
            subtitle="Flip or shake your phone to hide"
            value={settings.hideSensitiveValues}
            disabled={securityDisabled}
            onValueChange={(checked) =>
              void toggleSecured(
                "hideSensitiveValues",
                checked,
                "Confirm Hide Sensitive Values via Biometrics"
              )
            }
          />
        </NativeForm.Section>

        {/* libraries */}
        <NativeForm.Section title="Libraries">
          <NativeForm.Row
            icon="libraries"
            title="Open Source Libraries"
            subtitle="View the OSS libraries we depend on"
            onPress={launchNotice}
          />
        </NativeForm.Section>
      </NativeForm>

      {/* alert rules */}
      <NativeForm.Sheet
        title="Alert Rules"
        open={alertOpen}
        onDismiss={() => setAlertOpen(false)}
        fraction={0.6}>
        <NativeForm.Section footer="Choose which events send you a notification.">
          <NativeForm.Toggle
            icon="deployments"
            title="Deployments"
            subtitle="Notify on any deployment event"
            value={settings.deploymentAlerts}
            disabled={!hasHydrated}
            onValueChange={(checked) => toggleAlertRule("deploymentAlerts", checked)}
          />
          <NativeForm.Toggle
            icon="backups"
            title="Backups"
            subtitle="Notify when database backups finish"
            value={settings.backupAlerts}
            disabled={!hasHydrated}
            onValueChange={(checked) => toggleAlertRule("backupAlerts", checked)}
          />
          <NativeForm.Toggle
            icon="scheduledTasks"
            title="Scheduled Tasks"
            subtitle="Notify when scheduled tasks finish"
            value={settings.scheduledTaskAlerts}
            disabled={!hasHydrated}
            onValueChange={(checked) => toggleAlertRule("scheduledTaskAlerts", checked)}
          />
          <NativeForm.Toggle
            icon="server"
            title="Server Alerts"
            subtitle="Notify about server health and updates"
            value={settings.serverAlerts}
            disabled={!hasHydrated}
            onValueChange={(checked) => toggleAlertRule("serverAlerts", checked)}
          />
        </NativeForm.Section>
      </NativeForm.Sheet>

      {/* quiet hours */}
      <NativeForm.Sheet
        title="Quiet Hours"
        open={quietOpen}
        onDismiss={() => setQuietOpen(false)}
        fraction={0.35}>
        <NativeForm.Section footer="Notifications are silenced between these times. Changes are saved automatically.">
          <NativeForm.Time
            icon="start"
            title="From"
            value={currentQuietFrom}
            onValueChange={(from) => {
              if (from.getTime() !== currentQuietFrom.getTime()) setSetting("quietFrom", from)
            }}
          />
          <NativeForm.Time
            icon="end"
            title="To"
            value={currentQuietTo}
            onValueChange={(to) => {
              if (to.getTime() !== currentQuietTo.getTime()) setSetting("quietTo", to)
            }}
          />
        </NativeForm.Section>
      </NativeForm.Sheet>

      <CoolerCloudSheet open={cloudOpen} onOpenChange={setCloudOpen} />
      <SourceCodeSheet open={sourceOpen} onOpenChange={setSourceOpen} />
      {IS_DEV ? <DebugNotificationSheet open={debugOpen} onOpenChange={setDebugOpen} /> : null}
    </>
  )
}
