import { BrandIcon } from "@/components/custom/brand-icon"
import { NativeForm } from "@/components/native/form"
import { Button } from "@/components/ui/button"
import * as Linking from "expo-linking"
import { useState } from "react"
import { siGithub } from "simple-icons"

const REPOSITORY_URL = "https://github.com/CoolerMobile/Cooler"

/**
 * github header button, opening a native sheet about the source code and
 * how data is handled
 */
export const SettingsGitHub = () => {
  const [sourceOpen, setSourceOpen] = useState(false)

  return (
    <>
      <Button variant="ghost" onPress={() => setSourceOpen(true)} accessibilityLabel="Source code">
        <BrandIcon icon={siGithub} />
      </Button>

      <NativeForm.Sheet open={sourceOpen} onDismiss={() => setSourceOpen(false)} fraction={0.75}>
        <NativeForm.Section title="Source Code">
          <NativeForm.Row
            icon="github"
            title="Completely Open Source"
            subtitle="You can read the code in its entirety in its GitHub repository."
          />
          <NativeForm.Row
            icon="device"
            title="On-Device by Default"
            subtitle="Your data is never distributed, sold, or otherwise shared with any third-party entities."
          />
          <NativeForm.Row
            icon="bug"
            title="Anonymous Error Reports"
            subtitle="Error reports never include your own data and are anonymised pre-flight. Nothing else leaves your device unless you opt in."
          />
          <NativeForm.Row
            icon="cloud"
            title="Optional CoolerCloud"
            subtitle="When signed in, your push token and Coolify notification events pass through your CoolerBridge to deliver push notifications."
          />
        </NativeForm.Section>

        <NativeForm.Section>
          <NativeForm.Button
            icon="github"
            title="View Cooler on GitHub"
            onPress={() => void Linking.openURL(REPOSITORY_URL)}
          />
        </NativeForm.Section>
      </NativeForm.Sheet>
    </>
  )
}
