# Code Mode research (2026-11-30)

Facts gathered before designing step 6. Sources: Cloudflare developer docs
(developers.cloudflare.com/agents/api-reference/codemode,
/agents/model-context-protocol/guides/build-codemode-mcp-server,
/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2, /dynamic-workers), the npm
package `@cloudflare/codemode` 0.5.6 (its README and built files were read), and one
local check. Items marked "not verified" were not confirmed by any source.

## What the package offers

- `@cloudflare/codemode` 0.5.6, published 2026-10-29, marked experimental. Its exports
  changed between 0.2 and 0.5.
- `@cloudflare/codemode/mcp` exports `codeMcpServer({ server, executor, description? })`.
  It takes and returns MCP SDK **version 1** types. Cloudflare's version 2 migration guide
  lists it as not yet moved to version 2, with no date, and says to serve its output with
  `createLegacyMcpHandler`. The overload of `createMcpHandler` that accepts version 1
  servers is deprecated and due for removal in the next major release.
- This service uses MCP SDK version 2 (`@modelcontextprotocol/server` 2.4.0). Passing a
  version 2 server to `codeMcpServer` connected and listed tools in a local check, but only
  with version 1 packages installed beside it, and the types do not match. Not a
  supported path.
- The supported building blocks for a version 2 server are in the main entry point:
  `DynamicWorkerExecutor`, `generateTypesFromJsonSchema`, `sanitizeToolName`,
  `truncateResult`. `codeMcpServer` itself is about 100 lines: one tool named `code` with
  input `{ code: string }`, type text built by `generateTypesFromJsonSchema`,
  `executor.execute(code, [{ name: "codemode", fns }])`, result truncated, and
  `isError: true` with text starting "Error: " when the script fails.

## Running the code

- `new DynamicWorkerExecutor({ loader: env.LOADER, timeout, globalOutbound })`. The script
  runs in a separate isolate. `globalOutbound` defaults to `null`, which blocks all network
  access from the script. Default timeout 60 seconds.
- Tool calls travel back to the host Worker by RPC. The functions given as `fns` are
  ordinary closures in the host, so the per-request account binding keeps working, and
  every existing handler check (`agent`, `key`) still runs. Cloudflare says to enforce
  authorization inside the handlers; the sandbox is not a permission boundary.
- A tool result that is JSON text reaches the script as a parsed object. A tool result
  with `isError` becomes a thrown error inside the script, which the script can catch.
- The final answer is cut at about 24,000 characters (about 6,000 tokens) and marked
  `--- TRUNCATED ---`.

## Platform

- Wrangler: `"worker_loaders": [{ "binding": "LOADER" }]`, with the `nodejs_compat` flag.
- "Dynamic Workers are currently only available on the Workers Paid plan." 1,000 unique
  Dynamic Workers a month are included, then $0.002 per Dynamic Worker per day, with
  requests and CPU billed at the standard rates.
- Limits: 4 Dynamic Workers with requests in flight per Worker request, 10 per Durable
  Object.
- Not verified: whether the feature is labelled beta or generally available; whether a
  deploy needs an extra API token permission; whether the binding works in local tests.
  The package README shows a custom executor for non-Worker environments, which is the
  seam for unit tests: inject a fake executor.

## What the model sees

- One tool, `code`, taking one string. Its description carries the generated TypeScript
  declarations for every underlying tool, plus instructions to write one async arrow
  function in plain JavaScript. The description can be replaced.
- On-demand discovery (`codemode.search`, `codemode.describe`) exists only in the newer
  durable runtime, which needs a Durable Object; `codeMcpServer` does not use it.
- No built-in way to offer plain tools and the code tool together, and no documented
  fallback. It is straightforward to build: one route with the code tool, one with the
  plain tools, both sharing the handlers.

## Consequences for this project

1. Build the `code` tool directly on MCP SDK version 2 with `DynamicWorkerExecutor`,
   rather than use the version 1 helper.
2. The plugin's hooks match on tool names. Inside Code Mode the client sees only `code`,
   so a hook cannot see a `register` call made inside a script (inferred from how the
   tool is built; not documented). `register`, `remove_agent` and `email_attachments`
   therefore have to stay plain tools next to `code`, or the wake link, sign-off and
   attachment saving stop working.
3. Keep a plain-tools route as the fallback, chosen by a stage setting.
4. Needs the Workers Paid plan and has a small per-day charge; Colton to confirm the
   plan, and the first staging deploy with the binding is the test of token permissions.
5. Unit tests use a fake executor; the real loader is proven on staging.
