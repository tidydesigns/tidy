# Web app development and self-hosting

For desktop development, see the [desktop guide](../apps/desktop/README.md).

## Local development

You'll need Bun 1.3.14, Git and Docker Compose. Database tests also require
PostgreSQL 17 command-line tools.

```sh
git clone https://github.com/tidydesigns/tidy.git
cd tidy

bun install --frozen-lockfile
docker compose up -d --wait
cp apps/web/.env.example apps/web/.env.local
```

In `apps/web/.env.local`, generate and set `BETTER_AUTH_SECRET` and a separate
`VAULT_ENCRYPTION_KEY`. The encryption key must be a base64-encoded, 32-byte value.

Password accounts require email verification. Before creating an account,
configure your own Cloudflare Email Sending token, account and sender. Disable
email previews that retain verification or password-reset links.

The [environment example](../apps/web/.env.example) lists the available settings.

To close registrations, set `TIDY_WIND_DOWN=1` in the web server environment
(or the web Worker's runtime variables) and restart or redeploy the app.
This shows the notice and blocks new accounts, including social signups.
It also stops new team invitations and resends. Managers can cancel pending
invitations. Existing accounts can still sign in and accept unexpired links
issued before the switch.
Build the static website with `TIDY_WIND_DOWN=1 bun run build:site` and publish
that build to show the same notice there. Registrations are open by default.

To reopen on Cloudflare, explicitly set `"TIDY_WIND_DOWN": "0"` under
`vars` in the private `wrangler.deploy.jsonc` and redeploy the web Worker.
The deploy command uses `--keep-vars`, so omitting the key preserves the
deployed value. Automatically generated Workers CI configs omit this key so
a deploy cannot replay an older setting from the start of the build.
For a standalone web server, set `TIDY_WIND_DOWN=0` and
restart it. Rebuild the static website with `TIDY_WIND_DOWN=0 bun run build:site`
and publish the new build to remove the notice there.

Social sign-in, connectors, analytics, billing and native agents are optional.

Start the app:

```sh
bun dev
```

In another terminal, start realtime collaboration:

```sh
bun dev:realtime
```

Open [localhost:3000](http://localhost:3000).

The local database runs on port `55432`. Fresh databases apply migrations
automatically. For an existing database, apply any missing files from
[`migrations/`](../migrations/README.md). Use a development database and your own
provider accounts. Do not use a production database URL for local commands.

Stop the database with `docker compose down`. Adding `-v` also deletes its data.
See [self-hosting](#self-hosting) before making a deployment public.

## Browser extension

The extension captures webpages for use in Tidy.

```sh
bun run build:extension
```

Open `chrome://extensions`, enable **Developer mode**, then choose
**Load unpacked** and select `apps/extension/.output/chrome-mv3`.

The extension connects to localhost by default. To build it for your own
deployment, set `WXT_BELLA_URL` to your app's HTTPS address.

Use `bun dev:extension` when developing the extension. See the
[extension platform contract](extension-platform.md) for database prerequisites,
recovery behavior, and `bun run test:extension:db`.

## Connect an agent

Tidy's MCP server lets agents work with the same files and designs you edit in
the canvas.

See the [agent plugin guide](../apps/gpt-plugin/README.md) for setup, or the
[native runner guide](../apps/web/agent-runner/README.md) for running agents
alongside Tidy.

## Self-hosting

Tidy's hosted architecture uses Cloudflare Workers, Hyperdrive for PostgreSQL
connections, private R2 storage, Images and Durable Objects for realtime
collaboration.

Copy `apps/web/wrangler.jsonc` to the ignored `apps/web/wrangler.deploy.jsonc`.
Configure your own Worker name, domain, database connection and storage bindings.
Set `WORKER_SELF_REFERENCE` to match the Worker name, and retain the Durable
Object bindings and migration tags.

Follow the [database setup guide](../migrations/README.md). Apply the ordered
migrations and restricted runtime grants before starting the app. Use separate
database accounts for migrations and the running app.

Set `BETTER_AUTH_URL` to your app's HTTPS address. Use
[`apps/web/.env.example`](../apps/web/.env.example) as the configuration reference,
and supply runtime settings and secrets through Cloudflare. Keep secrets out of
Wrangler files and `NEXT_PUBLIC_*` variables.

Provision `BETTER_AUTH_SECRET` as a Worker secret before deployment.
The deployment preflight requires it, disabled
`workers_dev` and preview URLs, and an explicit CPU limit of at most 30 seconds.
The template starts at 10 seconds; validate it against representative workloads.
Provision `PRIVACY_CLEANUP_SECRET` to authenticate scheduled privacy cleanup.
Its absence produces a deployment warning; scheduled cleanup remains unavailable
until it is configured. Manual PostHog deletion is a separate operator process.

Instant personal-data downloads are limited to 8 MB and 10,000 records, with one
export running per Worker isolate. Accounts above either limit receive an error
instead of a partial download. Operators must provide a complete export for those
accounts through their private data-request process.

From the repository root:

```sh
bun run build:worker
TIDY_DEPLOY_CONFIG=./wrangler.deploy.jsonc bun run deploy:worker
```

The configuration path is relative to `apps/web`.

### Worker error source maps

`deploy:worker` first runs Wrangler's final bundling pass locally into
`apps/web/.open-next/deploy/`, with source maps. When
`POSTHOG_UPLOAD_SOURCEMAPS=1` is enabled, it injects a chunk ID and uploads this
final bundle/map pair using the built app version, `POSTHOG_API_KEY`,
`POSTHOG_PROJECT_ID` and `POSTHOG_API_HOST` (EU Cloud by default). Failed or invalid
uploads stop deployment. The credentials are build-only and artifacts are checked
for private environment values before upload.

This explicit artifact-upload switch is independent of error collection:
`--keep-vars` can preserve a server-error binding that is absent from the local
deployment configuration or build environment. Error collection continues to use
its existing runtime switches and consent rules.

The subsequent OpenNext deployment uses `--no-bundle --upload-source-maps`, so
Cloudflare receives the same JavaScript and source map that PostHog received.
Do not replace this with a direct deployment of `worker.ts`: another bundling pass
would remove the injected identifier and invalidate the uploaded positions.
The final maps stay outside `.open-next/assets` and are never public assets.
Next.js's existing browser source-map upload remains separate.

Final Worker maps resolve the Worker wrapper and its imports to their sources;
OpenNext server frames resolve to the generated server handler where the adapter
does not emit an intermediate source map. This preserves accurate generated-code
context without claiming those frames resolve all the way to the original TSX.

Run `bun run test:worker-source-maps` to verify final-bundle injection, unchanged
deployment bytes, and a sanitized exception mapping to its original TypeScript
throw site in the local Cloudflare runtime. This uses synthetic credentials and
a local collector, without sending exceptions or source maps to a provider.

Use separate databases, storage and secrets for preview and production. Preserve
the authentication and encryption secrets when restoring an existing database.

Before accepting user data, test sign-in and workspace access with two users.
Node.js supports local development and bypasses some Worker-specific shared
rate limits. Public Node deployments need equivalent shared rate limits,
private storage and realtime transport.

### MCP benchmarks

Run `bun run bench:mcp` to measure MCP request speed, throughput, database query
counts and response sizes against a disposable local database. These results
do not represent hosted Worker performance.

Run `bun apps/web/scripts/benchmark-visual-preview.ts` for synthetic preview and
variant-validation timings without network or database access. It reports wall
time and process CPU time for preparing views, collecting fonts, checking layout
and exporting 12 selections. Set `PREVIEW_BENCH_ITERATIONS` to change the default
three iterations. These stage measurements exclude authentication, database and
asset reads, font downloads, and final HTML generation; they are not production
request measurements. For V8 measurements, bundle the script with
`bun build --target=node` and run the resulting module with Node.
