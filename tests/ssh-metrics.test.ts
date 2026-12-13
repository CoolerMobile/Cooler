import { describe, expect, test } from "bun:test"
import { cloudflareHostname, sshHostFor } from "@/lib/ssh/address"
import { nativeErrorMessage, SshError, toSshError } from "@/lib/ssh/errors"
import {
  cleanCpuModel,
  createLiveSampleParser,
  hardwareCommand,
  liveSampleMetrics,
  parseHardware,
  liveSamplerCommand,
  parseSentinelHistory,
  sentinelHistoryCommand,
  sentinelHistoryIssue,
  shellScript,
  type LiveSample,
} from "@/lib/ssh/metrics"

const T = Date.parse("2026-11-25T12:00:00.000Z")
const SEP = "\x1e"

/** the script a command carries, decoded */
const decoded = (command: string) => {
  const encoded = command.match(/^printf %s (\S+) \| base64 -d \| sh$/)?.[1]
  expect(encoded).toBeDefined()
  return new TextDecoder().decode(
    Uint8Array.from(atob(encoded!), (char) => char.charCodeAt(0))
  )
}

const block = (
  seconds: number,
  cpu: number[],
  memAvailable: number,
  rx: number,
  tx: number
) => [
  `T ${seconds}`,
  `cpu  ${cpu.join(" ")} 0 0`,
  "MemTotal:       8000000 kB",
  `MemAvailable:   ${memAvailable} kB`,
  "L 0.52 0.40 0.31",
  `N ${rx} ${tx}`,
  "D 41 /",
  "E",
]

describe("shellScript", () => {
  test("round trips scripts with quotes and non ascii text", () => {
    const script = `echo 'single' "double" $HOME é`
    expect(decoded(shellScript(script))).toBe(script)
  })

  test("never puts quotes on the command line", () => {
    expect(shellScript("echo 'hi'")).not.toMatch(/['"]/)
  })
})

describe("sentinelHistoryCommand", () => {
  test("reads every type through the sentinel container with its own token", () => {
    const script = decoded(sentinelHistoryCommand(["cpu", "disk"], 5))

    expect(script).toContain(`$(date +%s) - 300`)
    expect(script).toContain(`exec -e FROM="$FROM" coolify-sentinel`)
    expect(script).toContain(`/api/cpu/history?from=$FROM"`)
    expect(script).toContain(`/api/disk/history?from=$FROM"`)
    expect(script).toContain(`Bearer $TOKEN`)
    expect(script).toContain(`sudo -n docker`)
    expect(script).not.toContain("bucket_ms")
  })

  test("asks for buckets on long ranges like the dashboard", () => {
    expect(decoded(sentinelHistoryCommand(["cpu"], 1_440))).toContain("&bucket_ms=120000")
  })

  test("classifies failures", () => {
    expect(
      sentinelHistoryIssue(
        "Error response from daemon: No such container: coolify-sentinel"
      )
    ).toBe("missing")
    expect(sentinelHistoryIssue("sudo: a password is required")).toBe("permission")
    expect(sentinelHistoryIssue("curl: (7) failed")).toBe("failed")
  })
})

describe("parseSentinelHistory", () => {
  test("maps sentinel rows the way coolify does", () => {
    const output = [
      JSON.stringify([
        { time: T + 10_000, percent: 20 },
        { time: T, percent: 10 },
      ]),
      JSON.stringify([{ time: T, usedPercent: 55, used: 123 }]),
      JSON.stringify([
        { time: T, mount: "/", usedPercent: 41 },
        { time: T, mount: "/boot", usedPercent: 12 },
      ]),
      JSON.stringify([{ time: T, rxBytesPerSec: 900, txBytesPerSec: 300 }]),
      JSON.stringify([{ time: T, load1: 0.5, load5: 0.4, load15: 0.3 }]),
      "",
    ].join(SEP)

    const metrics = parseSentinelHistory(output, [
      "cpu",
      "memory",
      "disk",
      "network",
      "load",
    ])
    expect(metrics.cpu).toEqual([
      [T, 10],
      [T + 10_000, 20],
    ])
    expect(metrics.memory).toEqual([[T, 55]])
    expect(metrics.disk).toEqual({ "/": [[T, 41]], "/boot": [[T, 12]] })
    expect(metrics.network).toEqual({ rx: [[T, 900]], tx: [[T, 300]] })
    expect(metrics.load).toEqual({
      load1: [[T, 0.5]],
      load5: [[T, 0.4]],
      load15: [[T, 0.3]],
    })
  })

  test("leaves out types sentinel answered with an error", () => {
    const output = [
      JSON.stringify([{ time: T, percent: 5 }]),
      `{"error":"not found"}`,
      "",
    ].join(SEP)
    const metrics = parseSentinelHistory(output, ["cpu", "disk"])

    expect(metrics.cpu).toEqual([[T, 5]])
    expect("disk" in metrics).toBe(false)
  })
})

describe("live sampler", () => {
  test("streams /proc blocks and exits on its own", () => {
    const script = decoded(liveSamplerCommand(2))

    expect(script).toContain("head -n 1 /proc/stat")
    expect(script).toContain("/proc/net/dev")
    expect(script).toContain("sleep 2")
    expect(script).toContain(`-lt 1800`)
    expect(script).toContain("trap 'exit 0' HUP PIPE TERM")
  })

  test("turns counters into usage and rates", () => {
    const samples: LiveSample[] = []
    const parse = createLiveSampleParser((sample) => samples.push(sample))

    // 100 jiffies pass between blocks, 25 of them idle
    const lines = [
      ...block(1_000, [100, 0, 100, 700, 100, 0, 0, 0], 2_000_000, 10_000, 4_000),
      ...block(1_002, [140, 0, 135, 720, 105, 0, 0, 0], 4_000_000, 14_000, 5_000),
    ]
    for (const line of lines) parse(line)

    expect(samples).toHaveLength(2)
    expect(samples[0]).toMatchObject({
      time: 1_000_000,
      cpu: null,
      rx: null,
      memory: 75,
      disk: 41,
      diskMount: "/",
    })
    expect(samples[1]).toEqual({
      time: 1_002_000,
      cpu: 75,
      memory: 50,
      disk: 41,
      diskMount: "/",
      rx: 2_000,
      tx: 500,
      load1: 0.52,
      load5: 0.4,
      load15: 0.31,
    })
  })

  test("skips rates when counters reset and ignores lines outside a block", () => {
    const samples: LiveSample[] = []
    const parse = createLiveSampleParser((sample) => samples.push(sample))

    parse("stray output")
    for (const line of block(10, [1, 0, 1, 10, 0, 0, 0, 0], 1, 5_000, 5_000)) parse(line)
    for (const line of block(12, [2, 0, 2, 20, 0, 0, 0, 0], 1, 10, 10)) parse(line)

    expect(samples[1].rx).toBeNull()
    expect(samples[1].tx).toBeNull()
  })

  test("only reports requested types and known values", () => {
    const sample: LiveSample = {
      time: T,
      cpu: null,
      memory: 40,
      disk: 20,
      diskMount: "/data",
      rx: 1,
      tx: 2,
      load1: 1,
      load5: 2,
      load15: 3,
    }

    expect(liveSampleMetrics(sample, ["cpu", "memory", "disk"])).toEqual({
      memory: [[T, 40]],
      disk: { "/data": [[T, 20]] },
    })
  })
})

describe("ssh helpers", () => {
  test("reaches coolify's own host through the dashboard address", () => {
    expect(sshHostFor("host.docker.internal", "https://coolify.example.com:8000")).toBe(
      "coolify.example.com"
    )
    expect(sshHostFor("10.0.0.5", "https://coolify.example.com")).toBe("10.0.0.5")
  })

  test("reads the presented fingerprint of a host key mismatch", () => {
    const error = toSshError(
      Object.assign(new Error("The server's host key changed (SHA256:abc+/123)."), {
        code: "ERR_SSH_HOST_KEY_MISMATCH",
      })
    )

    expect(error).toBeInstanceOf(SshError)
    expect(error.code).toBe("ERR_SSH_HOST_KEY_MISMATCH")
    expect(error.fingerprint).toBe("SHA256:abc+/123")
    expect(error.algorithm).toBeNull()
  })

  test("reads the presented key type, so a rebuilt server can be pinned with it", () => {
    const mismatch = (message: string) =>
      toSshError(Object.assign(new Error(message), { code: "ERR_SSH_HOST_KEY_MISMATCH" }))

    const error = mismatch(
      "The server's host key changed (ecdsa-sha2-nistp256 SHA256:abc+/123)."
    )
    expect(error.fingerprint).toBe("SHA256:abc+/123")
    expect(error.algorithm).toBe("ecdsa-sha2-nistp256")

    expect(
      mismatch("The server's host key changed (unknown SHA256:abc).").algorithm
    ).toBeNull()
    expect(
      mismatch("The server's host key changed (ssh-ed25519 SHA256:abc).").algorithm
    ).toBe("ssh-ed25519")
  })

  test("never surfaces unknown native messages", () => {
    const error = toSshError(new Error("dial tcp 10.0.0.1:22 something internal"))
    expect(error.code).toBe("ERR_SSH_CONNECT")
    expect(error.message).toBe("The SSH request failed.")
  })

  test("unwraps the errors expo reports on ios", () => {
    const wrapped =
      "FunctionCallException: Calling the 'connect' function has failed\n→ Caused by: SshException: Could not reach the server. (at CoolerSsh/SshConnection.swift:371)"

    expect(nativeErrorMessage(wrapped)).toBe("Could not reach the server.")
    expect(nativeErrorMessage("Could not reach the server.")).toBe(
      "Could not reach the server."
    )
    expect(
      toSshError(Object.assign(new Error(wrapped), { code: "ERR_SSH_CONNECT" })).message
    ).toBe("Could not reach the server.")
  })

  test("normalizes cloudflare hostnames", () => {
    expect(cloudflareHostname(" https://ssh.example.com/path?x=1 ")).toBe(
      "ssh.example.com"
    )
    expect(cloudflareHostname("ssh.example.com")).toBe("ssh.example.com")
  })
})

describe("hardware", () => {
  test("the command reads cores, model, memory and architecture", () => {
    const script = decoded(hardwareCommand())
    expect(script).toContain("_NPROCESSORS_ONLN")
    expect(script).toContain("/proc/cpuinfo")
    expect(script).toContain("lscpu")
    expect(script).toContain("MemTotal")
    expect(script).toContain("uname -m")
  })

  test("parses an x86 host", () => {
    expect(
      parseHardware(
        [
          "C 4",
          "M AMD EPYC 7763 64-Core Processor",
          "m AMD EPYC 7763 64-Core Processor",
          "MemTotal:       16374836 kB",
          "A x86_64",
        ].join("\n")
      )
    ).toEqual({
      cpuModel: "AMD EPYC 7763",
      cpuCores: 4,
      memoryBytes: 16374836 * 1024,
      architecture: "x86_64",
    })
  })

  test("falls back to lscpu where cpuinfo names no model", () => {
    const hardware = parseHardware(
      ["C 2", "m Neoverse-N1", "MemTotal: 3884000 kB", "A aarch64"].join("\n")
    )
    expect(hardware.cpuModel).toBe("Neoverse-N1")
    expect(hardware.cpuCores).toBe(2)
  })

  test("leaves missing values null", () => {
    expect(parseHardware("C \nA \n")).toEqual({
      cpuModel: null,
      cpuCores: null,
      memoryBytes: null,
      architecture: null,
    })
  })

  test("cleans processor models", () => {
    expect(cleanCpuModel("Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz")).toBe(
      "Intel Xeon E5-2680 v4"
    )
    expect(cleanCpuModel("Intel Xeon Processor (Skylake, IBRS)")).toBe("Intel Xeon")
    expect(cleanCpuModel("AMD EPYC Processor")).toBe("AMD EPYC")
    expect(cleanCpuModel("AMD Ryzen 7 7840HS with Radeon 780M Graphics")).toBe(
      "AMD Ryzen 7 7840HS"
    )
    expect(cleanCpuModel("(R)")).toBeNull()
  })
})
