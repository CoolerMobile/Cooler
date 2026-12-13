import { NativeForm } from "@/components/native/form"
import { useStatusColors } from "@/components/native/host"
import type { SshSettingsInput } from "@/lib/ssh/credentials"
import type { SshCredential } from "@/lib/types/ssh"
import { useEffect, useState } from "react"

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
  onRemove: () => void
}

/**
 * how cooler reaches a server: address, user and an optional proxy
 *
 * a cloudflare proxy replaces `ProxyCommand cloudflared access ssh --hostname`
 */
export function ConnectionSheet({
  open,
  onDismiss,
  credential,
  busy,
  error,
  onSave,
  onRemove,
}: ConnectionSheetProps) {
  const statusColors = useStatusColors()

  // fields are uncontrolled native inputs, these mirror what was typed
  const [host, setHost] = useState("")
  const [port, setPort] = useState("22")
  const [username, setUsername] = useState("root")
  const [proxyType, setProxyType] = useState<ProxyType>("none")
  const [hostname, setHostname] = useState("")
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  const [validation, setValidation] = useState<string | null>(null)
  // remounts the uncontrolled fields once the saved values are loaded
  const [revision, setRevision] = useState(0)

  // start from the saved settings every time the sheet opens
  useEffect(() => {
    if (!open || !credential) return
    setHost(credential.host)
    setPort(String(credential.port))
    setUsername(credential.username)
    setProxyType(credential.proxy ? "cloudflare" : "none")
    setHostname(credential.proxy?.hostname ?? "")
    setClientId(credential.proxy?.clientId ?? "")
    setClientSecret("")
    setValidation(null)
    setRevision((current) => current + 1)
  }, [credential, open])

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

    setValidation(null)
    const saved = await onSave({
      host,
      port: parsedPort,
      username,
      proxy:
        proxyType === "cloudflare"
          ? {
              type: "cloudflare",
              hostname,
              clientId,
              // an empty field keeps the saved secret
              clientSecret: clientSecret.trim() ? clientSecret : undefined,
            }
          : null,
    })
    if (saved) onDismiss()
  }

  const message = validation ?? error

  return (
    <NativeForm.Sheet
      title="Connection"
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
                credential?.proxy?.hasClientSecret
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
          title={busy ? "Saving..." : "Save and Reconnect"}
          disabled={busy}
          onPress={() => void save()}
        />
        <NativeForm.Button
          icon="trash"
          title="Remove SSH Access"
          role="destructive"
          disabled={busy}
          onPress={onRemove}
        />
      </NativeForm.Section>
    </NativeForm.Sheet>
  )
}
