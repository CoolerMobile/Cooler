import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

/** what the fake ssh session answers */
const remote = {
  history: "",
  liveLines: [] as string[],
  connectError: null as Error | null,
}

mock.module("@/lib/ssh/client", () => ({
  openSshSession: async () => {
    if (remote.connectError) throw remote.connectError
    return {
      exec: async (command: string) => ({
        // the history read is the only exec with docker in it
        stdout: command.length > 0 && remote.history ? remote.history : "",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
      stream: async (_command: string, handlers: { onLine?: (line: string) => void }) => {
        for (const line of remote.liveLines) handlers.onLine?.(line)
        return { stop: () => undefined }
      },
      release: () => undefined,
    }
  },
}))

mock.module("@/lib/demo/runtime", () => ({
  isDemoServer: () => false,
  demoCoolifyRequest: async () => ({}),
}))

const { SshMetricsTransport } =
  await import("@/lib/hooks/servers/resources/ssh-transport")
const { createState } = await import("@/lib/hooks/servers/resources/shared")
const { coolifyGet } = await import("@/lib/coolify/request")
const { SshError } = await import("@/lib/ssh/errors")
type FeedContext = import("@/lib/hooks/servers/resources/shared").FeedContext
type ServerResourcesState =
  import("@/lib/hooks/servers/resources/shared").ServerResourcesState

/** a feed that records what the transport does */
const feedFor = (types: FeedContext["config"]["types"] = ["cpu"]) => {
  let state: ServerResourcesState = createState()
  const changes: Partial<ServerResourcesState>[] = []
  const feed = {
    fallBacks: 0,
    changes,
    context: {
      config: {
        instanceId: "conn:a",
        types,
        windowMinutes: 5,
        refreshIntervalMs: 60_000,
      },
      windowMs: 5 * 60_000,
      getState: () => state,
      setState: (patch: Partial<ServerResourcesState>) => {
        changes.push(patch)
        state = { ...state, ...patch }
      },
      isActive: () => true,
      fallBack: () => {
        feed.fallBacks++
      },
    } satisfies FeedContext,
    state: () => state,
  }
  return feed
}

/** one sampler block, as liveSamplerCommand prints it */
const block = (seconds: number, busy: number, idle: number) => [
  `T ${seconds}`,
  `cpu  ${busy} 0 0 ${idle} 0 0 0 0`,
  "MemTotal: 1000 kB",
  "MemAvailable: 400 kB",
  "E",
]

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

let transports: InstanceType<typeof SshMetricsTransport>[] = []
const transportFor = (feed: ReturnType<typeof feedFor>) => {
  const transport = new SshMetricsTransport(feed.context)
  transports.push(transport)
  return transport
}

beforeEach(() => {
  remote.history = ""
  remote.liveLines = []
  remote.connectError = null
})

afterEach(() => {
  for (const transport of transports) transport.stop()
  transports = []
})

describe("ssh metrics transport", () => {
  test("empty sentinel history is not a successful refresh", async () => {
    // sentinel answers empty lists before it collected anything
    remote.history = "[]"
    const feed = feedFor()

    expect(await transportFor(feed).refresh()).toBe(false)
    expect(feed.state().status).not.toBe("live")
    expect(feed.state().historyIssue).toBe("failed")
  })

  test("a first live block without a cpu value does not report live usage", async () => {
    remote.liveLines = block(1_000, 100, 900)
    const feed = feedFor(["cpu"])

    transportFor(feed).start()
    await settle()
    expect(feed.state().status).not.toBe("live")
    expect(feed.state().updatedAt).toBeNull()
  })

  test("the second block carries a cpu value and goes live", async () => {
    remote.liveLines = [...block(1_000, 100, 900), ...block(1_002, 150, 950)]
    const feed = feedFor(["cpu"])

    transportFor(feed).start()
    await settle()
    expect(feed.state().status).toBe("live")
    expect(feed.state().usage.cpu).toBe(50)
  })

  test("a rejected key hands the feed over to another source", async () => {
    remote.connectError = new SshError("ERR_SSH_AUTH", "The server rejected the key.")
    const feed = feedFor()

    transportFor(feed).start()
    await settle()
    expect(feed.fallBacks).toBe(1)
  })

  test("a host key mismatch hands over too, the credential is left alone", async () => {
    remote.connectError = new SshError("ERR_SSH_HOST_KEY_MISMATCH", "changed")
    const feed = feedFor()

    transportFor(feed).start()
    await settle()
    expect(feed.fallBacks).toBe(1)
  })
})

describe("coolify requests", () => {
  const server = { id: "c", endpoint: "https://coolify.example.com", token: "t" } as never
  const realFetch = globalThis.fetch

  // a server that never answers, the request only ends when it is aborted
  beforeEach(() => {
    globalThis.fetch = ((_input: unknown, init: { signal?: AbortSignal } = {}) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        )
      })) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  test("the deadline applies when the caller passes a signal", async () => {
    const caller = new AbortController()
    const started = Date.now()
    await expect(
      coolifyGet(server, "servers", { signal: caller.signal, timeoutMs: 20 })
    ).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(caller.signal.aborted).toBe(false)
  })

  test("the caller can still cancel the request", async () => {
    const caller = new AbortController()
    const request = coolifyGet(server, "servers", {
      signal: caller.signal,
      timeoutMs: 60_000,
    })
    caller.abort()
    await expect(request).rejects.toThrow()
  })
})
