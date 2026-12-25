import type { Cleanup, Context } from "@opencode/plugin/promise/plugin"
import { codexProvider } from "./codex"
import { openRouterProvider } from "./openrouter"
import { readAllowance, serverRuntime, type Runtime } from "./readings"
import { isRecord } from "./request"
import type { AllowancesResponse, Connections, Provider, ProviderAllowance } from "./types"

const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"

/** The fork's `http` domain, which no published `@opencode/plugin` declares. */
interface HttpDomain {
  readonly register: (handler: {
    readonly fetch: (request: Request) => Response | Promise<Response>
  }) => Promise<{ readonly dispose: () => Promise<void> }>
}

export interface PluginContext {
  readonly options: Context["options"]
  readonly integration: { readonly connection: Connections }
  readonly http: HttpDomain
  readonly tool: Pick<Context["tool"], "transform">
}

export const createPlugin = (runtime: () => Runtime = serverRuntime) => ({
  id: "opencode-provider-allowances",
  setup: async ({ options, integration, http, tool }: PluginContext): Promise<Cleanup | void> => {
    const providers = [
      codexProvider(baseURL(options, "codexBaseURL", CODEX_BASE_URL)),
      openRouterProvider(baseURL(options, "openrouterBaseURL", OPENROUTER_BASE_URL)),
    ]
    const shared = runtime()
    const read = (selected: readonly Provider[] = providers) => readAll(selected, integration.connection, shared)
    await http.register({ fetch: (request) => respond(request, read) })
    await tool.transform((tools) => {
      tools.add({
        name: "provider_allowances",
        description:
          "Read usage windows, reset times and balances for ChatGPT (openai) and OpenRouter. Pass {} for all signed-in providers. The only accepted field is provider. Times are Unix milliseconds.",
        input: {
          type: "object",
          properties: { provider: { type: "string", enum: ["openai", "openrouter"] } },
          // Keep unknown keys through OpenCode's input repair and decoding so selectProviders
          // can reject them. Otherwise a typo like { providers: ["openai"] } becomes {}.
          additionalProperties: true,
        },
        execute: async (input) => {
          const selected = selectProviders(input, providers)
          try {
            const { version, providers: readings } = await read(selected)
            return { content: JSON.stringify({ version, providers: readings.map(toolReading) }) }
          } catch {
            throw new Error("Could not read provider allowances")
          }
        },
      })
    })
  },
})

export default createPlugin()

function selectProviders(input: unknown, providers: readonly Provider[]): readonly Provider[] {
  if (!isRecord(input) || Object.keys(input).some((key) => key !== "provider"))
    throw new Error("Expected an object with an optional provider")
  const { provider } = input
  if (provider === undefined) return providers
  if (provider !== "openai" && provider !== "openrouter") throw new Error("Expected provider to be openai or openrouter")
  return providers.filter(({ id }) => id === provider)
}

function toolReading({ id, name, status, readAt, account, windows, balances, problem }: ProviderAllowance) {
  return { id, name, status, readAt, account: { plan: account.plan }, windows, balances, problem }
}

function baseURL(options: PluginContext["options"], name: string, fallback: string): string {
  const value: unknown = options[name]
  if (value === undefined) return fallback
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || !URL.canParse(value))
    throw new Error(`The option ${name} is not valid: remove it, or give an absolute http or https URL`)
  return value.replace(/\/+$/, "")
}

async function respond(request: Request, read: () => Promise<AllowancesResponse>): Promise<Response> {
  if (new URL(request.url).pathname !== "/allowances") return Response.json({ error: "Not found" }, { status: 404 })
  if (request.method !== "GET")
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { allow: "GET" } })
  return Response.json(await read())
}

async function readAll(
  providers: readonly Provider[],
  connections: Connections,
  runtime: Runtime,
): Promise<AllowancesResponse> {
  const readings = await Promise.all(providers.map((provider) => readAllowance(provider, connections, runtime)))
  return { version: 1, providers: readings.filter((reading): reading is ProviderAllowance => reading !== null) }
}
