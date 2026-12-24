# Better Auth patches

Keep the web app’s Better Auth packages on the same release. Bun applies these
patches only to the versions listed in the root `patchedDependencies`.

## Checks to preserve when upgrading

- Better Auth 1.7.16 binds email changes to the account that requested them.
  The patch also matches the original address in the database update so two
  overlapping changes cannot both succeed. A stale change skips the update
  hooks and session refresh. Following a change link while signed out does
  not create a session.
- Sign-out must report a failed session lookup or deletion and keep the cookie
  available for retry. A successfully revoked session remains signed out.
- The core patch declares the conditional update overload and keeps Google
  ID token expiry strict despite the new provider clock tolerance.
- The OAuth provider patch preserves the algorithm allowlist and returns
  an inactive introspection result for invalid access tokens.

Run `bun test apps/web/lib/auth/account-lifecycle.test.ts` and the isolated
`--auth`, `--accounts` and `--mcp` suites in `apps/web/scripts/test-account-controls.mjs`.
The MCP test grants include the authorized party claim issued by the provider.

## Worker request isolation

The old static import patch for [Better Auth issue #10315](https://github.com/better-auth/better-auth/issues/10315)
is no longer needed. Core 1.7.16 caches the resolved async storage constructor
and checks the built-in Node module first. It no longer shares a pending
dynamic import across requests.

Keep running `bun run test:auth-worker`. It simulates an import left pending by
a canceled request and checks session reads, password verification, request
isolation and provider authorization state in workerd.
