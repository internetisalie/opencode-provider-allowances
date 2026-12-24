import type { Context } from "@opencode/plugin/promise/plugin"

export type Connections = Pick<Context["integration"]["connection"], "active" | "resolve">
export type Connection = NonNullable<Awaited<ReturnType<Connections["active"]>>>
export type Credential = NonNullable<Awaited<ReturnType<Connections["resolve"]>>>

export type UnavailableCode = "credential_unsupported" | "permission_denied" | "sign_in_expired"
export type ErrorCode = "rate_limited" | "timeout" | "provider_error" | "unexpected_response"
export type ProblemCode = UnavailableCode | ErrorCode

export interface UsageWindow {
  readonly id: string
  readonly label: string
  readonly usedPercent: number | null
  readonly remainingPercent: number | null
  readonly durationMs: number | null
  readonly resetsAt: number | null
}

export interface Balance {
  readonly id: string
  readonly label: string
  readonly kind: "prepaid" | "overage" | "cap"
  readonly currency: string | null
  readonly remaining: number | null
  readonly used: number | null
  readonly limit: number | null
  readonly unlimited: boolean
  readonly resetsAt: number | null
}

export interface Problem {
  readonly code: ProblemCode
  readonly message: string
  readonly retryAt: number | null
}

export interface ProviderAllowance {
  readonly id: string
  readonly name: string
  readonly status: "ok" | "stale" | "unavailable" | "error"
  readonly readAt: number | null
  readonly account: { readonly label: string | null; readonly plan: string | null }
  readonly windows: readonly UsageWindow[]
  readonly balances: readonly Balance[]
  readonly problem: Problem | null
}

export interface AllowancesResponse {
  readonly version: 1
  readonly providers: readonly ProviderAllowance[]
}

/** `cause` can hold provider text, so it is never logged or returned. */
export class ReadFailure extends Error {
  readonly retryAfterMs: number | null

  constructor(
    readonly code: ProblemCode,
    message: string,
    { retryAfterMs = null, cause }: { readonly retryAfterMs?: number | null; readonly cause?: unknown } = {},
  ) {
    super(message, { cause })
    this.retryAfterMs = retryAfterMs
  }
}

export interface Reading {
  readonly plan: string | null
  readonly windows: readonly UsageWindow[]
  readonly balances: readonly Balance[]
  /** Set when part of the reading could not be read. */
  readonly failure: ReadFailure | null
}

export interface ReadContext {
  readonly credential: Credential
  readonly signal: AbortSignal
  readonly now: () => number
}

export interface Provider {
  readonly id: string
  readonly name: string
  readonly accountLabel: (credential: Credential) => string
  readonly read: (context: ReadContext) => Promise<Reading>
}
