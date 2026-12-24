import { ReadFailure } from "./types"

interface JsonRequest {
  readonly provider: string
  readonly url: string
  readonly headers: Record<string, string>
  readonly signal: AbortSignal
  readonly now: () => number
}

export async function getJson(request: JsonRequest): Promise<Record<string, unknown>> {
  const { status, headers, text } = await send(request)
  if (status < 200 || status > 299) throw refusal(request, { status, headers, text })
  const body = parseObject(text)
  if (!body) throw unexpectedResponse(request.provider)
  return body
}

export const unexpectedResponse = (provider: string, cause?: unknown) =>
  new ReadFailure("unexpected_response", `${provider} returned a response this plugin does not understand`, { cause })

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Reads a number or a numeric string; anything else is null. */
export function numeric(value: unknown): number | null {
  if (typeof value === "string" && value.trim() === "") return null
  if (typeof value !== "string" && typeof value !== "number") return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export function difference(total: number | null, part: number | null): number | null {
  if (total === null || part === null) return null
  return Number((total - part).toFixed(6))
}

interface Reply {
  readonly status: number
  readonly headers: Headers
  readonly text: string
}

async function send({ provider, url, headers, signal }: JsonRequest): Promise<Reply> {
  try {
    const response = await fetch(url, { headers, signal, redirect: "manual" })
    return { status: response.status, headers: response.headers, text: await response.text() }
  } catch (cause) {
    if (signal.aborted) throw new ReadFailure("timeout", `${provider} did not answer in time`, { cause })
    throw new ReadFailure("provider_error", `${provider} could not be reached`, { cause })
  }
}

function refusal({ provider, now }: JsonRequest, { status, headers, text }: Reply): ReadFailure {
  if (status < 400) return new ReadFailure("unexpected_response", `${provider} answered with a redirect`)
  if (status === 401 && text.includes("rejected_by_access_enforcement"))
    return new ReadFailure("credential_unsupported", `${provider} does not report allowances for this kind of sign-in`)
  if (status === 401) return new ReadFailure("sign_in_expired", `${provider} rejected the sign-in`)
  if (status === 403) return new ReadFailure("permission_denied", `${provider} does not let this account read it`)
  if (status === 429)
    return new ReadFailure("rate_limited", `${provider} is limiting requests`, {
      retryAfterMs: retryAfter(headers.get("retry-after"), now()),
    })
  return new ReadFailure("provider_error", `${provider} returned ${status}`)
}

function retryAfter(value: string | null, now: number): number | null {
  if (value === null) return null
  const seconds = numeric(value)
  if (seconds !== null) return seconds * 1000
  const date = Date.parse(value)
  return Number.isNaN(date) ? null : date - now
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}
