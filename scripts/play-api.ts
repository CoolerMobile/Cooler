import { createSign } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * shared google play developer publishing api client for the release scripts
 *
 * auth is the play service account key, from GOOGLE_PLAY_SERVICE_ACCOUNT (a path)
 * or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (the json itself, for ci), falling back to
 * ~/.config/cooler/play-service-account.json
 */

const root = join(import.meta.dir, "..")

export const api = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications"
export const uploadApi = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications"

type ServiceAccount = { client_email: string; private_key: string; token_uri?: string }

/** a failed publishing api request, with google's error body in the message */
export class PlayApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string
  ) {
    super(message)
  }
}

/**
 * reads the android package from app.json, the one eas submit ships
 *
 * @returns {string} package name
 */
export const readPackageName = (): string => {
  const app = JSON.parse(readFileSync(join(root, "app.json"), "utf8"))
  const packageName: string | undefined = app.expo?.android?.package
  if (!packageName) throw Error("No android.package in app.json.")
  return packageName
}

/**
 * where the play service account key file is expected
 *
 * @returns {string} key path
 */
const serviceAccountPath = (): string =>
  process.env.GOOGLE_PLAY_SERVICE_ACCOUNT ?? join(homedir(), ".config", "cooler", "play-service-account.json")

/**
 * checks whether a play service account key is available
 *
 * @returns {boolean} true when connect can sign in
 */
export const hasServiceAccount = (): boolean =>
  Boolean(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) || existsSync(serviceAccountPath())

/**
 * loads the play service account key
 *
 * @returns {ServiceAccount} key
 */
const loadServiceAccount = (): ServiceAccount => {
  // inline json wins, so an unused stale path never blocks it
  const inline = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
  if (inline) return JSON.parse(inline)

  const path = serviceAccountPath()
  if (!existsSync(path)) {
    throw Error(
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
  if (!response.ok) throw Error(`Google rejected the service account (${response.status}): ${await response.text()}`)
  return ((await response.json()) as { access_token: string }).access_token
}

/**
 * builds a json request
 *
 * @param method http method
 * @param body request body
 *
 * @returns {RequestInit} fetch options
 */
export const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) })

/**
 * signs in with the play service account
 *
 * @returns {Promise<Function>} a call function that throws PlayApiError on a failed request
 */
export const connect = async () => {
  const token = await authenticate(loadServiceAccount())

  /**
   * calls the publishing api
   *
   * @param url full request url
   * @param init fetch options
   *
   * @returns {Promise<T>} parsed json body, or an empty object
   */
  return async <T = Record<string, unknown>>(url: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
    })
    const text = await response.text()
    if (!response.ok) {
      throw new PlayApiError(`${init.method ?? "GET"} ${url.replace(/\?.*/, "")} failed (${response.status}): ${text}`, response.status, text)
    }
    return (text ? JSON.parse(text) : {}) as T
  }
}
