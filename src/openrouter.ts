import { difference, getJson, isRecord, numeric, unexpectedResponse } from "./request"
import { ReadFailure, type Balance, type Provider, type ReadContext } from "./types"

const NAME = "OpenRouter"
const KEY_LABEL = "API key"

export const openRouterProvider = (baseURL: string): Provider => ({
  id: "openrouter",
  name: NAME,
  accountLabel: (credential) => (credential.type === "key" ? KEY_LABEL : NAME),
  read: async (context) => {
    const [cap, prepaid] = await Promise.allSettled([
      readData(`${baseURL}/key`, context).then((data) => keyCap(data, context.now())),
      readData(`${baseURL}/credits`, context).then(prepaidBalance),
    ])
    if (cap.status === "rejected" && prepaid.status === "rejected") throw bothFailed(cap.reason, prepaid.reason)
    const rejected = [cap, prepaid].find((result) => result.status === "rejected")
    return {
      plan: null,
      windows: [],
      balances: [cap, prepaid].flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
      failure: rejected ? asFailure(rejected.reason) : null,
    }
  },
})

async function readData(url: string, { credential, signal, now }: ReadContext): Promise<Record<string, unknown>> {
  if (credential.type !== "key")
    throw new ReadFailure("credential_unsupported", `${NAME} does not report allowances for this kind of sign-in`)
  const headers = { Accept: "application/json", Authorization: `Bearer ${credential.key}` }
  const { data } = await getJson({ provider: NAME, url, headers, signal, now })
  if (!isRecord(data)) throw unexpectedResponse(NAME)
  return data
}

function keyCap(data: Record<string, unknown>, now: number): Balance[] {
  if (!("limit" in data)) throw unexpectedResponse(NAME)
  const limit = numeric(data.limit)
  if (limit === null) return []
  const remaining = numeric(data.limit_remaining)
  return [
    {
      id: "key",
      label: "Key limit",
      kind: "cap",
      currency: "USD",
      remaining,
      used: difference(limit, remaining),
      limit,
      unlimited: false,
      resetsAt: nextReset(data.limit_reset, now),
    },
  ]
}

function prepaidBalance(data: Record<string, unknown>): Balance[] {
  const limit = numeric(data.total_credits)
  const used = numeric(data.total_usage)
  if (limit === null || used === null) throw unexpectedResponse(NAME)
  return [
    {
      id: "account",
      label: "Prepaid balance",
      kind: "prepaid",
      currency: "USD",
      remaining: difference(limit, used),
      used,
      limit,
      unlimited: false,
      resetsAt: null,
    },
  ]
}

// OpenRouter resets key limits at midnight UTC, and its weeks start on Monday.
function nextReset(period: unknown, now: number): number | null {
  const date = new Date(now)
  const [year, month, day] = [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
  if (period === "daily") return Date.UTC(year, month, day + 1)
  if (period === "weekly") return Date.UTC(year, month, day + 7 - ((date.getUTCDay() + 6) % 7))
  if (period === "monthly") return Date.UTC(year, month + 1, 1)
  return null
}

// A 403 is not a refused sign-in: `/credits` gives it to a working key without account access.
const refusedSignIn = ({ code }: ReadFailure) => code === "sign_in_expired" || code === "credential_unsupported"

function bothFailed(key: unknown, credits: unknown): ReadFailure {
  const failures = [asFailure(key), asFailure(credits)] as const
  const reported = failures.find(refusedSignIn) ?? failures[0]
  const waits = failures.map((failure) => failure.retryAfterMs).filter((wait) => wait !== null)
  return new ReadFailure(reported.code, reported.message, {
    retryAfterMs: waits.length ? Math.max(...waits) : null,
    cause: reported,
  })
}

const asFailure = (reason: unknown) => (reason instanceof ReadFailure ? reason : unexpectedResponse(NAME, reason))
