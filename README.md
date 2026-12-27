# opencode-provider-allowances

An OpenCode server plugin that reports the plan, usage windows, resets and balances of the account
OpenCode is using at each model provider.

## Agent tool

The server plugin registers `provider_allowances` with OpenCode. It works with
Desktop closed. Call it with `{}` for all signed-in providers, or request a
single provider with `{"provider":"openai"}` or `{"provider":"openrouter"}`.
Only the requested providers are queried. The tool rejects unknown providers
and extra fields such as `providers` or `account` before looking up any sign-in.

The tool returns JSON text with the same version, usage windows and balances
as the HTTP route below. It includes the plan and omits the account label.
Agents with access to the tool can see usage and financial balances. A missing
sign-in gives no entry for that provider. An empty list does not mean the
account has exhausted its allowance.

Check `status`, `readAt` and `problem` before reporting a figure. A `stale`
reading is the last successful measurement. `unavailable` and `error` have
no usable reading. For a partial result, report only the figures present.

## HTTP route

`GET /api/plugins/opencode-provider-allowances/allowances`, behind the server's password, returns
`{ "version": 1, "providers": [...] }`. `src/types.ts` defines the response. Times are epoch
milliseconds, and a value the provider did not give is null.

| Provider | Sign-ins it can read | What it reports |
|---|---|---|
| `openai` | Codex browser and Codex device code | plan, usage windows, credits, individual spend limit |
| `openrouter` | API key, stored or from the environment | the key's own limit, the prepaid balance |

Only the sign-in OpenCode has active is read. One the provider refuses is reported as `unavailable`,
with no earlier reading.
A provider with no sign-in is left out, and so is an OpenRouter key set only as `apiKey` in the
OpenCode configuration.

## When a provider is called

- Only when the tool or route is called. They share in-flight requests and an
  in-memory cache across every project directory in the server process. Each
  sign-in is queried at most once in 5 minutes.
- After a failure, not before `retryAt`: `Retry-After` when a 429 carries it, and otherwise 5 minutes,
  doubling to 1 hour, plus up to 20%. Never less than 5 minutes.
- When a provider could not be read at all, its last good reading is returned as `stale`, with its own
  `readAt`, unless the provider refused the sign-in.
- When only one of OpenRouter's two figures could be read, the entry is `ok`, shows that figure and
  carries the problem. The earlier value of the other figure is not shown. If the next read is more
  than 5 minutes away, the entry becomes `stale` once the figure is 5 minutes old.

Readings are kept in memory, so a server restart clears them.

## Options

| Option | Default |
|---|---|
| `codexBaseURL` | `https://chatgpt.com/backend-api/codex` |
| `openrouterBaseURL` | `https://openrouter.ai/api/v1` |

The sign-in is sent to these addresses. Change them only to test against a stand-in. A value that is
not an absolute http or https URL stops the plugin from starting.

## Development

`bun install`, `bun test` and `bun run typecheck`.

## Optional session announcements

The same `server.js` bundle can notify a local command about new sessions. Leave
`SESSION_ANNOUNCE_BIN` unset to keep the original allowances-only behavior. To
enable announcements, set these variables in the server environment:

| Variable | Value |
| --- | --- |
| `SESSION_ANNOUNCE_BIN` | Absolute path of the executable implementing `supervisor announce` |
| `SESSION_ANNOUNCE_REGISTER` | Absolute working directory for resolving item IDs |
| `SESSION_ANNOUNCE_KEY` | Session metadata key containing the lane, role and optional item |

The command receives `--harness opencode`, `--session`, `--lane`, `--role`,
`--launched-at` (UTC creation time), and where applicable `--parent-session`,
`--dispatcher-session` and `--item`. It must tolerate identical repeats. It runs
as the server user and must be trusted. No message content is read.

Roots with a lane are leads unless marked by `run` and `step`, which require
an explicit role. Children use their own agent and their root's lane. Assigned
sessions can state an `item.id`. Forks and roots already marked by `workspace`
or `dispatcherSessionID` are excluded. Missing lanes are counted in the log.

Each activation listens for creation events at its location and scans the last
14 days of sessions across locations once. A command failure logs a warning;
the next activation retries eligible sessions. The source package also exports
`./sessions` for standalone use. Enable only one entry for announcements.

## Release the plugin image

The **Payload image** workflow builds a local linux/amd64 OCI image on pull requests. The
scratch image contains only the bundled `server.js` and its ESM `package.json` at the root.
Anyone who pulls the public image can read the JavaScript.

1. Confirm CI passed on the merged `main` commit. Review the bundle and image layers before
   the first release. Check that they exclude source maps, source files, tests and build state.
2. Prefix the version in the repository's `package.json` with `v`. For example, `0.1.0` uses
   `v0.1.0`. Use stable `vMAJOR.MINOR.PATCH` tags with no leading zeros, prerelease suffixes
   or build metadata. Check that the tag is unused in Git and GHCR.
3. Push that Git tag on the verified commit. The workflow publishes only
   `ghcr.io/internetisalie/opencode-provider-allowances:<tag>`. The OCI version label drops the
   leading `v`; the revision label records the full commit SHA. Keep the repository private
   and leave npm unpublished.
4. GHCR package visibility applies to all versions. If public access is needed, obtain operator
   authorization to expose all versions, including any existing private versions, before making
   only this GHCR package public. Keep the source repository private. Pull from a clean client
   without credentials. Verify the platform, labels, files and plugin import before selecting the
   image for the stack. Stop if anonymous access is unavailable.

The publisher refuses an existing tag. Only an authenticated lookup reporting the exact image
reference as missing allows a push. If access fails or the result is unclear, resolve the failure
and check GHCR before retrying. Re-run an unpublished release at the same version. If a fix
requires moving the Git tag, obtain operator approval first. Never replace a published image;
for changed bytes, bump the version in `package.json` and release the matching new tag.
