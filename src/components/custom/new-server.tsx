import { NativeForm } from "@/components/native/form"
import { useDemoMode } from "@/lib/hooks/demo/mode"
import { ServerData, useServer } from "@/lib/hooks/servers/connection"
import { useDataStore } from "@/lib/stores/data"
import { Fragment, useEffect, useState } from "react"
import { Alert } from "react-native"

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  server?: ServerData | null
}

/**
 * native sheet for adding a coolify server or editing one
 */
export const NewServerSheet = ({ open, onOpenChange, server }: Props) => {
  // new server data
  const [newServerNickValue, setNewServerNickValue] = useState("")
  const [newServerAddressValue, setNewServerAddressValue] = useState("")
  const [newServerApiKeyValue, setNewServerApiKeyValue] = useState("")
  const canValidateServer = [newServerNickValue, newServerAddressValue, newServerApiKeyValue].every(
    (value) => value.trim().length > 0
  )
  const isEditing = Boolean(server)

  // the fields are uncontrolled, so each presentation gets fresh ones
  //
  // they are seeded from the draft, so fields remounted mid edit, such as
  // after the sheet hid for the app lock, still show what will be validated
  const [formKey, setFormKey] = useState(0)

  const { validate, create, update } = useServer()
  const [validating, setValidating] = useState(false)

  const resetNewServerForm = () => {
    onOpenChange(false)
    setNewServerNickValue("")
    setNewServerAddressValue("")
    setNewServerApiKeyValue("")
  }

  const saveServer = async () => {
    try {
      const details = {
        nickname: newServerNickValue.trim(),
        endpoint: newServerAddressValue.trim(),
        token: newServerApiKeyValue.trim(),
      }
      const saved = server ? await update(server.id, details) : await create(details)

      if (!saved) throw Error(server ? "Server could not be updated" : "Server could not be added")
      resetNewServerForm()
    } catch (error) {
      Alert.alert(
        server ? "Changes Could Not Be Saved" : "Server Could Not Be Added",
        error instanceof Error ? error.message : "Please try again.",
        [
          {
            text: "Go Back",
            style: "cancel",
          },
          {
            text: "Try Again",
            onPress: saveServer,
          },
        ]
      )
    }
  }

  const validateConnection = async () => {
    if (!canValidateServer) return

    setValidating(true)
    try {
      const data = await validate({
        nickname: newServerNickValue.trim(),
        endpoint: newServerAddressValue.trim(),
        token: newServerApiKeyValue.trim(),
      })

      const { health: serverHealth, version } = data
      const allGood = serverHealth === "ok" && Boolean(version)
      Alert.alert(
        `Validation ${allGood ? "Succeeded" : "Failed"}`,
        allGood ? `This server is running Coolify v${version}.` : "Would you like to try again?",
        allGood
          ? [
              {
                text: isEditing ? "Keep Editing" : "Edit Details",
                style: "cancel",
              },
              {
                text: isEditing ? "Save Changes" : "Add Server",
                onPress: saveServer,
              },
            ]
          : [
              {
                text: "Go Back",
                style: "cancel",
              },
              {
                text: "Try Again",
                onPress: validateConnection,
              },
            ]
      )
    } catch (error) {
      Alert.alert(
        "Validation Failed",
        error instanceof Error ? error.message : "Would you like to try again?",
        [
          {
            text: "Go Back",
            style: "cancel",
          },
          {
            text: "Try Again",
            onPress: validateConnection,
          },
        ]
      )
    } finally {
      setValidating(false)
    }
  }

  // demo
  const hasServers = useDataStore((state) => state.servers.length > 0)
  const { isDemo, busy: demoBusy, startDemo } = useDemoMode()
  const canTryDemo = !isEditing && !isDemo && !hasServers

  useEffect(() => {
    if (!open) return

    setFormKey((current) => current + 1)
    setNewServerNickValue(server?.nickname ?? "")
    setNewServerAddressValue(server?.endpoint ?? "")
    setNewServerApiKeyValue(server?.token ?? "")
  }, [open, server])

  const apiKeyScopes: {
    name: string
    description: string
  }[] = [
    {
      name: "Root",
      description: "All Cooler features, including logs and deployment actions",
    },
    {
      name: "Read Sensitive",
      description: "View build and runtime logs (also grants Read)",
    },
    {
      name: "Write",
      description: "Create and update resources",
    },
    {
      name: "Read",
      description: "Monitor servers, applications, databases, and services",
    },
    {
      name: "Deploy",
      description: "Trigger deployments",
    },
  ]

  const showPermissions = () =>
    Alert.alert(
      "API Key Permissions",
      `Only enable the permissions this key needs.\n\n${apiKeyScopes
        .map((scope) => `${scope.name} - ${scope.description}`)
        .join("\n")}`
    )

  // sheet
  return (
    <NativeForm.Sheet
      title={isEditing ? "Edit Server" : "Add a Server"}
      open={open}
      onDismiss={() => onOpenChange(false)}
      fraction={0.75}>
      <Fragment key={formKey}>
        <NativeForm.Section
          footer={
            isEditing
              ? "Update the connection details for this Coolify server."
              : isDemo
                ? "You're in the demo. Exit it in Settings to connect your own Coolify server."
                : "Connect Cooler to an existing Coolify server. HTTPS is added automatically."
          }>
          <NativeForm.TextField
            placeholder="Nickname, such as Production"
            defaultValue={newServerNickValue}
            autoCapitalize="words"
            autoCorrect={false}
            returnKeyType="next"
            onChangeText={setNewServerNickValue}
          />
          <NativeForm.TextField
            placeholder="Server address, such as server.example.com"
            defaultValue={newServerAddressValue}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="next"
            onChangeText={setNewServerAddressValue}
          />
          <NativeForm.TextField
            placeholder="API key"
            defaultValue={newServerApiKeyValue}
            autoCapitalize="none"
            autoCorrect={false}
            secure
            returnKeyType="done"
            onChangeText={setNewServerApiKeyValue}
            onSubmit={() => {
              if (canValidateServer && !validating) void validateConnection()
            }}
          />
        </NativeForm.Section>

        <NativeForm.Section footer="Grant the key only the permissions Cooler needs.">
          <NativeForm.Button
            icon="healthy"
            title={validating ? "Validating…" : isEditing ? "Validate Changes" : "Validate Connection"}
            disabled={!canValidateServer || validating}
            onPress={() => void validateConnection()}
          />
          <NativeForm.Button icon="key" title="API Key Permissions" onPress={showPermissions} />
        </NativeForm.Section>

        {/* demo, only offered before any server is connected */}
        {canTryDemo ? (
          <NativeForm.Section>
            <NativeForm.Button
              icon="demo"
              title="No Server Handy? Try the Demo"
              disabled={demoBusy || validating}
              onPress={() => {
                onOpenChange(false)
                void startDemo()
              }}
            />
          </NativeForm.Section>
        ) : null}
      </Fragment>
    </NativeForm.Sheet>
  )
}
