import { ConnectionSheet } from "@/components/custom/ssh/connection-sheet"
import { KeyBar, type Modifier } from "@/components/custom/ssh/key-bar"
import { TerminalView, type TerminalViewHandle } from "@/components/custom/ssh/terminal"
import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { toolbarIcon } from "@/components/native/icons"
import { useNativeSurfaces } from "@/components/native/surfaces"
import { useKeyboardOverlap } from "@/lib/hooks/keyboard"
import { useScreenOptions } from "@/lib/hooks/screen-options"
import { useSshAccess } from "@/lib/hooks/servers/ssh"
import { useSshShell } from "@/lib/hooks/servers/ssh-shell"
import type { SshCredentialInput, SshSettingsInput } from "@/lib/ssh/credentials"
import { sanitizePaste, withModifiers } from "@/lib/ssh/terminal"
import { isAppleDevice } from "@/lib/utils"
import * as Clipboard from "expo-clipboard"
import { Stack, useLocalSearchParams } from "expo-router"
import { useHeaderHeight } from "expo-router/react-navigation"
import { useCallback, useRef, useState, type ReactNode } from "react"
import { ActivityIndicator, Alert, Button, Text, View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"

const NO_MODIFIERS: Record<Modifier, boolean> = { ctrl: false, alt: false }

/** control keys offered in the tools menu, by what they do in a shell */
const CONTROL_KEYS = [
  { label: "Ctrl+C, Interrupt", data: "\x03" },
  { label: "Ctrl+D, End of Input", data: "\x04" },
  { label: "Ctrl+Z, Suspend", data: "\x1a" },
  { label: "Ctrl+L, Clear Screen", data: "\x0c" },
  { label: "Ctrl+R, Search History", data: "\x12" },
  { label: "Ctrl+A, Line Start", data: "\x01" },
  { label: "Ctrl+E, Line End", data: "\x05" },
  { label: "Ctrl+U, Clear Line", data: "\x15" },
  { label: "Ctrl+W, Delete Word", data: "\x17" },
] as const

/** symbols that are slow to reach on a phone keyboard */
const SYMBOLS = ["|", "/", "\\", "~", "`", "-", "_", "*", "&", "$", ">", "<"] as const

/**
 * ssh connection screen
 *
 * route params: `instanceId`, the coolify server to connect to
 */
export default function ServerSSH() {
  // instance
  const { instanceId } = useLocalSearchParams<{ instanceId: string }>()

  // screen options
  const { options } = useScreenOptions()
  const headerHeight = useHeaderHeight()
  const insets = useSafeAreaInsets()
  const keyboardOverlap = useKeyboardOverlap()
  // how far the key bar rises over the terminal while the keyboard is open
  const keyboardLift = Math.max(0, keyboardOverlap - insets.bottom)
  const surfaces = useNativeSurfaces()

  // sheets
  const [infoOpen, setInfoOpen] = useState(false)
  const [connectionOpen, setConnectionOpen] = useState(false)

  // ssh
  const access = useSshAccess(instanceId)
  const [size, setSize] = useState<{ cols: number; rows: number } | null>(null)
  const shell = useSshShell(access.isConfigured ? instanceId : undefined, size)
  const hostKeyChanged = shell.error?.code === "ERR_SSH_HOST_KEY_MISMATCH"
  // a key of another type is a different key, but not necessarily a rebuilt server
  const pinnedType = access.credential?.hostKey?.algorithm
  const keyTypeChanged =
    hostKeyChanged &&
    !!shell.error?.algorithm &&
    !!pinnedType &&
    pinnedType !== "unknown" &&
    shell.error.algorithm !== pinnedType

  // input
  const terminalRef = useRef<TerminalViewHandle>(null)
  const [keyboardVisible, setKeyboardVisible] = useState(false)
  const [modifiers, setModifiers] = useState(NO_MODIFIERS)

  /** send input, applying and then clearing sticky modifiers */
  // read through a ref, so send keeps one identity and memoized children do not redraw on input
  const modifiersRef = useRef(modifiers)
  modifiersRef.current = modifiers
  const { write } = shell
  const send = useCallback(
    (data: string) => {
      const active = modifiersRef.current
      write(withModifiers(data, active))
      if (active.ctrl || active.alt) setModifiers(NO_MODIFIERS)
    },
    [write]
  )

  /** paste the clipboard, bracketed when the shell asked for it */
  const copyOutput = () => void Clipboard.setStringAsync(shell.getText())

  const paste = async () => {
    // escapes are dropped, a copied `\x1b[201~` would end the paste early and run what follows
    const text = sanitizePaste(await Clipboard.getStringAsync())
    if (!text) return
    shell.write(shell.bracketedPaste() ? `\x1b[200~${text}\x1b[201~` : text)
  }

  /** save connection settings, then connect with them */
  const saveConnection = async (settings: SshSettingsInput): Promise<boolean> => {
    const saved = await access.updateSettings(settings)
    if (!saved) return false
    void shell.connect()
    return true
  }

  const confirmRemove = () =>
    Alert.alert(
      "Remove SSH Access?",
      "The key and connection settings for this server are deleted from this device.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => {
            setConnectionOpen(false)
            shell.disconnect()
            void access.remove()
          },
        },
      ]
    )

  const shellOpen = shell.status === "connected" || shell.status === "connecting"

  const trustNewKey = async () => {
    if (!shell.error?.fingerprint) return
    // the presented key's own type, a rebuilt server may have switched types
    // bound to the settings that saw the key, a change since then needs a fresh check
    const trusted = await access.trustHostKey(
      {
        fingerprint: shell.error.fingerprint,
        algorithm: shell.error.algorithm ?? "unknown",
      },
      shell.errorCredential ?? undefined
    )
    if (trusted) void shell.connect()
  }

  /** save a credential entered by hand, the shell connects once it is configured */
  const setUpManually = async (
    input: Omit<SshCredentialInput, "instanceId">
  ): Promise<boolean> => (await access.save(input)) !== null

  // screen
  return (
    <>
      <Stack.Screen
        options={options({
          title: "SSH Access",
          headerTransparent: isAppleDevice(),
          headerBackButtonDisplayMode: "minimal",
        })}
      />
      <Stack.Toolbar placement="right">
        {access.isConfigured ? (
          <Stack.Toolbar.Menu icon={toolbarIcon("more")} accessibilityLabel="Tools">
            <Stack.Toolbar.Menu title="Keys" icon={toolbarIcon("key")}>
              {CONTROL_KEYS.map(({ label, data }) => (
                <Stack.Toolbar.MenuAction
                  key={label}
                  disabled={shell.status !== "connected"}
                  onPress={() => shell.write(data)}>
                  {label}
                </Stack.Toolbar.MenuAction>
              ))}
            </Stack.Toolbar.Menu>
            <Stack.Toolbar.Menu title="Symbols" icon={toolbarIcon("commit")}>
              {SYMBOLS.map((symbol) => (
                <Stack.Toolbar.MenuAction
                  key={symbol}
                  disabled={shell.status !== "connected"}
                  onPress={() => send(symbol)}>
                  {symbol}
                </Stack.Toolbar.MenuAction>
              ))}
            </Stack.Toolbar.Menu>
            <Stack.Toolbar.MenuAction
              icon={toolbarIcon("key")}
              isOn={modifiers.alt}
              disabled={shell.status !== "connected"}
              onPress={() =>
                setModifiers((current) => ({ ...current, alt: !current.alt }))
              }>
              Alt for Next Key
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.MenuAction
              icon={toolbarIcon("copy")}
              disabled={shell.status !== "connected"}
              onPress={() => void paste()}>
              Paste
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.MenuAction
              icon={toolbarIcon("copy")}
              onPress={() => terminalRef.current?.selectAll()}>
              Select All
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.MenuAction icon={toolbarIcon("copy")} onPress={copyOutput}>
              Copy All Output
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.MenuAction
              icon={toolbarIcon("edit")}
              onPress={() => setConnectionOpen(true)}>
              Connection Settings
            </Stack.Toolbar.MenuAction>
            {shellOpen ? (
              <Stack.Toolbar.MenuAction
                icon={toolbarIcon("stop")}
                destructive
                onPress={shell.disconnect}>
                Disconnect
              </Stack.Toolbar.MenuAction>
            ) : (
              <Stack.Toolbar.MenuAction
                icon={toolbarIcon("refresh")}
                onPress={() => void shell.connect()}>
                Reconnect
              </Stack.Toolbar.MenuAction>
            )}
          </Stack.Toolbar.Menu>
        ) : null}
        <Stack.Toolbar.Button
          icon={toolbarIcon("info")}
          accessibilityLabel="SSH Access"
          onPress={() => setInfoOpen(true)}
        />
      </Stack.Toolbar>

      <View
        style={{
          flex: 1,
          gap: 10,
          backgroundColor: surfaces.background,
          paddingTop: (isAppleDevice() ? headerHeight : 0) + 12,
          // the keyboard never resizes the screen, the key bar lifts over the terminal instead
          paddingBottom: insets.bottom + 10,
          paddingHorizontal: 16,
        }}>
        {!instanceId ? (
          <Notice
            title="No Server Selected"
            description="Open SSH Access from a server's details."
          />
        ) : !access.isAvailable ? (
          <Notice
            title="SSH Unavailable"
            description="SSH needs a development or store build of Cooler."
          />
        ) : access.isLoading ? (
          <Notice>
            <ActivityIndicator />
          </Notice>
        ) : access.loadFailed ? (
          <Notice
            title="SSH Settings Unavailable"
            description="Your saved SSH settings couldn't be read from this device's keychain.">
            <Button title="Try Again" onPress={access.retryLoading} />
          </Notice>
        ) : !access.isConfigured ? (
          <Notice
            title="Set Up SSH"
            description="Import this server's address and SSH key from Coolify, which needs an API token with read:sensitive permission, or enter them yourself."
            error={connectionOpen ? undefined : access.error?.message}>
            <Button
              title={access.isBusy ? "Importing..." : "Import from Coolify"}
              disabled={access.isBusy}
              onPress={() => void access.importFromCoolify()}
            />
            <Button
              title="Enter Manually"
              disabled={access.isBusy}
              onPress={() => setConnectionOpen(true)}
            />
          </Notice>
        ) : hostKeyChanged ? (
          <Notice
            title="Host Key Changed"
            description={
              keyTypeChanged
                ? `The server presented a ${shell.error?.algorithm} key (${shell.error?.fingerprint ?? "unknown"}), but the trusted one is ${access.credential?.hostKey?.algorithm}. Servers often have several key types, so this can happen after a server added one or when the key was first trusted on another device. Only trust it if you recognize it.`
                : `The server presented a different key (${shell.error?.fingerprint ?? "unknown"}). Only trust it if you rebuilt or reinstalled this server.`
            }
            error={access.error?.message}>
            <Button
              title={access.isBusy ? "Checking..." : "Trust New Key"}
              disabled={access.isBusy}
              onPress={() => void trustNewKey()}
            />
            {/* a key seen under settings that changed since must be checked again */}
            <Button
              title="Connect Again"
              disabled={access.isBusy}
              onPress={() => void shell.connect()}
            />
          </Notice>
        ) : (
          <>
            <TerminalView
              ref={terminalRef}
              source={shell.source}
              onResize={setSize}
              onInput={send}
              onFocusChange={setKeyboardVisible}
              obscuredHeight={keyboardLift}
            />
            <View
              style={{
                transform: [{ translateY: -keyboardLift }],
                // hides terminal rows that pan behind the lifted keys
                backgroundColor: surfaces.background,
                marginHorizontal: -16,
                paddingHorizontal: 16,
                paddingVertical: keyboardLift > 0 ? 8 : 0,
                marginVertical: keyboardLift > 0 ? -8 : 0,
              }}>
              <KeyBar
                modifiers={modifiers}
                onToggleModifier={(modifier) =>
                  setModifiers((current) => ({
                    ...current,
                    [modifier]: !current[modifier],
                  }))
                }
                onKey={send}
                applicationCursorKeys={shell.applicationCursorKeys}
                keyboardVisible={keyboardVisible}
                onToggleKeyboard={() =>
                  keyboardVisible
                    ? terminalRef.current?.blur()
                    : terminalRef.current?.focus()
                }
                onReconnect={
                  shell.status === "closed" || shell.status === "error"
                    ? () => void shell.connect()
                    : undefined
                }
              />
            </View>
          </>
        )}
      </View>

      <ConnectionSheet
        open={connectionOpen}
        onDismiss={() => setConnectionOpen(false)}
        credential={access.credential}
        busy={access.isBusy}
        error={access.error?.message}
        onSave={saveConnection}
        onSetup={setUpManually}
        onRemove={confirmRemove}
      />

      <NativeForm.Sheet
        title="SSH Access"
        open={infoOpen}
        onDismiss={() => setInfoOpen(false)}>
        <NativeForm.Section title="How it works">
          <NativeForm.Row
            icon="cloud"
            subtitle="Credentials are imported from your Server."
          />
          <NativeForm.Row icon="locked" subtitle="Keys are kept on-device, encrypted." />
          <NativeForm.Row
            icon="hideSensitive"
            subtitle="Your data never passes through CoolerCloud."
          />
          <NativeForm.Row
            icon="trash"
            subtitle="Your credentials are deleted if you remove the Server."
          />
        </NativeForm.Section>
      </NativeForm.Sheet>
    </>
  )
}

/**
 * centered message shown instead of the terminal
 *
 * @param title headline
 * @param description explanation
 * @param error last failure, if any
 * @param children action, such as a button
 */
function Notice({
  title,
  description,
  error,
  children,
}: {
  title?: string
  description?: string
  error?: string
  children?: ReactNode
}) {
  const surfaces = useNativeSurfaces()
  const statusColors = useStatusColors()

  return (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        padding: 24,
        borderRadius: 26,
        backgroundColor: surfaces.card,
      }}>
      {title && (
        <Text style={{ fontSize: 17, fontWeight: "600", color: surfaces.text }}>
          {title}
        </Text>
      )}
      {description && (
        <Text
          style={{ textAlign: "center", fontSize: 13, color: surfaces.secondaryText }}>
          {description}
        </Text>
      )}
      {error && (
        <Text style={{ textAlign: "center", fontSize: 13, color: statusColors.danger }}>
          {error}
        </Text>
      )}
      {children}
    </View>
  )
}
