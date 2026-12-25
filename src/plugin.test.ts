import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { createPlugin, type PluginContext } from "./plugin"
import { serverRuntime, sharedEntries, type Runtime } from "./readings"
import type { AllowancesResponse, Connection, Credential } from "./types"

const MINUTE = 60_000
// Thursday 2026-12-24 12:00 UTC
const START = Date.UTC(2026, 11, 24, 12)

type Reply = () => Response | Promise<Response>
type SignIn = { readonly connection: Connection; resolve: () => Promise<Credential | undefined> }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers })

const codexBody = (usedPercent = 42) => ({
  plan_type: "pro",
  email: "person@example.test",
  account_id: "account-from-body",
  rate_limit: {
    primary_window: { used_percent: usedPercent, limit_window_seconds: 18_000, reset_at: 1_798_150_000 },
    secondary_window: { used_percent: 7, limit_window_seconds: 604_800, reset_at: 1_798_500_000 },
  },
  credits: { balance: "12.5", unlimited: false },
  spend_control: { individual_limit: { used: 3, limit: 10, used_percent: 30 } },
})
const keyBody = { data: { label: "sk-or-v1-inv...ted", limit: 20, limit_remaining: 14.9, limit_reset: "weekly", usage: 99 } }
const creditsBody = { data: { total_credits: 50, total_usage: 37.5 } }

const codexReading = {
  windows: [
    {
      id: "primary",
      label: "5 hours",
      usedPercent: 42,
      remainingPercent: 58,
      durationMs: 18_000_000,
      resetsAt: 1_798_150_000_000,
    },
    {
      id: "secondary",
      label: "7 days",
      usedPercent: 7,
      remainingPercent: 93,
      durationMs: 604_800_000,
      resetsAt: 1_798_500_000_000,
    },
  ],
  balances: [
    {
      id: "credits",
      label: "Credits",
      kind: "overage",
      currency: null,
      remaining: 12.5,
      used: null,
      limit: null,
      unlimited: false,
      resetsAt: null,
    },
    {
      id: "individual_limit",
      label: "Spend limit",
      kind: "cap",
      currency: null,
      remaining: 7,
      used: 3,
      limit: 10,
      unlimited: false,
      resetsAt: null,
    },
  ],
} as const

const keyCap = {
  id: "key",
  label: "Key limit",
  kind: "cap",
  currency: "USD",
  remaining: 14.9,
  used: 5.1,
  limit: 20,
  unlimited: false,
  resetsAt: Date.UTC(2026, 11, 28),
} as const

const prepaid = {
  id: "account",
  label: "Prepaid balance",
  kind: "prepaid",
  currency: "USD",
  remaining: 12.5,
  used: 37.5,
  limit: 50,
  unlimited: false,
  resetsAt: null,
} as const

const codexOk = {
  id: "openai",
  name: "ChatGPT",
  status: "ok",
  readAt: START,
  account: { label: "Codex browser", plan: "pro" },
  ...codexReading,
  problem: null,
} as const

const openRouterOk = {
  id: "openrouter",
  name: "OpenRouter",
  status: "ok",
  readAt: START,
  account: { label: "API key", plan: null },
  windows: [],
  balances: [keyCap, prepaid],
  problem: null,
} as const

function codexSignIn(name: string, methodID = "chatgpt-browser"): SignIn {
  return {
    connection: { type: "credential", id: `cred_${name}`, label: "person@example.test", method: "oauth" } as Connection,
    resolve: async () =>
      ({
        type: "oauth",
        methodID,
        access: `access-${name}`,
        refresh: `refresh-${name}`,
        expires: START + 60 * MINUTE,
        metadata: { accountID: `account-${name}` },
      }) as unknown as Credential,
  }
}

function keySignIn(name: string): SignIn {
  return {
    connection: { type: "credential", id: `cred_${name}`, label: "person@example.test", method: "key" } as Connection,
    resolve: async () => ({ type: "key", key: `key-${name}` }),
  }
}

let now: number
let jitter: number
let timeout: () => AbortSignal
let entries: Runtime["entries"]
let replies: Record<string, Reply>
let requests: { readonly path: string; readonly headers: Headers }[]
let signIns: Record<string, SignIn>
let active: (id: string) => Promise<Connection | undefined>
let server: ReturnType<typeof Bun.serve>

beforeEach(() => {
  now = START
  jitter = 0
  timeout = () => new AbortController().signal
  entries = new Map()
  requests = []
  signIns = {}
  active = async (id) => signIns[id]?.connection
  replies = {
    "/codex/usage": () => json(codexBody()),
    "/openrouter/key": () => json(keyBody),
    "/openrouter/credits": () => json(creditsBody),
  }
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const path = new URL(request.url).pathname
      requests.push({ path, headers: new Headers(request.headers) })
      return replies[path]?.() ?? new Response("no reply set", { status: 599 })
    },
  })
})

afterEach(() => server.stop(true))

const paths = () => requests.map((request) => request.path).sort()

/** Collect the HTTP and tool registrations from a single project directory. */
async function setupDirectory(options: PluginContext["options"] = {}) {
  let handler: ((request: Request) => Response | Promise<Response>) | undefined
  const tools: Info[] = []
  const context: PluginContext = {
    options: { codexBaseURL: `${server.url}codex/`, openrouterBaseURL: `${server.url}openrouter`, ...options },
    integration: {
      connection: {
        active: (id) => active(id),
        resolve: async (connection) =>
          Object.values(signIns)
            .find((signIn) => signIn.connection === connection)
            ?.resolve(),
      },
    },
    http: {
      register: async ({ fetch }) => {
        handler = fetch
        return { dispose: async () => undefined }
      },
    },
    tool: {
      transform: async (transform) => {
        transform({
          add: (tool) => tools.push(tool),
          list: () => [],
          get: () => undefined,
          namespace: () => {},
          update: () => {},
          remove: () => {},
        })
        return { dispose: async () => undefined }
      },
    },
  }
  await createPlugin(() => ({ now: () => now, random: () => jitter, timeout: () => timeout(), entries })).setup(context)
  if (!handler) throw new Error("the plugin registered no route handler")
  const registered = handler
  const call = (path = "/allowances", init?: RequestInit) =>
    Promise.resolve(registered(new Request(`http://host${path}`, init)))
  return { call, tools }
}

async function openDirectory(options?: PluginContext["options"]) {
  return (await setupDirectory(options)).call
}

async function read(call: Awaited<ReturnType<typeof openDirectory>>) {
  const response = await call()
  expect(response.status).toBe(200)
  return (await response.json()) as AllowancesResponse
}

describe("route", () => {
  test("answers only GET /allowances", async () => {
    const call = await openDirectory()
    expect((await call("/other")).status).toBe(404)
    const posted = await call("/allowances", { method: "POST" })
    expect([posted.status, posted.headers.get("allow")]).toEqual([405, "GET"])
  })

  test("leaves out a provider with no sign-in", async () => {
    expect(await read(await openDirectory())).toEqual({ version: 1, providers: [] })
    expect(requests).toEqual([])
  })

  test("reports both providers and nothing that identifies the account", async () => {
    signIns = { openai: codexSignIn("a"), openrouter: keySignIn("k") }
    const body = await read(await openDirectory())
    expect(body).toEqual({ version: 1, providers: [codexOk, openRouterOk] })
    expect(JSON.stringify(body)).not.toMatch(/access-|refresh-|account-|key-k|sk-or|cred_|@/)
  })

  test("a sign-in OpenCode cannot look up is an error beside the other provider", async () => {
    signIns = { openai: codexSignIn("a"), openrouter: keySignIn("k") }
    active = async (id) => {
      if (id === "openai") throw new Error("invented lookup failure")
      return signIns[id]?.connection
    }
    expect((await read(await openDirectory())).providers).toEqual([
      {
        ...codexOk,
        status: "error",
        readAt: null,
        account: { label: null, plan: null },
        windows: [],
        balances: [],
        problem: {
          code: "provider_error",
          message: "ChatGPT's active sign-in could not be read",
          retryAt: null,
        },
      },
      openRouterOk,
    ])
  })
})

describe("provider_allowances", () => {
  const chatGPT = { ...codexOk, account: { plan: "pro" } }
  const openRouter = { ...openRouterOk, account: { plan: null } }

  async function openTool() {
    const { call, tools } = await setupDirectory()
    expect(tools.map(({ name }) => name)).toEqual(["provider_allowances"])
    const tool = tools[0]!
    const execute = (input: unknown) =>
      tool.execute(input, {
        sessionID: "ses_test" as ToolContext["sessionID"],
        messageID: "msg_test" as ToolContext["messageID"],
        agent: "test" as ToolContext["agent"],
        id: "call_test" as ToolContext["id"],
        signal: new AbortController().signal,
        progress: async () => undefined,
        tool: {
          call: () => {
            throw new Error("unexpected nested tool call")
          },
        },
      })
    const run = async (input: { provider?: "openai" | "openrouter" } = {}) => {
      const result = await execute(input)
      if (typeof result.content !== "string") throw new Error("expected JSON text from provider_allowances")
      expect(result).toStrictEqual({ content: result.content })
      expect(result.content).not.toMatch(/access-|refresh-|account-|key-k|sk-or|cred_|@|Codex browser|API key/)
      return JSON.parse(result.content) as unknown
    }
    return { call, tool, execute, run }
  }

  test("registers an optional provider and preserves extra fields for validation", async () => {
    const { tool } = await openTool()
    expect(tool.description).toMatch(/\S/)
    expect(tool.input).toMatchObject({
      type: "object",
      properties: { provider: { type: "string", enum: ["openai", "openrouter"] } },
      additionalProperties: true,
    })
    if ("required" in tool.input) expect(tool.input.required).toEqual([])
  })

  test("rejects unknown providers and extra arguments before looking up sign-ins", async () => {
    const lookups: string[] = []
    active = async (id) => {
      lookups.push(id)
      return undefined
    }
    const { execute } = await openTool()
    await expect(execute({ provider: "other" })).rejects.toThrow("Expected provider to be openai or openrouter")
    await expect(execute({ providers: ["openai"] })).rejects.toThrow("Expected an object with an optional provider")
    await expect(execute({ provider: "openai", account: "other" })).rejects.toThrow(
      "Expected an object with an optional provider",
    )
    expect(lookups).toEqual([])
  })

  test("reads both providers by default and leaves the HTTP account labels intact", async () => {
    signIns = { openai: codexSignIn("a"), openrouter: keySignIn("k") }
    const { call, run } = await openTool()
    expect(await run()).toEqual({ version: 1, providers: [chatGPT, openRouter] })
    expect(await read(call)).toEqual({ version: 1, providers: [codexOk, openRouterOk] })
    expect(paths()).toEqual(["/codex/usage", "/openrouter/credits", "/openrouter/key"])
  })

  for (const provider of ["openai", "openrouter"] as const) {
    test(`looks up and reads only ${provider} when selected`, async () => {
      signIns = { openai: codexSignIn("a"), openrouter: keySignIn("k") }
      const lookups: string[] = []
      active = async (id) => {
        lookups.push(id)
        return signIns[id]?.connection
      }
      const { run } = await openTool()
      expect(await run({ provider })).toEqual({ version: 1, providers: [provider === "openai" ? chatGPT : openRouter] })
      expect(lookups).toEqual([provider])
      expect(paths()).toEqual(provider === "openai" ? ["/codex/usage"] : ["/openrouter/credits", "/openrouter/key"])
    })
  }

  test("returns an empty list without a sign-in and never falls back to another provider", async () => {
    const { run } = await openTool()
    expect(await run()).toEqual({ version: 1, providers: [] })
    signIns = { openai: codexSignIn("a") }
    expect(await run({ provider: "openrouter" })).toEqual({ version: 1, providers: [] })
    expect(requests).toEqual([])
  })

  test("overlapping HTTP and tool calls share one in-flight read across directories", async () => {
    const signIn = codexSignIn("a")
    const resolve = spyOn(signIn, "resolve")
    signIns = { openai: signIn }
    const call = await openDirectory()
    const { run } = await openTool()
    const [http, tool] = await Promise.all([read(call), run({ provider: "openai" })])
    expect(http.providers).toEqual([codexOk])
    expect(tool).toEqual({ version: 1, providers: [chatGPT] })
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(paths()).toEqual(["/codex/usage"])
  })

  test("uses the HTTP cache and shares stale readings and retry times without provider error text", async () => {
    signIns = { openai: codexSignIn("a") }
    const { call, run } = await openTool()
    expect((await read(call)).providers).toEqual([codexOk])
    replies["/codex/usage"] = () => json({ error: "access-a for person@example.test" }, 429, { "retry-after": "900" })
    now += 5 * MINUTE - 1
    expect(await run()).toEqual({ version: 1, providers: [chatGPT] })
    expect(paths()).toEqual(["/codex/usage"])

    now += 1
    const problem = { code: "rate_limited", message: "ChatGPT is limiting requests", retryAt: now + 15 * MINUTE } as const
    expect(await run()).toEqual({ version: 1, providers: [{ ...chatGPT, status: "stale", problem }] })
    now = problem.retryAt - 1
    expect((await read(call)).providers).toEqual([{ ...codexOk, status: "stale", problem }])
    expect(paths()).toEqual(["/codex/usage", "/codex/usage"])
  })

  test("a failed sign-in refresh exposes neither its cause nor the previous account's cached reading", async () => {
    signIns = { openai: codexSignIn("a") }
    const { call, run } = await openTool()
    expect((await read(call)).providers).toEqual([codexOk])
    signIns = {
      openai: {
        ...codexSignIn("b"),
        resolve: async () => {
          throw new Error("cred_b for person@example.test", { cause: new Error("refresh-b failed for account-b") })
        },
      },
      openrouter: keySignIn("k"),
    }
    expect(await run()).toEqual({
      version: 1,
      providers: [
        {
          id: "openai",
          name: "ChatGPT",
          status: "error",
          readAt: null,
          account: { plan: null },
          windows: [],
          balances: [],
          problem: {
            code: "provider_error",
            message: "ChatGPT's sign-in could not be refreshed",
            retryAt: START + 5 * MINUTE,
          },
        },
        openRouter,
      ],
    })
    expect(paths()).toEqual(["/codex/usage", "/openrouter/credits", "/openrouter/key"])
  })

  test("an unexpected read failure reaches the caller as a safe error", async () => {
    signIns = { openai: codexSignIn("a") }
    timeout = () => {
      throw new Error("access-a for person@example.test")
    }
    const { execute } = await openTool()
    await expect(execute({ provider: "openai" })).rejects.toThrow(/^Could not read provider allowances$/)
    expect(requests).toEqual([])
  })
})

describe("options", () => {
  const invalid = [4451, "", "/invented/path"].flatMap((value) => [
    ["codexBaseURL", value] as const,
    ["openrouterBaseURL", value] as const,
  ])
  test.each(invalid)("%s set to %p stops the plugin from starting", async (name, value) => {
    const failure = await openDirectory({ [name]: value }).then(
      () => null,
      (error: Error) => error.message,
    )
    expect(failure).toBe(`The option ${name} is not valid: remove it, or give an absolute http or https URL`)
  })

  test("the real providers are used when neither is set", async () => {
    const urls: string[] = []
    const fetching = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      urls.push(url)
      return json({}, 500)
    }) as unknown as typeof fetch)
    try {
      signIns = { openai: codexSignIn("a"), openrouter: keySignIn("k") }
      await read(await openDirectory({ codexBaseURL: undefined, openrouterBaseURL: undefined }))
    } finally {
      fetching.mockRestore()
    }
    expect(urls.sort()).toEqual([
      "https://chatgpt.com/backend-api/codex/usage",
      "https://openrouter.ai/api/v1/credits",
      "https://openrouter.ai/api/v1/key",
    ])
  })
})

describe("ChatGPT", () => {
  test("identifies itself as the Codex client for the active account", async () => {
    signIns = { openai: codexSignIn("a") }
    await read(await openDirectory())
    const [request] = requests
    expect([
      request?.headers.get("authorization"),
      request?.headers.get("chatgpt-account-id"),
      request?.headers.get("user-agent"),
    ]).toEqual(["Bearer access-a", "account-a", "codex_cli_rs/0.157.1"])
  })

  test("reports values ChatGPT did not give as null", async () => {
    signIns = { openai: codexSignIn("a", "chatgpt-headless") }
    replies["/codex/usage"] = () =>
      json({ rate_limit: { primary_window: {}, secondary_window: null }, credits: { unlimited: true } })
    const { providers } = await read(await openDirectory())
    expect(providers).toEqual([
      {
        ...codexOk,
        account: { label: "Codex device code", plan: null },
        windows: [
          {
            id: "primary",
            label: "Primary",
            usedPercent: null,
            remainingPercent: null,
            durationMs: null,
            resetsAt: null,
          },
        ],
        balances: [{ ...codexReading.balances[0], remaining: null, unlimited: true }],
      },
    ])
  })

  test("rounds fractional seconds to whole milliseconds", async () => {
    signIns = { openai: codexSignIn("a") }
    replies["/codex/usage"] = () =>
      json({
        rate_limit: {
          primary_window: { limit_window_seconds: 18_000.0004, reset_at: 1_798_150_000.1234 },
          secondary_window: { limit_window_seconds: 604_799.9996, reset_at: 1_798_500_000.0006 },
        },
      })
    const { providers } = await read(await openDirectory())
    expect(providers[0]?.windows.map(({ durationMs, resetsAt }) => [durationMs, resetsAt])).toEqual([
      [18_000_000, 1_798_150_000_123],
      [604_800_000, 1_798_500_000_001],
    ])
  })

  const refused = (name: string, signIn: SignIn, label: string) =>
    test(`reports ${name} as unsupported and sends no request`, async () => {
      signIns = { openai: signIn, other: codexSignIn("other") }
      const { providers } = await read(await openDirectory())
      expect(providers).toEqual([
        {
          ...codexOk,
          status: "unavailable",
          readAt: null,
          account: { label, plan: null },
          windows: [],
          balances: [],
          problem: {
            code: "credential_unsupported",
            message: "ChatGPT does not report allowances for this kind of sign-in",
            retryAt: START + 5 * MINUTE,
          },
        },
      ])
      expect(requests).toEqual([])
    })
  refused("the token-sharing sign-in", codexSignIn("shared", "chatgpt-token-sharing"), "ChatGPT")
  refused("an OpenAI API key", keySignIn("openai"), "API key")
})

describe("OpenRouter", () => {
  test.each([
    ["daily", Date.UTC(2026, 11, 25)],
    ["weekly", Date.UTC(2026, 11, 28)],
    ["monthly", Date.UTC(2027, 0, 1)],
    [null, null],
  ])("a %p limit resets at %p", async (limit_reset, resetsAt) => {
    signIns = { openrouter: keySignIn("k") }
    replies["/openrouter/key"] = () => json({ data: { ...keyBody.data, limit_reset } })
    const { providers } = await read(await openDirectory())
    expect(providers[0]?.balances).toEqual([{ ...keyCap, resetsAt }, prepaid])
  })

  test("reports no cap for a key without a limit", async () => {
    signIns = { openrouter: keySignIn("k") }
    replies["/openrouter/key"] = () => json({ data: { limit: null, limit_remaining: null, limit_reset: null } })
    expect((await read(await openDirectory())).providers).toEqual([{ ...openRouterOk, balances: [prepaid] }])
  })

  test("keeps the cap when the key may not read the balance", async () => {
    signIns = { openrouter: keySignIn("k") }
    replies["/openrouter/credits"] = () => json({ error: "forbidden" }, 403)
    const call = await openDirectory()
    const expected = {
      ...openRouterOk,
      balances: [keyCap],
      problem: {
        code: "permission_denied",
        message: "OpenRouter does not let this account read it",
        retryAt: START + 5 * MINUTE,
      },
    } as const
    expect((await read(call)).providers).toEqual([expected])
    now += 5 * MINUTE
    expect((await read(call)).providers).toEqual([
      { ...expected, readAt: now, problem: { ...expected.problem, retryAt: now + 5 * MINUTE } },
    ])
  })

  test("keeps the cap and waits out Retry-After when only the balance is rate limited", async () => {
    signIns = { openrouter: keySignIn("k") }
    replies["/openrouter/credits"] = () => json({}, 429, { "retry-after": "900" })
    const call = await openDirectory()
    const problem = { code: "rate_limited", message: "OpenRouter is limiting requests", retryAt: START + 15 * MINUTE }
    expect((await read(call)).providers).toEqual([{ ...openRouterOk, balances: [keyCap], problem } as never])
    now += 15 * MINUTE - 1
    expect((await read(call)).providers).toEqual([
      { ...openRouterOk, status: "stale", balances: [keyCap], problem } as never,
    ])
    expect(paths()).toEqual(["/openrouter/credits", "/openrouter/key"])
  })
})

describe("a failed read", () => {
  const html = () => new Response("<html>checking your browser</html>", { headers: { "content-type": "text/html" } })
  const cases: [string, Reply, string, string, string][] = [
    ["401", () => json({}, 401), "unavailable", "sign_in_expired", "ChatGPT rejected the sign-in"],
    [
      "a 401 from access enforcement",
      () => json({ error: { code: "rejected_by_access_enforcement" } }, 401),
      "unavailable",
      "credential_unsupported",
      "ChatGPT does not report allowances for this kind of sign-in",
    ],
    ["403", () => json({}, 403), "unavailable", "permission_denied", "ChatGPT does not let this account read it"],
    ["429", () => json({}, 429), "error", "rate_limited", "ChatGPT is limiting requests"],
    ["500", () => json({}, 500), "error", "provider_error", "ChatGPT returned 500"],
    [
      "a redirect",
      () => Response.redirect(`${server.url}openrouter/key`),
      "error",
      "unexpected_response",
      "ChatGPT answered with a redirect",
    ],
    [
      "an HTML page with 200",
      html,
      "error",
      "unexpected_response",
      "ChatGPT returned a response this plugin does not understand",
    ],
    [
      "JSON of another shape",
      () => json({ ok: true }),
      "error",
      "unexpected_response",
      "ChatGPT returned a response this plugin does not understand",
    ],
  ]

  test.each(cases)("%s is reported beside the other provider, and after a good reading", async (_, reply, status, code, message) => {
    signIns = { openai: codexSignIn("a"), openrouter: keySignIn("k") }
    const good = replies["/codex/usage"]!
    replies["/codex/usage"] = reply
    const call = await openDirectory()
    const failed = {
      id: "openai",
      name: "ChatGPT",
      status,
      readAt: null,
      account: { label: "Codex browser", plan: null },
      windows: [],
      balances: [],
      problem: { code, message, retryAt: START + 5 * MINUTE },
    }
    expect((await read(call)).providers).toEqual([failed as never, openRouterOk])
    expect(paths()).toEqual(["/codex/usage", "/openrouter/credits", "/openrouter/key"])

    now += 5 * MINUTE
    const readAt = now
    replies["/codex/usage"] = good
    expect((await read(call)).providers[0]).toEqual({ ...codexOk, readAt })

    now += 5 * MINUTE
    replies["/codex/usage"] = reply
    const problem = { code, message, retryAt: now + 5 * MINUTE }
    expect((await read(call)).providers[0]).toEqual(
      (status === "unavailable" ? { ...failed, problem } : { ...codexOk, status: "stale", readAt, problem }) as never,
    )
  })

  test("a refused sign-in drops the good reading until a read succeeds", async () => {
    signIns = { openai: codexSignIn("a") }
    const good = replies["/codex/usage"]!
    const call = await openDirectory()
    expect((await read(call)).providers).toEqual([codexOk])

    now += 5 * MINUTE
    const retryAt = now + 5 * MINUTE
    replies["/codex/usage"] = () => json({}, 401)
    const refused = {
      ...codexOk,
      status: "unavailable",
      readAt: null,
      account: { label: "Codex browser", plan: null },
      windows: [],
      balances: [],
      problem: { code: "sign_in_expired", message: "ChatGPT rejected the sign-in", retryAt },
    } as const
    expect((await read(call)).providers).toEqual([refused])

    replies["/codex/usage"] = good
    now = retryAt - 1
    expect((await read(call)).providers).toEqual([refused])
    now = retryAt
    expect((await read(call)).providers).toEqual([{ ...codexOk, readAt: retryAt }])
  })

  test("a refused OpenRouter key is unavailable, and waits out the balance's Retry-After", async () => {
    signIns = { openrouter: keySignIn("k") }
    const call = await openDirectory()
    await read(call)
    now += 5 * MINUTE
    replies["/openrouter/key"] = () => json({}, 401)
    replies["/openrouter/credits"] = () => json({}, 429, { "retry-after": "900" })
    expect((await read(call)).providers).toEqual([
      {
        ...openRouterOk,
        status: "unavailable",
        readAt: null,
        balances: [],
        problem: {
          code: "sign_in_expired",
          message: "OpenRouter rejected the sign-in",
          retryAt: now + 15 * MINUTE,
        },
      },
    ])
  })

  test.each([
    [401, "unavailable", "sign_in_expired", "OpenRouter rejected the sign-in"],
    [403, "stale", "provider_error", "OpenRouter returned 500"],
  ])("an OpenRouter key failing with 500 beside a balance failing with %p is %s", async (credits, status, code, message) => {
    signIns = { openrouter: keySignIn("k") }
    const call = await openDirectory()
    await read(call)
    now += 5 * MINUTE
    replies["/openrouter/key"] = () => json({}, 500)
    replies["/openrouter/credits"] = () => json({}, credits)
    const kept = status === "stale" ? {} : { readAt: null, balances: [] }
    expect((await read(call)).providers).toEqual([
      { ...openRouterOk, status, ...kept, problem: { code, message, retryAt: now + 5 * MINUTE } } as never,
    ])
  })

  test("each read in the server is limited to 10 seconds", () => {
    const limit = spyOn(AbortSignal, "timeout")
    serverRuntime().timeout()
    expect(limit.mock.calls).toEqual([[10_000]])
    limit.mockRestore()
  })

  test("a provider that does not answer in time is a timeout", async () => {
    signIns = { openai: codexSignIn("a") }
    const controller = new AbortController()
    timeout = () => controller.signal
    const { promise, resolve } = Promise.withResolvers<Response>()
    replies["/codex/usage"] = () => {
      controller.abort()
      return promise
    }
    const { providers } = await read(await openDirectory())
    resolve(new Response())
    expect(providers[0]?.problem).toEqual({
      code: "timeout",
      message: "ChatGPT did not answer in time",
      retryAt: START + 5 * MINUTE,
    })
  })

  test("a token refresh that does not finish in time is a timeout", async () => {
    timeout = () => AbortSignal.abort()
    signIns = { openai: { ...codexSignIn("a"), resolve: () => new Promise(() => undefined) } }
    const { providers } = await read(await openDirectory())
    expect([providers[0]?.status, providers[0]?.problem?.code]).toEqual(["error", "timeout"])
  })

  test.each([
    ["Request failed: 400", "unavailable", "sign_in_expired"],
    ["This ChatGPT sign-in has expired or was revoked. Connect again.", "unavailable", "sign_in_expired"],
    ["Request failed: 500", "error", "provider_error"],
    ["fetch failed", "error", "provider_error"],
  ])("a token refresh failing with %p is %s, %s", async (message, status, code) => {
    signIns = {
      openai: {
        ...codexSignIn("a"),
        resolve: async () => {
          throw new Error("authorization", { cause: new Error(message) })
        },
      },
    }
    const { providers } = await read(await openDirectory())
    expect([providers[0]?.status, providers[0]?.problem?.code]).toEqual([status, code] as never)
    expect(requests).toEqual([])
  })
})

describe("kept readings", () => {
  test("a good reading is served for 5 minutes, then read again", async () => {
    signIns = { openai: codexSignIn("a") }
    const call = await openDirectory()
    await read(call)
    now += 5 * MINUTE - 1
    replies["/codex/usage"] = () => json(codexBody(50))
    expect((await read(call)).providers).toEqual([codexOk])
    expect(requests).toHaveLength(1)
    now += 1
    expect((await read(call)).providers[0]?.windows[0]?.usedPercent).toBe(50)
    expect(requests).toHaveLength(2)
  })

  test("simultaneous calls from two directories share one read", async () => {
    signIns = { openai: codexSignIn("a") }
    const [first, second] = [await openDirectory(), await openDirectory()]
    const bodies = await Promise.all([read(first), read(second), read(first)])
    expect(bodies.map((body) => body.providers)).toEqual([[codexOk], [codexOk], [codexOk]])
    expect(requests).toHaveLength(1)
  })

  test("another evaluation of the module shares the server's readings", async () => {
    const copy = "./readings?another-directory"
    const other = (await import(copy)) as typeof import("./readings")
    expect(other.sharedEntries).not.toBe(sharedEntries)
    expect(other.sharedEntries()).toBe(sharedEntries())
  })

  test("an account switch never shows the other account, there or back", async () => {
    const [a, b] = [codexSignIn("a"), codexSignIn("b")]
    replies["/codex/usage"] = () =>
      requests.at(-1)?.headers.get("authorization") === "Bearer access-a" ? json(codexBody()) : json({}, 429)
    const call = await openDirectory()
    signIns = { openai: a }
    expect((await read(call)).providers).toEqual([codexOk])

    signIns = { openai: b }
    const limited = {
      ...codexOk,
      status: "error",
      readAt: null,
      account: { label: "Codex browser", plan: null },
      windows: [],
      balances: [],
      problem: { code: "rate_limited", message: "ChatGPT is limiting requests", retryAt: START + 5 * MINUTE },
    } as const
    expect((await read(call)).providers).toEqual([limited])

    signIns = { openai: a }
    expect((await read(call)).providers).toEqual([codexOk])
    signIns = { openai: b }
    expect((await read(call)).providers).toEqual([limited])
    expect(requests).toHaveLength(2)
  })
})

describe("cooldown", () => {
  /** Reads at each retryAt in turn and returns how long each failure waits, in minutes. */
  async function waits(count: number) {
    const call = await openDirectory()
    const minutes: number[] = []
    for (let index = 0; index < count; index++) {
      const { providers } = await read(call)
      const retryAt = providers[0]?.problem?.retryAt
      if (typeof retryAt !== "number") throw new Error(`failure ${index} carries no retryAt`)
      expect(requests).toHaveLength(index + 1)
      minutes.push((retryAt - now) / MINUTE)
      now = retryAt - 1
      await read(call)
      expect(requests).toHaveLength(index + 1)
      now = retryAt
    }
    return minutes
  }

  test("doubles from 5 minutes to 1 hour", async () => {
    signIns = { openai: codexSignIn("a") }
    replies["/codex/usage"] = () => json({}, 500)
    expect(await waits(6)).toEqual([5, 10, 20, 40, 60, 60])
  })

  test("adds up to 20% jitter", async () => {
    jitter = 0.5
    signIns = { openai: codexSignIn("a") }
    replies["/codex/usage"] = () => json({}, 429)
    expect(await waits(5)).toEqual([5.5, 11, 22, 44, 66])
  })

  test("starts again at 5 minutes after a success", async () => {
    signIns = { openai: codexSignIn("a") }
    let failing = true
    replies["/codex/usage"] = () => (failing ? json({}, 500) : json(codexBody()))
    expect(await waits(2)).toEqual([5, 10])
    failing = false
    const call = await openDirectory()
    expect((await read(call)).providers[0]?.status).toBe("ok")
    now += 5 * MINUTE
    failing = true
    expect((await read(call)).providers[0]?.problem?.retryAt).toBe(now + 5 * MINUTE)
  })

  test.each([
    ["900", 15],
    [new Date(START + 20 * MINUTE).toUTCString(), 20],
    ["1", 5],
  ])("waits for Retry-After %p, and never less than 5 minutes", async (value, minutes) => {
    jitter = 1
    signIns = { openai: codexSignIn("a") }
    replies["/codex/usage"] = () => json({}, 429, { "retry-after": value })
    expect(await waits(1)).toEqual([minutes])
  })
})
