import { NativeForm } from "@/components/native/form"
import { codeFromScan, isPairLink } from "@/lib/cooler-cloud/session-utils"
import { isDemoToken } from "@/lib/demo/fixtures"
import { useAccount } from "@/lib/hooks/account/session"
import { useAccountStore } from "@/lib/stores/account"
import type { BridgeLink } from "@/lib/types/account"
import { CameraView, useCameraPermissions } from "expo-camera"
import { useEffect, useRef, useState } from "react"
import { Alert, Platform } from "react-native"

type CoolerCloudSheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const errorMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback)

/**
 * coolercloud sign in sheet
 *
 * offers the browser oauth flow with manual code entry and qr scanning as
 * alternatives, or the signed in account with its paired bridges, pairing,
 * unpairing, sign out and account deletion
 *
 * the qr scanner renders inline inside this native sheet, hosted in a form
 * row, rather than in a separate react-native modal: stacking an rn modal on
 * top of the native sheet silently fails to present on ios and leaves a
 * touch-blocking layer behind once dismissed
 */
export const CoolerCloudSheet = ({ open, onOpenChange }: CoolerCloudSheetProps) => {
  const {
    signInWithBrowser,
    completeSignInWithCode,
    signOut,
    deleteAccount,
    completePairingFromLink,
    unpairBridge,
    refreshBridges,
  } = useAccount()
  const session = useAccountStore((state) => state.session)
  const bridges = useAccountStore((state) => state.bridges)
  const token = session?.token

  // pick up bridges paired or unlinked elsewhere whenever the sheet opens
  useEffect(() => {
    if (!open || !token) return
    refreshBridges().catch((error) => console.error("[account] bridge refresh failed:", error))
  }, [open, token, refreshBridges])

  const [permission, requestPermission] = useCameraPermissions()

  const [busy, setBusy] = useState(false)
  // mirrors busy so every action checks ownership when it runs, not when it rendered,
  // which keeps a double submit or a stale confirmation from starting a second action
  const busyRef = useRef(false)
  const updateBusy = (value: boolean) => {
    busyRef.current = value
    setBusy(value)
  }
  const [codeValue, setCodeValue] = useState("")
  const [fieldKey, setFieldKey] = useState(0)
  const canSubmitCode = !busy && codeValue.trim().length > 0
  const [scannerOpen, setScannerOpen] = useState(false)
  // a ref, not state, so the camera's rapid repeat callbacks see it flip at once
  const scanHandled = useRef(false)
  // what the scanner is scanning for: a sign in code or a bridge pairing link
  const [scanMode, setScanMode] = useState<"signin" | "pair">("signin")

  const close = () => {
    onOpenChange(false)
    setCodeValue("")
    setFieldKey((current) => current + 1)
    setScannerOpen(false)
  }

  const runSignIn = async (action: () => Promise<unknown>) => {
    if (busyRef.current) return
    try {
      updateBusy(true)
      await action()
      close()
    } catch (error) {
      Alert.alert("Sign in failed", errorMessage(error, "Could not sign in to CoolerCloud."))
    } finally {
      updateBusy(false)
    }
  }

  const runPairing = async (scanned: string) => {
    if (busyRef.current) return
    try {
      updateBusy(true)
      const link = await completePairingFromLink(scanned)
      close()
      Alert.alert("Bridge paired", `${link.name} is linked, and this device will receive its notifications.`)
    } catch (error) {
      Alert.alert("Pairing failed", errorMessage(error, "Could not pair the bridge."))
    } finally {
      updateBusy(false)
    }
  }

  const runUnpair = async (link: BridgeLink) => {
    // pairing or sign out may have started while the confirmation was open
    if (busyRef.current) return
    try {
      updateBusy(true)
      await unpairBridge(link)
    } catch (error) {
      Alert.alert("Unpair failed", errorMessage(error, "Could not unpair the bridge."))
    } finally {
      updateBusy(false)
    }
  }

  const confirmUnpair = (link: BridgeLink) => {
    if (busyRef.current) return
    Alert.alert(
      "Unpair bridge",
      `${link.name} will stop sending notifications to this device and leave your account.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Unpair", style: "destructive", onPress: () => void runUnpair(link) },
      ]
    )
  }

  const openScanner = async (mode: "signin" | "pair" = "signin") => {
    if (busy) return

    let granted = permission?.granted ?? false
    if (!granted) {
      const result = await requestPermission()
      granted = result.granted
    }

    if (!granted) {
      Alert.alert(
        "Camera access needed",
        mode === "pair"
          ? "Enable camera access in Settings to scan a bridge pairing code."
          : "Enable camera access in Settings to scan your CoolerCloud sign in code."
      )
      return
    }

    setScanMode(mode)
    scanHandled.current = false
    setScannerOpen(true)
  }

  const handleScan = (scanned: string) => {
    if (scanHandled.current) return
    scanHandled.current = true
    setScannerOpen(false)

    // pairing mode expects a bridge deep link
    if (scanMode === "pair") {
      if (!isPairLink(scanned)) {
        Alert.alert("Invalid code", "That QR code is not a bridge pairing code.")
        return
      }
      void runPairing(scanned)
      return
    }

    const code = codeFromScan(scanned)
    if (!code) {
      Alert.alert("Invalid code", "That QR code did not contain a CoolerCloud sign in code.")
      return
    }
    void runSignIn(() => completeSignInWithCode(code))
  }

  const handleSignOut = async () => {
    if (busyRef.current) return
    try {
      updateBusy(true)
      await signOut()
      close()
    } catch (error) {
      Alert.alert("Sign out failed", errorMessage(error, "Could not sign out of CoolerCloud."))
    } finally {
      updateBusy(false)
    }
  }

  const runDeleteAccount = async () => {
    if (busyRef.current) return
    try {
      updateBusy(true)
      await deleteAccount()
      close()
      Alert.alert("Account deleted", "Your CoolerCloud account and its bridges have been deleted.")
    } catch (error) {
      Alert.alert("Delete failed", errorMessage(error, "Could not delete your CoolerCloud account."))
    } finally {
      updateBusy(false)
    }
  }

  const confirmDeleteAccount = () => {
    Alert.alert(
      "Delete account",
      "Your CoolerCloud account will be permanently deleted. Every paired bridge is unpaired and removed, and any active subscription is cancelled right away. This can't be undone.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: () => void runDeleteAccount() },
      ]
    )
  }

  const scanDescription =
    scanMode === "pair"
      ? "Point your camera at the bridge pairing QR code from CoolerCloud."
      : "Point your camera at the CoolerCloud sign in QR code."

  return (
    <NativeForm.Sheet open={open} onDismiss={close} fraction={0.7}>
      {scannerOpen ? (
        <NativeForm.Section title="Scan QR Code" footer={scanDescription}>
          {/* the camera has no native form counterpart, so it stays react native */}
          <NativeForm.Hosted height={256}>
            <CameraView
              style={{ flex: 1, backgroundColor: "black" }}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => handleScan(data)}
            />
          </NativeForm.Hosted>
          <NativeForm.Button
            icon="dismiss"
            title="Cancel"
            onPress={() => setScannerOpen(false)}
            disabled={busy}
          />
        </NativeForm.Section>
      ) : session ? (
        <>
          <NativeForm.Section
            title="CoolerCloud"
            footer="Your account is linked. Coolify events are delivered to this device as push notifications.">
            <NativeForm.Row
              icon="account"
              title={session.user.name ?? "Signed In"}
              subtitle={session.user.email}
            />
          </NativeForm.Section>

          <NativeForm.Section
            title="Bridges"
            footer={
              bridges.length > 0 && Platform.OS === "ios"
                ? "Swipe a bridge to unpair it from this device."
                : undefined
            }>
            {bridges.length === 0 ? (
              <NativeForm.Row
                icon="server"
                title="No Bridges Paired"
                subtitle="Pair a bridge to receive its notifications."
              />
            ) : (
              bridges.map((link) => (
                <NativeForm.Row
                  key={link.cloudBridgeId}
                  icon="server"
                  title={link.name}
                  subtitle={link.baseUrl}
                  subtitleLines={1}
                  actions={[
                    {
                      title: "Unpair",
                      icon: "unpair",
                      role: "destructive",
                      onPress: () => confirmUnpair(link),
                    },
                  ]}
                />
              ))
            )}
            <NativeForm.Button
              icon="scan"
              title="Pair a Bridge"
              onPress={() => void openScanner("pair")}
              disabled={busy}
            />
          </NativeForm.Section>

          <NativeForm.Section>
            <NativeForm.Button
              icon="signOut"
              title={busy ? "Signing Out…" : "Sign Out"}
              role="destructive"
              onPress={() => void handleSignOut()}
              disabled={busy}
            />
            {/* the demo account is sample data, there is nothing to delete */}
            {isDemoToken(token) ? null : (
              <NativeForm.Button
                icon="trash"
                title="Delete Account"
                role="destructive"
                onPress={confirmDeleteAccount}
                disabled={busy}
              />
            )}
          </NativeForm.Section>
        </>
      ) : (
        <>
          <NativeForm.Section
            title="CoolerCloud"
            footer="Sign in to receive Coolify notifications through CoolerBridge, even when the app is closed.">
            <NativeForm.Button
              icon="cloud"
              title={busy ? "Signing In…" : "Continue with CoolerCloud"}
              onPress={() => void runSignIn(signInWithBrowser)}
              disabled={busy}
            />
            <NativeForm.Button
              icon="scan"
              title="Scan QR Code"
              onPress={() => void openScanner("signin")}
              disabled={busy}
            />
          </NativeForm.Section>

          <NativeForm.Section title="Sign In Code" footer="Paste the code shown by CoolerCloud.">
            {/* remounted on every presentation so a stale code never carries over, seeded with the stored code so it survives the scanner */}
            <NativeForm.TextField
              key={fieldKey}
              defaultValue={codeValue}
              placeholder="Sign in code"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="go"
              onChangeText={setCodeValue}
              onSubmit={(text) => {
                // use the submitted text, the latest edit may not have reached state yet
                setCodeValue(text)
                if (text.trim().length > 0) void runSignIn(() => completeSignInWithCode(text))
              }}
            />
            <NativeForm.Button
              icon="key"
              title="Sign In"
              onPress={() => void runSignIn(() => completeSignInWithCode(codeValue))}
              disabled={!canSubmitCode}
            />
          </NativeForm.Section>
        </>
      )}
    </NativeForm.Sheet>
  )
}
