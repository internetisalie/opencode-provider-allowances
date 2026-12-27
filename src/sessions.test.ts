import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import server from "../server"
import { announcement, command, start, type Session } from "./sessions"

const now = Date.now()
const lead: Session = {
  id: "root", time: { created: now }, metadata: { work: { lane: "project.design", role: "lead" } },
}
const child = { ...lead, id: "child", parentID: lead.id, agent: "general" }
const nested = { ...child, id: "nested", parentID: child.id, agent: "explore" }
const workflow = {
  ...lead, id: "runner",
  metadata: { work: { lane: "project.trial", role: "writer", run: "r", step: "s", item: { id: "EX-1" } } },
}
const host = {
  async get({ sessionID }: { sessionID: string }) {
    const found = [lead, child, nested, workflow].find(s => s.id === sessionID)
    if (!found) throw new Error("unavailable")
    return found
  },
  async list() { return { data: [], cursor: {} } },
}
const expected = (id: string, lane: string, role: string) => [
  "supervisor", "announce", "--harness", "opencode", "--session", id,
  "--lane", lane, "--role", role, "--launched-at", new Date(now).toISOString(),
]

test("lead and workflow roots use creation time, lane and explicit assignments", async () => {
  expect(await announcement(lead, "work", host)).toEqual(expected("root", "project.design", "lead"))
  expect(await announcement(workflow, "work", host)).toEqual([
    ...expected("runner", "project.trial", "writer"), "--item", "EX-1",
  ])
  const missingRole = { ...workflow, metadata: { work: { ...workflow.metadata.work, role: undefined } } }
  expect(await announcement(missingRole, "work", host)).toBeUndefined()
  expect(await announcement(lead, "other", host)).toBe("missing-lane")
})

test("children ignore inherited roles and distinguish parent from root", async () => {
  expect(await announcement(child, "work", host)).toEqual([
    ...expected("child", "project.design", "general"), "--parent-session", "root", "--dispatcher-session", "root",
  ])
  expect(await announcement({ ...nested, metadata: workflow.metadata }, "work", host)).toEqual([
    ...expected("nested", "project.design", "explore"), "--parent-session", "child", "--dispatcher-session", "root",
    "--item", "EX-1",
  ])
})

test("forks and dispatched seats cannot be mistaken for leads", async () => {
  expect(await announcement({ ...lead, fork: { sessionID: "other" } }, "work", host)).toBeUndefined()
  for (const marker of [{ workspace: "/example" }, { dispatcherSessionID: "caller" }]) {
    const seat = { ...lead, metadata: { work: { ...lead.metadata!.work as object, ...marker } } }
    expect(await announcement(seat, "work", host)).toBeUndefined()
  }
})

test("live events overlap a paged scan; failed calls retry on reload only", async () => {
  for (const fail of [true, false]) {
    const calls: string[] = []
    const logs: string[] = []
    const ready = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    const pages: (string | undefined)[] = []
    let subscribed: AbortSignal | undefined
    const stop = start({
      session: {
        ...host,
        async list({ cursor }) {
          pages.push(cursor)
          await ready.promise
          if (!cursor) return { data: [{ ...lead, id: "old", time: { created: 0 } }], cursor: { next: "2" } }
          return { data: [lead, { ...child, parentID: "missing" }, { ...lead, id: "plain", metadata: {} }, nested], cursor: {} }
        },
      },
      event: {
        async *subscribe(options) {
          subscribed = options.signal
          yield { created: now, data: { sessionID: lead.id, metadata: lead.metadata } }
        },
      },
    }, "work", async args => {
      const id = args[args.indexOf("--session") + 1]!
      calls.push(id)
      if (id === lead.id) {
        ready.resolve()
        if (fail) throw new Error("private diagnostic")
      } else if (id === nested.id) done.resolve()
    }, message => logs.push(message))
    await done.promise
    stop()
    expect(subscribed?.aborted).toBe(true)
    expect(calls).toEqual(["root", "nested"])
    expect(pages).toEqual([undefined, "2"])
    expect(logs).toContain("session announcements: skipped 1 without a lane")
    expect(logs).toContain("session announcements: failed for child")
    expect(logs.includes("session announcements: failed for root")).toBe(fail)
    expect(logs.join(" ")).not.toContain("private diagnostic")
  }
})

test("live children retain the agent at creation even if the stored agent changed", async () => {
  const sent = Promise.withResolvers<string[]>()
  const stop = start({
    session: host,
    event: {
      async *subscribe() {
        yield { created: now, data: { sessionID: child.id, parentID: lead.id, agent: "original" } }
      },
    },
  }, "work", async args => sent.resolve(args))
  const args = await sent.promise
  stop()
  expect(args).toEqual([
    ...expected("child", "project.design", "original"), "--parent-session", "root", "--dispatcher-session", "root",
  ])
})

test("live imports use stored creation time and exclude forks and old sessions", async () => {
  const calls: string[][] = []
  const done = Promise.withResolvers<void>()
  const stop = start({
    session: {
      ...host,
      async get({ sessionID: id }) {
        if (id === "fork") return { ...lead, id, fork: { sessionID: "other" } }
        if (id === "old") return { ...lead, id, time: { created: 0 } }
        return lead
      },
    },
    event: {
      async *subscribe() {
        for (const sessionID of ["fork", "old", lead.id]) {
          yield { created: now + 1000, data: { sessionID, metadata: lead.metadata } }
        }
        done.resolve()
      },
    },
  }, "work", async args => { calls.push(args) })
  await done.promise
  stop()
  expect(calls).toEqual([expected("root", "project.design", "lead")])
})

test("simultaneous directory scans share the inventory slot and coalesce overlapping IDs", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const complete = Promise.withResolvers<void>()
  const calls: string[] = []
  let concurrent = 0
  let peak = 0
  const scan = (id: string) => start({
    session: { ...host, async list() { return { data: [{ ...lead, id }], cursor: {} } } },
    event: { async *subscribe() {} },
  }, "work", async args => {
    calls.push(args[args.indexOf("--session") + 1]!)
    peak = Math.max(peak, ++concurrent)
    entered.resolve()
    await release.promise
    concurrent--
    if (calls.includes("second")) complete.resolve()
  })
  const first = scan("first")
  await entered.promise
  const duplicate = scan("first")
  const second = scan("second")
  await new Promise<void>(resolve => setImmediate(resolve))
  release.resolve()
  await complete.promise
  for (const stop of [first, duplicate, second]) stop()
  expect(calls).toEqual(["first", "second"])
  expect(peak).toBe(1)
})

test("only the sending location warns and stopped queued work passes to a replacement", async () => {
  const release = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const warnings: string[] = []
  const scan = (id: string, send: () => Promise<void>) => start({
    session: { ...host, async list() { return { data: [{ ...lead, id }], cursor: {} } } },
    event: { async *subscribe() {} },
  }, "work", send, message => warnings.push(message))
  const fail = async () => { await release.promise; throw new Error() }
  const owner = scan("busy", fail)
  const waiter = scan("busy", fail)
  const queued = scan("queued", fail)
  const replacement = scan("queued", async () => done.resolve())
  await new Promise<void>(resolve => setImmediate(resolve))
  queued()
  release.resolve()
  await done.promise
  for (const stop of [owner, waiter, replacement]) stop()
  expect(warnings).toEqual(["session announcements: failed for busy"])
})

test("command runs in the register and preserves each argument literally", async () => {
  const register = mkdtempSync(join(tmpdir(), "announcements-"))
  try {
    writeFileSync(join(register, "check"), 'test "$1" = "two words" && test "$2" = \'$HOME\'\n')
    await command({ register, executable: "/bin/sh" })(["check", "two words", "$HOME"], new AbortController().signal)
  } finally {
    rmSync(register, { recursive: true })
  }
})

const keys = ["SESSION_ANNOUNCE_BIN", "SESSION_ANNOUNCE_KEY", "SESSION_ANNOUNCE_REGISTER"]
const previous = keys.map(key => process.env[key])
afterEach(() => keys.forEach((key, i) => {
  if (previous[i] === undefined) delete process.env[key]
  else process.env[key] = previous[i]
}))

test("shared bundle: opt-in only and either feature can start alone", async () => {
  for (const key of keys) delete process.env[key]
  let registered = 0
  let subscribed = 0
  const context = {
    options: {},
    http: { register: async () => { registered++ } },
    tool: { transform: async () => {} },
    session: host,
    event: { async *subscribe() { subscribed++ } },
  }
  await server.setup(context as never)
  expect(subscribed).toBe(0)
  process.env.SESSION_ANNOUNCE_BIN = "/bin/false"
  await server.setup(context as never)
  expect(registered).toBe(2)
  expect(subscribed).toBe(0)
  process.env.SESSION_ANNOUNCE_KEY = "work"
  process.env.SESSION_ANNOUNCE_REGISTER = tmpdir()
  const cleanup = await server.setup({ ...context, options: { codexBaseURL: "invalid" } } as never)
  expect(subscribed).toBe(1)
  expect(registered).toBe(2)
  await cleanup?.()
})
