import type { Cleanup, Context } from "@opencode/plugin/promise/plugin"
import { codexProvider } from "./codex"
import { openRouterProvider } from "./openrouter"
import { readAllowance, serverRuntime, type Runtime } from "./readings"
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
}

export const createPlugin = (runtime: () => Runtime = serverRuntime) => ({
  id: "opencode-provider-allowances",
  setup: async ({ options, integration, http }: PluginContext): Promise<Cleanup | void> => {
    const providers = [
      codexProvider(baseURL(options, "codexBaseURL", CODEX_BASE_URL)),
      openRouterProvider(baseURL(options, "openrouterBaseURL", OPENROUTER_BASE_URL)),
    ]
    const shared = runtime()
    await http.register({
      fetch: (request) => respond(request, () => readAll(providers, integration.connection, shared)),
    })
  },
})

export default createPlugin()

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
