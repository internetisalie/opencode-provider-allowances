import type { Context } from "@opencode/plugin/promise/plugin"
import { execFile } from "node:child_process"
import { isAbsolute } from "node:path"
import { promisify } from "node:util"
import { isRecord } from "./request"

const run = promisify(execFile)
const fortnight = 14 * 24 * 60 * 60 * 1000

export interface Settings {
  executable: string
  register: string
}

export interface Session {
  id: string
  parentID?: string
  fork?: unknown
  agent?: string
  time: { created: number }
  metadata?: Record<string, unknown>
}

interface Host {
  session: {
    get(input: { sessionID: string }): Promise<Session>
    list(input: { cursor?: string }): Promise<{ data: Session[]; cursor: { next?: string | null } }>
  }
  event: {
    subscribe(options: { types: ["session.created"]; signal: AbortSignal }): AsyncIterable<{
      data: { sessionID: string; parentID?: string; agent?: string; metadata?: Record<string, unknown> }
    }>
  }
}

type Send = (args: string[], signal: AbortSignal) => Promise<void>

// Modules are evaluated per location. Share one live and one inventory
// command slot across the process, including concurrent location activations.
const slots = Symbol.for("session-announcements/commands/v1")
interface Commands {
  live: Promise<unknown>
  inventory: Promise<unknown>
  active: Map<string, Promise<boolean>>
}

async function schedule(id: string, source: "live" | "inventory", work: () => Promise<boolean>): Promise<void> {
  const global = globalThis as { [slots]?: Commands }
  const commands: Commands = global[slots] ??= {
    live: Promise.resolve(), inventory: Promise.resolve(), active: new Map(),
  }
  const existing = commands.active.get(id)
  if (existing) {
    // Only the owner reports failure. Take over if it stopped before sending.
    if (!(await existing.catch(() => true))) await schedule(id, source, work)
    return
  }
  const task = commands[source].then(work).finally(() => commands.active.delete(id))
  commands.active.set(id, task)
  commands[source] = task.catch(() => {})
  await task
}

const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined

function fields(session: Session, key: string): Record<string, unknown> {
  const value = session.metadata?.[key]
  return isRecord(value) ? value : {}
}

// A fork copies metadata but has no parentID. A child can inherit every
// annotation of its parent, including the parent's role and workflow step.
export async function announcement(
  current: Session,
  key: string,
  sessions: Host["session"],
): Promise<string[] | "missing-lane" | undefined> {
  let root = current
  while (root.parentID) root = await sessions.get({ sessionID: root.parentID })
  if (root.fork) return
  const owner = fields(root, key)
  if (!current.parentID && ("workspace" in owner || "dispatcherSessionID" in owner)) return
  const lane = text(owner.lane)
  if (!lane) return "missing-lane"
  const workflow = "run" in owner && "step" in owner
  const role = current.parentID ? text(current.agent) : workflow ? text(owner.role) : "lead"
  if (!role) return

  const args = [
    "supervisor", "announce", "--harness", "opencode",
    "--session", current.id,
    "--lane", lane,
    "--role", role,
    "--launched-at", new Date(current.time.created).toISOString(),
  ]
  if (current.parentID) {
    args.push("--parent-session", current.parentID, "--dispatcher-session", root.id)
  }
  if (current.parentID || workflow) {
    const item = fields(current, key).item
    const id = isRecord(item) && text(item.id)
    if (id) args.push("--item", id)
  }
  return args
}

export function start(
  host: Host,
  key: string,
  send: Send,
  warn: (message: string) => void = console.warn,
) {
  const controller = new AbortController()
  const { signal } = controller
  const cutoff = Date.now() - fortnight
  const seen = new Set<string>()
  let missing = 0

  async function handle(session: Session, source: "live" | "inventory") {
    const id = session.id
    if (signal.aborted || seen.has(id) || session.fork || session.time.created < cutoff) return
    seen.add(id)
    try {
      const args = await announcement(session, key, host.session)
      if (signal.aborted) return
      if (args === "missing-lane") {
        warn(`session announcements: skipped ${++missing} without a lane`)
      } else if (args) {
        await schedule(id, source, async () => {
          if (signal.aborted) return false
          await send(args, signal)
          return true
        })
      }
    } catch {
      // Never log command arguments, stderr or metadata.
      if (!signal.aborted) warn(`session announcements: failed for ${id}`)
    }
  }

  // One live consumer and one inventory consumer, so slow startup deliveries
  // cannot put a new session behind the whole inventory.
  async function live() {
    const events = host.event.subscribe({ types: ["session.created"], signal })
    for await (const event of events) {
      if (signal.aborted) return
      const { sessionID: id, agent, metadata, parentID } = event.data
      // Imports publish creation events too. Only the committed row carries
      // the original creation time and fork marker. Keep the agent at creation.
      try {
        const { time, fork } = await host.session.get({ sessionID: id })
        await handle({ id, agent, metadata, parentID, time, fork }, "live")
      } catch {
        if (!signal.aborted) warn(`session announcements: failed for ${id}`)
      }
    }
  }

  async function inventory() {
    let cursor: string | undefined
    do {
      const page = await host.session.list({ cursor })
      // Pages are ordered by update time, not creation time.
      for (const session of page.data) {
        if (signal.aborted) return
        await handle(session, "inventory")
      }
      cursor = page.cursor.next ?? undefined
    } while (cursor && !signal.aborted)
  }

  for (const task of [live, inventory]) {
    void task().catch(() => {
      if (!signal.aborted) warn(`session announcements: ${task.name} stopped`)
    })
  }
  return () => controller.abort()
}

export function command(settings: Settings): Send {
  return async (args, signal) => {
    await run(settings.executable, args, {
      cwd: settings.register,
      signal,
      timeout: 15_000,
    })
  }
}

export default {
  id: "session-announcements",
  async setup(host: Context) {
    // Only the server operator selects the executable and working directory.
    const executable = process.env.SESSION_ANNOUNCE_BIN
    const register = process.env.SESSION_ANNOUNCE_REGISTER
    const metadataKey = text(process.env.SESSION_ANNOUNCE_KEY)
    if (!executable || !isAbsolute(executable) || !register || !isAbsolute(register) || !metadataKey) {
      console.warn("session announcements: configure the executable, register directory and metadata key")
      return
    }
    return start(host, metadataKey, command({ executable, register }))
  },
}
