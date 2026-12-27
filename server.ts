import type { Context } from "@opencode/plugin/promise/plugin"
import allowances, { type PluginContext } from "./src/plugin"
import sessions from "./src/sessions"

// Keep the original setup (including its errors) on hosts without announcements.
export default {
  id: allowances.id,
  async setup(host: Context & PluginContext) {
    if (!process.env.SESSION_ANNOUNCE_BIN) return allowances.setup(host)
    const [readings, announcements] = await Promise.allSettled([
      allowances.setup(host),
      sessions.setup(host),
    ])
    if (readings.status === "rejected") console.warn("provider allowances: setup failed")
    if (announcements.status === "rejected") console.warn("session announcements: setup failed")
    return async () => {
      if (announcements.status === "fulfilled") announcements.value?.()
      if (readings.status === "fulfilled") await readings.value?.()
    }
  },
}
