import {
  ReadFailure,
  type Connection,
  type Connections,
  type Problem,
  type ProblemCode,
  type Provider,
  type ProviderAllowance,
  type Reading,
} from "./types"

const KEEP_MS = 5 * 60_000
const MAX_BACKOFF_MS = 60 * 60_000
const JITTER = 0.2
const READ_TIMEOUT_MS = 10_000

const UNAVAILABLE: ReadonlySet<ProblemCode> = new Set<ProblemCode>([
  "credential_unsupported",
  "permission_denied",
  "sign_in_expired",
])

/** What is kept for one provider sign-in. */
interface Entry {
  label: string | null
  reading: (Reading & { readonly readAt: number }) | null
  problem: Problem | null
  failures: number
  nextReadAt: number
  inFlight: Promise<void> | null
}

export type Entries = Map<string, Entry>

export interface Runtime {
  readonly now: () => number
  readonly random: () => number
  readonly timeout: () => AbortSignal
  readonly entries: Entries
}

const SHARED = Symbol.for("@internetisalie/opencode-provider-allowances/entries/v1")

/** OpenCode evaluates a local plugin's modules again for every directory; `globalThis` is one per server process. */
export function sharedEntries(): Entries {
  const store = globalThis as { [SHARED]?: Entries }
  return (store[SHARED] ??= new Map())
}

export const serverRuntime = (): Runtime => ({
  now: Date.now,
  random: Math.random,
  timeout: () => AbortSignal.timeout(READ_TIMEOUT_MS),
  entries: sharedEntries(),
})

/** Reports the active sign-in's allowance, or null when the provider has no sign-in. */
export async function readAllowance(
  provider: Provider,
  connections: Connections,
  runtime: Runtime,
): Promise<ProviderAllowance | null> {
  let connection: Connection | undefined
  try {
    connection = await connections.active(provider.id)
  } catch (cause) {
    return present(provider, unknownSignIn(provider, cause), runtime.now())
  }
  if (!connection) return null
  const entry = entryFor(`${provider.id}:${connectionKey(connection)}`, runtime.entries)
  if (!entry.inFlight && runtime.now() >= entry.nextReadAt)
    entry.inFlight = refresh(entry, { provider, connection, connections, runtime }).finally(() => {
      entry.inFlight = null
    })
  await entry.inFlight
  return present(provider, entry, runtime.now())
}

const connectionKey = (connection: Connection) =>
  connection.type === "credential" ? `credential:${connection.id}` : `env:${connection.name}`

const emptyEntry = (): Entry => ({
  label: null,
  reading: null,
  problem: null,
  failures: 0,
  nextReadAt: 0,
  inFlight: null,
})

function entryFor(key: string, entries: Entries): Entry {
  const existing = entries.get(key)
  if (existing) return existing
  const entry = emptyEntry()
  entries.set(key, entry)
  return entry
}

/** Without the sign-in no kept reading can be chosen, and no provider was called, so there is no wait. */
function unknownSignIn(provider: Provider, cause: unknown): Entry {
  const failure = new ReadFailure("provider_error", `${provider.name}'s active sign-in could not be read`, { cause })
  return { ...emptyEntry(), problem: problem(failure, null) }
}

interface Refresh {
  readonly provider: Provider
  readonly connection: Connection
  readonly connections: Connections
  readonly runtime: Runtime
}

async function refresh(entry: Entry, { provider, connection, connections, runtime }: Refresh): Promise<void> {
  const signal = runtime.timeout()
  try {
    const credential = await resolveSignIn(provider, connections.resolve(connection), signal)
    entry.label = provider.accountLabel(credential)
    const reading = await provider.read({ credential, signal, now: runtime.now })
    entry.reading = { ...reading, readAt: runtime.now() }
    if (reading.failure && reading.failure.code !== "permission_denied") return hold(entry, reading.failure, runtime)
    entry.failures = 0
    entry.nextReadAt = entry.reading.readAt + KEEP_MS
    entry.problem = reading.failure && problem(reading.failure, entry.nextReadAt)
  } catch (error) {
    const failure =
      error instanceof ReadFailure
        ? error
        : new ReadFailure("unexpected_response", `${provider.name} could not be read`, { cause: error })
    if (UNAVAILABLE.has(failure.code)) entry.reading = null
    hold(entry, failure, runtime)
  }
}

function hold(entry: Entry, failure: ReadFailure, runtime: Runtime): void {
  entry.failures += 1
  const backoff = Math.min(KEEP_MS * 2 ** (entry.failures - 1), MAX_BACKOFF_MS) * (1 + JITTER * runtime.random())
  const wait = failure.retryAfterMs === null ? backoff : Math.max(failure.retryAfterMs, KEEP_MS)
  entry.nextReadAt = Math.ceil(runtime.now() + wait)
  entry.problem = problem(failure, entry.nextReadAt)
}

const problem = ({ code, message }: ReadFailure, retryAt: number | null): Problem => ({ code, message, retryAt })

async function resolveSignIn<T>(provider: Provider, resolving: Promise<T | undefined>, signal: AbortSignal): Promise<T> {
  const timedOut = new Promise<never>((_, reject) => {
    const fail = () => reject(new ReadFailure("timeout", `${provider.name}'s sign-in was not ready in time`))
    if (signal.aborted) fail()
    signal.addEventListener("abort", fail, { once: true })
  })
  const refreshed = resolving.catch((error: unknown) => {
    throw signInFailure(provider, error)
  })
  const credential = await Promise.race([refreshed, timedOut])
  if (!credential) throw new ReadFailure("sign_in_expired", `${provider.name}'s sign-in is no longer stored`)
  return credential
}

// OpenCode reports a refused token refresh only in the text of the error's cause.
const REFUSED_REFRESH = /Request failed: 40[013]\b|has expired or was revoked/

function signInFailure(provider: Provider, error: unknown): ReadFailure {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (REFUSED_REFRESH.test(cause.message))
      return new ReadFailure("sign_in_expired", `${provider.name}'s sign-in has expired`, { cause: error })
  return new ReadFailure("provider_error", `${provider.name}'s sign-in could not be refreshed`, { cause: error })
}

function present(provider: Provider, { label, reading, problem }: Entry, now: number): ProviderAllowance {
  return {
    id: provider.id,
    name: provider.name,
    status: status(reading, problem, now),
    readAt: reading?.readAt ?? null,
    account: { label, plan: reading?.plan ?? null },
    windows: reading?.windows ?? [],
    balances: reading?.balances ?? [],
    problem,
  }
}

function status(reading: Entry["reading"], problem: Problem | null, now: number): ProviderAllowance["status"] {
  if (reading) return problem && now - reading.readAt >= KEEP_MS ? "stale" : "ok"
  return problem && UNAVAILABLE.has(problem.code) ? "unavailable" : "error"
}
