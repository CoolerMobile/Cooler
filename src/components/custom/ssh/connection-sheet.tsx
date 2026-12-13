import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import { cloudflareHostname } from "@/lib/ssh/address"
import type { SshCredentialInput, SshSettingsInput } from "@/lib/ssh/credentials"
import type { SshCredential } from "@/lib/types/ssh"
import * as Clipboard from "expo-clipboard"
import { useEffect, useRef, useState } from "react"

type ProxyType = "none" | "cloudflare"

type ConnectionSheetProps = {
  open: boolean
  onDismiss: () => void
  credential: SshCredential | null
  busy: boolean
  /** last failure of a save, shown below the form */
  error?: string
  /** saves the settings, resolves true when they were stored */
  onSave: (settings: SshSettingsInput) => Promise<boolean>
  /** saves a new credential with its key, used while none is saved */
  onSetup: (input: Omit<SshCredentialInput, "instanceId">) => Promise<boolean>
  onRemove: () => void
}

/**
 * how cooler reaches a server: address, user and an optional proxy
 *
 * a cloudflare proxy replaces `ProxyCommand cloudflared access ssh --hostname`.
 * without a saved credential it sets one up, taking the private key from the
 * clipboard, since a key spans lines a text field would join
 */
export function ConnectionSheet({
  open,
  onDismiss,
  credential,
  busy,
  error,
  onSave,
  onSetup,
  onRemove,
}: ConnectionSheetProps) {
  const statusColors = useStatusColors()
  // set when the sheet opens, a setup whose check failed stays in setup with its key and passphrase
  const [isSetup, setIsSetup] = useState(credential === null)
  const credentialRef = useRef(credential)
  credentialRef.current = credential

  // fields are uncontrolled native inputs, these mirror what was typed
  const [host, setHost] = useState("")
  const [port, setPort] = useState("22")
  const [username, setUsername] = useState("root")
  const [proxyType, setProxyType] = useState<ProxyType>("none")
  const [hostname, setHostname] = useState("")
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  const [privateKey, setPrivateKey] = useState("")
  const [passphrase, setPassphrase] = useState("")
  const [validation, setValidation] = useState<string | null>(null)
  // remounts the uncontrolled fields once the saved values are loaded
  const [revision, setRevision] = useState(0)

  // start from the saved settings, or blank ones, every time the sheet opens
  useEffect(() => {
    if (!open) return
    const credential = credentialRef.current
    setIsSetup(credential === null)
    setHost(credential?.host ?? "")
    setPort(String(credential?.port ?? 22))
    setUsername(credential?.username ?? "root")
    setProxyType(credential?.proxy ? "cloudflare" : "none")
    setHostname(credential?.proxy?.hostname ?? "")
    setClientId(credential?.proxy?.clientId ?? "")
    setClientSecret("")
    setPrivateKey("")
    setPassphrase("")
    setValidation(null)
    setRevision((current) => current + 1)
  }, [open])

  // a saved token secret only carries over to the same tunnel and token id
  const keepsSecret =
    !!credential?.proxy?.hasClientSecret &&
    cloudflareHostname(hostname) === cloudflareHostname(credential.proxy.hostname) &&
    (clientId.trim() || null) === credential.proxy.clientId

  /** take the private key from the clipboard */
  const pasteKey = async () => {
    const text = (await Clipboard.getStringAsync()).trim()
    if (!text.includes("PRIVATE KEY")) {
      setValidation(
        "Copy the full private key, including its BEGIN and END lines, then try again."
      )
      return
    }
    setValidation(null)
    setPrivateKey(text)
    // a key left on the clipboard is readable by other apps and synced to other devices
    void Clipboard.setStringAsync("")
  }

  const save = async () => {
    const parsedPort = Number(port.trim())
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
      setValidation("Enter a port between 1 and 65535.")
      return
    }
    if (proxyType === "cloudflare" && !hostname.trim()) {
      setValidation("Enter the hostname your Cloudflare tunnel routes to SSH.")
      return
    }

    if (isSetup && !privateKey) {
      setValidation("Paste the server's private key first.")
      return
    }

    setValidation(null)
    const settings: SshSettingsInput = {
      host,
      port: parsedPort,
      username,
      proxy:
        proxyType === "cloudflare"
          ? {
              type: "cloudflare",
              hostname,
              clientId,
              // an empty field keeps the saved secret, only for the same tunnel and token
              clientSecret: clientSecret.trim() ? clientSecret : undefined,
            }
          : null,
    }
    const saved = isSetup
      ? await onSetup({ ...settings, privateKey, passphrase: passphrase || null })
      : await onSave(settings)
    if (saved) onDismiss()
  }

  const message = validation ?? error

  return (
    <NativeForm.Sheet
      title={isSetup ? "Set Up SSH" : "Connection"}
      open={open}
      onDismiss={onDismiss}
      fraction={0.85}>
      <NativeForm.Section
        title="Server"
        footer={
          proxyType === "cloudflare"
            ? "With Cloudflare, the address is only shown in the terminal. The tunnel decides where SSH connects."
            : undefined
        }>
        <NativeForm.TextField
          key={`host-${revision}`}
          placeholder="Address, such as 203.0.113.10"
          defaultValue={host}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="next"
          onChangeText={setHost}
        />
        <NativeForm.TextField
          key={`port-${revision}`}
          placeholder="Port, usually 22"
          defaultValue={port}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="next"
          onChangeText={setPort}
        />
        <NativeForm.TextField
          key={`user-${revision}`}
          placeholder="User, such as root"
          defaultValue={username}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="next"
          onChangeText={setUsername}
        />
      </NativeForm.Section>

      <NativeForm.Section
        title="Proxy"
        footer={
          proxyType === "cloudflare"
            ? "Works like ProxyCommand cloudflared access ssh. Hostnames protected by Cloudflare Access need a service token."
            : "Connect through a proxy when the server has no public SSH port."
        }>
        <NativeForm.Picker
          icon="cloud"
          title="Connect Through"
          value={proxyType}
          options={[
            { label: "Direct", value: "none" },
            { label: "Cloudflare Tunnel", value: "cloudflare" },
          ]}
          onValueChange={setProxyType}
        />
        {proxyType === "cloudflare" ? (
          <>
            <NativeForm.TextField
              key={`hostname-${revision}`}
              placeholder="Hostname, such as ssh.example.com"
              defaultValue={hostname}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="next"
              onChangeText={setHostname}
            />
            <NativeForm.TextField
              key={`client-id-${revision}`}
              placeholder="Service token ID, optional"
              defaultValue={clientId}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="next"
              onChangeText={setClientId}
            />
            <NativeForm.TextField
              key={`client-secret-${revision}`}
              placeholder={
                keepsSecret
                  ? "Service token secret, saved"
                  : "Service token secret, optional"
              }
              defaultValue=""
              autoCapitalize="none"
              autoCorrect={false}
              secure
              returnKeyType="done"
              onChangeText={setClientSecret}
            />
          </>
        ) : null}
      </NativeForm.Section>

      {isSetup ? (
        <NativeForm.Section
          title="Key"
          footer="Copy the private key that can log in to this server, then paste it here. It's stored encrypted on this device.">
          <NativeForm.Button
            icon="key"
            title={privateKey ? "Private Key Pasted" : "Paste Private Key"}
            disabled={busy}
            onPress={() => void pasteKey()}
          />
          <NativeForm.TextField
            key={`passphrase-${revision}`}
            placeholder="Key passphrase, optional"
            defaultValue=""
            autoCapitalize="none"
            autoCorrect={false}
            secure
            returnKeyType="done"
            onChangeText={setPassphrase}
          />
        </NativeForm.Section>
      ) : null}

      <NativeForm.Section>
        {message ? (
          <NativeForm.Row
            icon="failed"
            iconColor={statusColors.danger}
            subtitle={message}
          />
        ) : null}
        <NativeForm.Button
          icon="healthy"
          title={busy ? "Saving..." : isSetup ? "Save and Connect" : "Save and Reconnect"}
          disabled={busy}
          onPress={() => void save()}
        />
        {isSetup ? null : (
          <NativeForm.Button
            icon="trash"
            title="Remove SSH Access"
            role="destructive"
            disabled={busy}
            onPress={onRemove}
          />
        )}
      </NativeForm.Section>
    </NativeForm.Sheet>
  )
}
