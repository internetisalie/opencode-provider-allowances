import { difference, getJson, isRecord, numeric, unexpectedResponse } from "./request"
import { ReadFailure, type Balance, type Credential, type Provider, type UsageWindow } from "./types"

const NAME = "ChatGPT"
// ChatGPT answers a client it does not recognise with an HTML page and status 200.
const USER_AGENT = "codex_cli_rs/0.157.1"
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

const CODEX_SIGN_INS: Readonly<Record<string, string>> = {
  "chatgpt-browser": "Codex browser",
  "chatgpt-headless": "Codex device code",
}

export const codexProvider = (baseURL: string): Provider => ({
  id: "openai",
  name: NAME,
  accountLabel,
  read: async ({ credential, signal, now }) => {
    if (credential.type !== "oauth" || !Object.hasOwn(CODEX_SIGN_INS, credential.methodID))
      throw new ReadFailure("credential_unsupported", `${NAME} does not report allowances for this kind of sign-in`)
    const accountID = credential.metadata?.accountID
    const body = await getJson({
      provider: NAME,
      url: `${baseURL}/usage`,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${credential.access}`,
        "User-Agent": USER_AGENT,
        ...(typeof accountID === "string" ? { "ChatGPT-Account-Id": accountID } : {}),
      },
      signal,
      now,
    })
    if (!("rate_limit" in body) && !("credits" in body)) throw unexpectedResponse(NAME)
    return {
      plan: typeof body.plan_type === "string" ? body.plan_type : null,
      windows: windows(body.rate_limit),
      balances: [...credits(body.credits), ...spendLimit(body.spend_control)],
      failure: null,
    }
  },
})

function accountLabel(credential: Credential): string {
  if (credential.type === "key") return "API key"
  return CODEX_SIGN_INS[credential.methodID] ?? "ChatGPT"
}

function windows(rateLimit: unknown): UsageWindow[] {
  if (!isRecord(rateLimit)) return []
  return [
    ...usageWindow({ id: "primary", name: "Primary", value: rateLimit.primary_window }),
    ...usageWindow({ id: "secondary", name: "Secondary", value: rateLimit.secondary_window }),
  ]
}

function usageWindow({ id, name, value }: { id: string; name: string; value: unknown }): UsageWindow[] {
  if (!isRecord(value)) return []
  const usedPercent = numeric(value.used_percent)
  const durationMs = milliseconds(value.limit_window_seconds)
  return [
    {
      id,
      label: durationMs === null ? name : durationLabel(durationMs),
      usedPercent,
      remainingPercent: usedPercent === null ? null : Math.max(0, 100 - usedPercent),
      durationMs,
      resetsAt: milliseconds(value.reset_at),
    },
  ]
}

function credits(value: unknown): Balance[] {
  if (!isRecord(value)) return []
  return [
    {
      id: "credits",
      label: "Credits",
      kind: "overage",
      currency: null,
      remaining: numeric(value.balance),
      used: null,
      limit: null,
      unlimited: value.unlimited === true,
      resetsAt: null,
    },
  ]
}

function spendLimit(value: unknown): Balance[] {
  if (!isRecord(value) || !isRecord(value.individual_limit)) return []
  const used = numeric(value.individual_limit.used)
  const limit = numeric(value.individual_limit.limit)
  return [
    {
      id: "individual_limit",
      label: "Spend limit",
      kind: "cap",
      currency: null,
      remaining: difference(limit, used),
      used,
      limit,
      unlimited: false,
      resetsAt: null,
    },
  ]
}

/** Whole milliseconds: the client refuses a response that holds a fraction. */
function milliseconds(seconds: unknown): number | null {
  const value = numeric(seconds)
  return value === null ? null : Math.round(value * 1000)
}

function durationLabel(durationMs: number): string {
  if (durationMs >= DAY_MS && durationMs % DAY_MS === 0) return plural(durationMs / DAY_MS, "day")
  return plural(Number((durationMs / HOUR_MS).toFixed(1)), "hour")
}

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`
