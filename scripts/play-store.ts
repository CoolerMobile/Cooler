import { createSign } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { extname, join } from "node:path"

/**
 * pushes the google play store listing from metadata/android
 *
 * the android side of `asc metadata push`: eas metadata has no google play
 * support, so this talks to the google play developer publishing api directly
 *
 * - listing.json: default language, contact details and the localized text
 * - images/: icon.png, featureGraphic.jpg and phoneScreenshots/*
 * - data-safety.csv: optional, the data safety form exported from play console
 *
 * listing text, details and images go out in one edit, so a failure leaves play
 * untouched; data safety has its own endpoint and is only sent with --data-safety,
 * since the form is usually kept in play console
 *
 * auth is the play service account key, from GOOGLE_PLAY_SERVICE_ACCOUNT (a path)
 * or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (the json itself, for ci), falling back to
 * ~/.config/cooler/play-service-account.json
 *
 * usage: bun scripts/play-store.ts [--listing] [--images] [--data-safety] [--dry-run]
 * with no section flags, the listing and images are pushed
 */

const root = join(import.meta.dir, "..")
const metadata = join(root, "metadata", "android")
const api = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications"
const uploadApi = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications"

/**
 * stops with a message
 *
 * @param message what went wrong and how to fix it
 */
const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

type Listing = { title: string; shortDescription: string; fullDescription: string; video?: string }

type Metadata = {
  defaultLanguage: string
  contactWebsite?: string
  contactEmail?: string
  contactPhone?: string
  listings: Record<string, Listing>
}

type ServiceAccount = { client_email: string; private_key: string; token_uri?: string }

const args = new Set(Bun.argv.slice(2))
const dryRun = args.delete("--dry-run")
const sections = ["--listing", "--images", "--data-safety"]
for (const arg of args) if (!sections.includes(arg)) fail(`Unknown flag ${arg}. Use ${sections.join(", ")} or --dry-run.`)
// data safety is opt-in, everything else is pushed by default
const pushDefaults = args.size === 0
const push = (section: string) => args.has(section) || (pushDefaults && section !== "--data-safety")

// checked before any edit, so a missing csv never fails after the listing is committed
const dataSafetyCsv = join(metadata, "data-safety.csv")
if (push("--data-safety") && !existsSync(dataSafetyCsv)) {
  fail("No metadata/android/data-safety.csv. Export it from Play Console > App content > Data safety.")
}

// the package the eas submit profile ships, read from app.json so the two never drift
const app = JSON.parse(readFileSync(join(root, "app.json"), "utf8"))
const packageName: string | undefined = app.expo?.android?.package
if (!packageName) fail("No android.package in app.json.")

/**
 * loads the play service account key
 *
 * @returns {ServiceAccount} key
 */
const loadServiceAccount = (): ServiceAccount => {
  // inline json wins, so an unused stale path never blocks it
  const inline = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
  if (inline) return JSON.parse(inline)

  const path = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT ?? join(homedir(), ".config", "cooler", "play-service-account.json")
  if (!existsSync(path)) {
    fail(
      `No Play service account key at ${path}. Set GOOGLE_PLAY_SERVICE_ACCOUNT to its path ` +
        "(or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON to its contents)."
    )
  }
  return JSON.parse(readFileSync(path, "utf8"))
}

/**
 * exchanges a signed jwt for an access token
 *
 * @param key service account key
 *
 * @returns {Promise<string>} oauth access token
 */
const authenticate = async (key: ServiceAccount): Promise<string> => {
  const tokenUri = key.token_uri ?? "https://oauth2.googleapis.com/token"
  const now = Math.floor(Date.now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  })}`
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url")

  const response = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  })
  if (!response.ok) fail(`Google rejected the service account (${response.status}): ${await response.text()}`)
  return ((await response.json()) as { access_token: string }).access_token
}

const token = await authenticate(loadServiceAccount())

/**
 * calls the publishing api and fails loudly on errors
 *
 * @param url full request url
 * @param init fetch options
 *
 * @returns {Promise<T>} parsed json body, or an empty object
 */
const call = async <T = Record<string, unknown>>(url: string, init: RequestInit = {}): Promise<T> => {
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
  })
  const text = await response.text()
  if (!response.ok) fail(`${init.method ?? "GET"} ${url.replace(/\?.*/, "")} failed (${response.status}): ${text}`)
  return (text ? JSON.parse(text) : {}) as T
}

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) })

/**
 * lists the image files for one play image type
 *
 * @param path file or folder under images/
 *
 * @returns {string[]} absolute paths, sorted by name
 */
const imageFiles = (path: string): string[] => {
  const full = join(metadata, "images", path)
  if (!existsSync(full)) return []
  if (!/\.(png|jpe?g)$/i.test(full)) {
    return readdirSync(full)
      .filter((file) => /\.(png|jpe?g)$/i.test(file))
      .sort()
      .map((file) => join(full, file))
  }
  return [full]
}

// listing, details and images, in one edit
if (push("--listing") || push("--images")) {
  const meta: Metadata = JSON.parse(readFileSync(join(metadata, "listing.json"), "utf8"))
  const edit = await call<{ id: string }>(`${api}/${packageName}/edits`, { method: "POST" })
  const base = `${api}/${packageName}/edits/${edit.id}`

  if (push("--listing")) {
    // only send contact fields that are set, so play keeps the ones managed in the console
    const details = Object.fromEntries(
      Object.entries({
        defaultLanguage: meta.defaultLanguage,
        contactWebsite: meta.contactWebsite,
        contactEmail: meta.contactEmail,
        contactPhone: meta.contactPhone,
      }).filter(([, value]) => value)
    )
    await call(`${base}/details`, json("PATCH", details))
    console.log(`Details: ${Object.keys(details).join(", ")}`)

    for (const [language, listing] of Object.entries(meta.listings)) {
      if (listing.title.length > 30) fail(`${language} title is ${listing.title.length} characters, max 30.`)
      if (listing.shortDescription.length > 80) fail(`${language} short description is ${listing.shortDescription.length} characters, max 80.`)
      if (listing.fullDescription.length > 4000) fail(`${language} full description is ${listing.fullDescription.length} characters, max 4000.`)
      await call(`${base}/listings/${language}`, json("PUT", { language, ...listing }))
      console.log(`Listing: ${language}`)
    }
  }

  if (push("--images")) {
    const imageTypes: Record<string, string> = {
      icon: "icon.png",
      featureGraphic: "featureGraphic.jpg",
      phoneScreenshots: "phoneScreenshots",
    }
    for (const [imageType, path] of Object.entries(imageTypes)) {
      const files = imageFiles(path)
      if (!files.length) continue

      // replace, never append, so reruns don't stack duplicates
      await call(`${base}/listings/${meta.defaultLanguage}/${imageType}`, { method: "DELETE" })
      for (const file of files) {
        const type = extname(file).toLowerCase() === ".png" ? "image/png" : "image/jpeg"
        await call(`${uploadApi}/${packageName}/edits/${edit.id}/listings/${meta.defaultLanguage}/${imageType}?uploadType=media`, {
          method: "POST",
          headers: { "Content-Type": type },
          body: Bun.file(file),
        })
      }
      console.log(`Images: ${imageType} (${files.length})`)
    }
  }

  // a dry run validates the whole edit, then throws it away
  if (dryRun) {
    await call(`${base}:validate`, { method: "POST" })
    await call(base, { method: "DELETE" })
    console.log("Dry run: the edit is valid and was discarded.")
  } else {
    await call(`${base}:commit`, { method: "POST" })
    console.log("Committed the store listing edit.")
  }
}

// data safety has no edit, it applies straight away
if (push("--data-safety")) {
  const csv = readFileSync(dataSafetyCsv, "utf8")
  if (dryRun) {
    console.log("Dry run: skipped data safety, its endpoint has no validate-only mode.")
  } else {
    await call(`${api}/${packageName}/dataSafety`, json("POST", { safetyLabels: csv }))
    console.log("Data safety: submitted.")
  }
}
