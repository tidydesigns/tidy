import { afterAll, beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { generateKeyPair, exportJWK, SignJWT, decodeJwt } from "jose";
import { db } from "./db";
import {
  verificationCallbackPath,
  authReturnPath,
  closedSignupLoginPath,
  socialSignInError,
} from "./auth-return-path";

// The harness owns this entire disposable cluster. Never run fixtures against
// an environment file's database or an existing local development database.
const url = process.env.AUTH_TEST_DATABASE_URL;
const enabled = Boolean(
  url &&
  url === process.env.DATABASE_URL &&
  new URL(url).hostname === "127.0.0.1" &&
  new URL(url).pathname === "/tidy_auth_test",
);
const integration = enabled ? test : test.skip;
mock.module("server-only", () => ({}));
let auth: (typeof import("./auth"))["auth"];
const env: Record<string, string | undefined> = process.env;
const keys = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "AUTH_GITHUB_CLIENT_ID",
  "AUTH_GITHUB_CLIENT_SECRET",
  "CLOUDFLARE_EMAIL_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "AUTH_EMAIL_FROM",
  "TIDY_WIND_DOWN",
];
const originalEnvironment = new Map(keys.map((key) => [key, env[key]]));
const originalFetch = globalThis.fetch;
let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
let deliveries: { to: string[]; subject: string; text: string }[] = [];
let mailStatus = 200;
let identity = { email: "designer@example.test", verified: true, subject: "test-provider-user" };
let signingKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let jwk: Awaited<ReturnType<typeof exportJWK>>;
let googleAudience = "test-google-client";
let googleTokenProblem: "signature" | "issuer" | "expired" | null = null;
let tokenRequests: URLSearchParams[] = [];
let nonce: string | undefined;
const origin = "http://localhost:3000";
const password = "disposable-auth-test-password";

function cookie(headers: Headers) {
  return headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}
function mailUrl() {
  const link = deliveries.at(-1)?.text.match(/https?:\/\/\S+/)?.[0];
  if (!link) throw new Error("Expected a verification link in the test inbox.");
  return new URL(link);
}
async function signUp(email = identity.email, next = "/onboarding/organization") {
  return auth.api.signUpEmail({
    body: { name: "Designer", email, password, callbackURL: verificationCallbackPath(next) },
    returnHeaders: true,
  });
}
async function verify() {
  return auth.api.verifyEmail({
    query: { token: mailUrl().searchParams.get("token")! },
    returnHeaders: true,
  });
}
async function startSocial(provider: "google" | "github", next = "/accept-invitation/test-invite") {
  const result = await auth.api.signInSocial({
    body: { provider, callbackURL: next, newUserCallbackURL: next, errorCallbackURL: "/login" },
    returnHeaders: true,
  });
  const target = new URL(result.response.url!);
  nonce = target.searchParams.get("nonce") ?? undefined;
  return { target, cookie: cookie(result.headers) };
}
async function finishSocial(
  provider: "google" | "github",
  start: Awaited<ReturnType<typeof startSocial>>,
  state = start.target.searchParams.get("state")!,
) {
  return auth.handler(
    new Request(
      `${origin}/api/auth/callback/${provider}?code=test-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: start.cookie } },
    ),
  );
}

beforeAll(async () => {
  if (!enabled) return;
  env.TIDY_WIND_DOWN = "0";
  env.GOOGLE_CLIENT_ID = "test-google-client";
  env.GOOGLE_CLIENT_SECRET = "test-google-secret";
  env.AUTH_GITHUB_CLIENT_ID = "test-github-client";
  env.AUTH_GITHUB_CLIENT_SECRET = "test-github-secret";
  env.CLOUDFLARE_EMAIL_API_TOKEN = "test-mail-key";
  env.CLOUDFLARE_ACCOUNT_ID = "auth-test";
  env.AUTH_EMAIL_FROM = "Tidy <accounts@example.test>";
  const pair = await generateKeyPair("RS256", { extractable: true });
  signingKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "test-google-key", alg: "RS256", use: "sig" };
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const target = input instanceof Request ? input.url : String(input);
        if (
          target === "https://api.cloudflare.com/client/v4/accounts/auth-test/email/sending/send"
        ) {
          const delivery = JSON.parse(String(init?.body));
          deliveries.push(delivery);
          return Response.json(
            mailStatus === 200
              ? { success: true, result: { delivered: delivery.to } }
              : { success: false },
            { status: mailStatus },
          );
        }
        if (target === "https://oauth2.googleapis.com/token") {
          tokenRequests.push(new URLSearchParams(String(init?.body)));
          const idToken = await new SignJWT({
            sub: identity.subject,
            email: identity.email,
            email_verified: identity.verified,
            name: "Google Designer",
            ...(nonce ? { nonce } : {}),
          })
            .setProtectedHeader({ alg: "RS256", kid: "test-google-key" })
            .setIssuer(
              googleTokenProblem === "issuer"
                ? "https://other-issuer.example"
                : "https://accounts.google.com",
            )
            .setAudience(googleAudience)
            .setIssuedAt()
            .setExpirationTime(
              googleTokenProblem === "expired" ? Math.floor(Date.now() / 1000) - 10 : "1h",
            )
            .sign(
              googleTokenProblem === "signature"
                ? (await generateKeyPair("RS256")).privateKey
                : signingKey,
            );
          return Response.json({
            access_token: "test-google-access-token",
            token_type: "Bearer",
            expires_in: 3600,
            id_token: idToken,
          });
        }
        if (target === "https://www.googleapis.com/oauth2/v3/certs")
          return Response.json({ keys: [jwk] });
        if (target === "https://github.com/login/oauth/access_token") {
          tokenRequests.push(new URLSearchParams(String(init?.body)));
          return Response.json({
            access_token: "test-github-access-token",
            token_type: "bearer",
            scope: "read:user,user:email",
          });
        }
        // GitHub's public profile has no address; exercise private primary email lookup.
        if (target === "https://api.github.com/user")
          return Response.json({
            id: identity.subject,
            login: "designer",
            name: "GitHub Designer",
            email: null,
          });
        if (target === "https://api.github.com/user/emails")
          return Response.json([
            {
              email: identity.email,
              primary: true,
              verified: identity.verified,
              visibility: "private",
            },
          ]);
        if (target === `${origin}/api/auth/jwks`) return auth.handler(new Request(target));
        throw new Error(
          `Unexpected network request in isolated auth tests: ${new URL(target).origin}`,
        );
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  await db.query("drop schema public cascade; create schema public");
  for (const file of [
    "schema.sql",
    "schema-organization.sql",
    "schema-vault.sql",
    "schema-mcp.sql",
  ]) {
    await db.query(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  }
  ({ auth } = await import("./auth"));
});
beforeEach(async () => {
  if (!enabled) return;
  await db.query('truncate "user", "verification" cascade');
  deliveries = [];
  mailStatus = 200;
  tokenRequests = [];
  identity = { email: "designer@example.test", verified: true, subject: "test-provider-user" };
  googleAudience = "test-google-client";
  googleTokenProblem = null;
});
afterAll(async () => {
  if (!enabled) return;
  fetchMock.mockRestore();
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  await db.end();
});

integration("wind-down blocks new accounts but preserves existing sign-in", async () => {
  const { createAuth } = await import("./auth");
  const existing = await signUp();
  await verify();
  deliveries = [];
  const providers = ["google", "github"] as const;
  for (const provider of providers) {
    identity.email = `existing-${provider}@example.test`;
    const signup = await finishSocial(provider, await startSocial(provider));
    expect(signup.headers.get("location")).toBe("/accept-invitation/test-invite");
  }
  const open = auth;
  try {
    env.TIDY_WIND_DOWN = "1";
    auth = createAuth();
    await expect(
      signUp("new@example.test", "/accept-invitation/test-invite"),
    ).rejects.toMatchObject({
      body: { code: "EMAIL_PASSWORD_SIGN_UP_DISABLED" },
    });
    expect(
      (await auth.api.signInEmail({ body: { email: existing.response.user.email, password } })).user
        .id,
    ).toBe(existing.response.user.id);
    for (const provider of providers) {
      identity.email = `existing-${provider}@example.test`;
      identity.subject = "test-provider-user";
      const login = await finishSocial(provider, await startSocial(provider));
      const session = await auth.api.getSession({
        headers: new Headers({ cookie: cookie(login.headers) }),
      });
      expect(session?.user.email).toBe(identity.email);
      identity.subject = "new-provider-user";
      identity.email = `new-${provider}@example.test`;
      const response = await finishSocial(provider, await startSocial(provider));
      const target = new URL(response.headers.get("location")!, origin);
      expect(target.searchParams.get("error")).toBe("signup_disabled");
      expect(cookie(response.headers)).not.toContain("session_token");
    }
    expect(deliveries).toHaveLength(0);
    expect((await db.query('select email from "user"')).rowCount).toBe(3);
  } finally {
    auth = open;
    env.TIDY_WIND_DOWN = "0";
  }
});

integration("sign-up sends a one-hour verification link and creates no session", async () => {
  const result = await signUp();
  expect(result.response.user.emailVerified).toBe(false);
  expect(result.response.token).toBeNull();
  expect(cookie(result.headers)).not.toContain("session_token");
  expect((await db.query('select * from "session"')).rowCount).toBe(0);
  expect(deliveries).toHaveLength(1);
  const link = mailUrl();
  expect(link.pathname).toBe("/api/auth/verify-email");
  expect(link.searchParams.get("callbackURL")).toBe(
    verificationCallbackPath("/onboarding/organization"),
  );
  const payload = decodeJwt(link.searchParams.get("token")!);
  expect(payload.exp! - payload.iat!).toBe(3600);
  expect(await auth.api.getSession({ headers: new Headers() })).toBeNull();
});

integration(
  "password sign-in resends verification and cannot create a session before verification",
  async () => {
    await signUp();
    await expect(
      auth.api.signInEmail({
        body: { email: identity.email, password, callbackURL: verificationCallbackPath("/") },
      }),
    ).rejects.toMatchObject({ body: { code: "EMAIL_NOT_VERIFIED" } });
    expect(deliveries).toHaveLength(2);
    expect((await db.query('select * from "session"')).rowCount).toBe(0);
    await expect(
      auth.api.signInEmail({ body: { email: identity.email, password: "wrong-password" } }),
    ).rejects.toBeDefined();
    expect(deliveries).toHaveLength(2);
  },
);

integration("verification signs in and preserves invitation and MCP destinations", async () => {
  for (const next of [
    "/accept-invitation/test-invite",
    "/mcp/consent?client_id=test&scope=mcp%3Aread",
  ]) {
    await db.query('truncate "user" cascade');
    await signUp(identity.email, next);
    const link = mailUrl();
    const response = await auth.handler(new Request(link));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(verificationCallbackPath(next));
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: cookie(response.headers) }),
    });
    expect(session?.user).toMatchObject({ email: identity.email, emailVerified: true });
    expect(
      (await auth.api.signInEmail({ body: { email: identity.email, password } })).user.id,
    ).toBe(session!.user.id);
  }
});

integration(
  "native invitation lists require a current verified manager for the selected workspace",
  async () => {
    const account = await signUp();
    const verified = await verify();
    const headers = new Headers({ cookie: cookie(verified.headers) });
    const userId = account.response.user.id;
    await db.query(`insert into organization (id,name,slug,"createdAt") values
    ('list-org','Invitation list','invitation-list',now()),
    ('other-list-org','Other workspace','other-invitation-list',now())`);
    await db.query(
      `insert into member (id,"userId","organizationId",role,"createdAt")
    values ('list-member',$1,'list-org','owner',now());`,
      [userId],
    );
    await db.query(
      `insert into invitation (id,"organizationId",email,role,status,"expiresAt","inviterId")
    values ('list-invite','list-org','private-recipient@example.test','viewer','pending',now()+interval '1 day',$1)`,
      [userId],
    );
    await db.query('update session set "activeOrganizationId"=$1 where "userId"=$2', [
      "list-org",
      userId,
    ]);
    const list = (query = "") =>
      auth.handler(
        new Request(`${origin}/api/auth/organization/list-invitations${query}`, { headers }),
      );

    for (const role of ["owner", "admin", "viewer", "editor", "member"]) {
      await db.query("update member set role=$1 where id='list-member'", [role]);
      const allowed = role === "owner" || role === "admin";
      for (const query of ["?organizationId=list-org", "", "?organizationId="]) {
        const response = await list(query);
        expect(response.status).toBe(allowed ? 200 : 403);
        const body = await response.json();
        if (allowed) {
          if (!Array.isArray(body)) throw new Error("Expected an invitation list.");
          expect(body.map((row: { id: string }) => row.id)).toEqual(["list-invite"]);
        } else expect(JSON.stringify(body)).not.toContain("private-recipient@example.test");
      }
    }
    await db.query("update member set role='owner' where id='list-member'");
    // An explicit foreign organization cannot fall back to the active workspace.
    expect((await list("?organizationId=other-list-org")).status).toBe(403);
    await db.query('update "user" set "emailVerified"=false where id=$1', [userId]);
    expect((await list("?organizationId=list-org")).status).toBe(403);
    expect((await list()).status).toBe(403);
    await db.query('update "user" set "emailVerified"=true where id=$1', [userId]);
    await db.query("delete from member where id='list-member'");
    expect((await list("?organizationId=list-org")).status).toBe(403);
    expect((await list()).status).toBe(403);
    await db.query('update session set "activeOrganizationId"=null where "userId"=$1', [userId]);
    expect((await list()).status).toBe(400);
    expect(
      (
        await auth.handler(
          new Request(`${origin}/api/auth/organization/list-invitations?organizationId=list-org`),
        )
      ).status,
    ).toBe(401);
  },
);

integration(
  "a verified invitation recipient can still read their invitation before joining",
  async () => {
    const recipient = await signUp();
    const verified = await verify();
    const headers = new Headers({ cookie: cookie(verified.headers) });
    await db.query(`insert into "user" (id,name,email,"emailVerified")
    values ('invitation-owner','Owner','owner@example.test',true);
    insert into organization (id,name,slug,"createdAt")
    values ('recipient-org','Recipient workspace','recipient-workspace',now());
    insert into member (id,"userId","organizationId",role,"createdAt")
    values ('recipient-owner','invitation-owner','recipient-org','owner',now())`);
    await db.query(
      `insert into invitation (id,"organizationId",email,role,status,"expiresAt","inviterId")
    values ('recipient-invite','recipient-org',$1,'viewer','pending',now()+interval '1 day','invitation-owner'),
    ('someone-elses-invite','recipient-org','someone-else@example.test','viewer','pending',now()+interval '1 day','invitation-owner')`,
      [recipient.response.user.email],
    );
    const get = (id: string) =>
      auth.handler(
        new Request(`${origin}/api/auth/organization/get-invitation?id=${id}`, { headers }),
      );
    const response = await get("recipient-invite");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: "recipient-invite",
      email: recipient.response.user.email,
      organizationName: "Recipient workspace",
    });
    expect((await get("someone-elses-invite")).status).toBe(403);
    expect(
      (
        await auth.handler(
          new Request(
            `${origin}/api/auth/organization/list-invitations?organizationId=recipient-org`,
            { headers },
          ),
        )
      ).status,
    ).toBe(403);
  },
);

integration(
  "expired and tampered verification tokens cannot verify or create sessions",
  async () => {
    await signUp();
    const token = mailUrl().searchParams.get("token")!;
    const expired = await new SignJWT({ email: identity.email })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(new TextEncoder().encode(env.BETTER_AUTH_SECRET));
    for (const invalid of [token + "tampered", expired]) {
      const response = await auth.handler(
        new Request(
          `${origin}/api/auth/verify-email?token=${encodeURIComponent(invalid)}&callbackURL=${encodeURIComponent(verificationCallbackPath("/"))}`,
        ),
      );
      expect(response.status).toBe(302);
      expect(
        new URL(response.headers.get("location")!, origin).searchParams.get("error"),
      ).toBeTruthy();
      expect(cookie(response.headers)).not.toContain("session_token");
    }
    expect((await db.query('select "emailVerified" from "user"')).rows[0].emailVerified).toBe(
      false,
    );
  },
);

integration("resend avoids revealing unknown and already verified accounts", async () => {
  await signUp();
  await verify();
  deliveries = [];
  const known = await auth.api.sendVerificationEmail({
    body: { email: identity.email, callbackURL: verificationCallbackPath("/") },
  });
  const unknown = await auth.api.sendVerificationEmail({
    body: { email: "unknown@example.test", callbackURL: verificationCallbackPath("/") },
  });
  expect(known).toEqual(unknown);
  expect(deliveries).toHaveLength(0);
});

integration("delivery failure rolls back sign-up and a retry can recover", async () => {
  mailStatus = 422;
  await expect(signUp()).rejects.toThrow("Could not send the email");
  expect((await db.query('select * from "user"')).rowCount).toBe(0);
  expect((await db.query('select * from "session"')).rowCount).toBe(0);
  mailStatus = 200;
  await signUp();
  const verified = await verify();
  expect(
    await auth.api.getSession({ headers: new Headers({ cookie: cookie(verified.headers) }) }),
  ).not.toBeNull();
});

integration("failed resend reports the delivery error without verifying the account", async () => {
  await signUp();
  mailStatus = 422;
  await expect(
    auth.api.sendVerificationEmail({
      body: { email: identity.email, callbackURL: verificationCallbackPath("/") },
    }),
  ).rejects.toThrow("Could not send the email");
  expect((await db.query('select "emailVerified" from "user"')).rows[0].emailVerified).toBe(false);
  expect((await db.query('select * from "session"')).rowCount).toBe(0);
});

integration(
  "legacy unverified cookies cannot read sessions, mutate accounts or accept invitations",
  async () => {
    const account = await signUp();
    const result = await verify();
    const headers = new Headers({ cookie: cookie(result.headers) });
    await db.query('update "user" set "emailVerified"=false where "id"=$1', [
      account.response.user.id,
    ]);
    expect(await auth.api.getSession({ headers })).toBeNull();
    const sessionResponse = await auth.handler(
      new Request(`${origin}/api/auth/get-session`, { headers }),
    );
    expect(await sessionResponse.json()).toBeNull();
    await expect(auth.api.updateUser({ headers, body: { name: "Forged" } })).rejects.toMatchObject({
      body: { code: "EMAIL_NOT_VERIFIED" },
    });
    await expect(
      auth.api.acceptInvitation({ headers, body: { invitationId: "any-invitation" } }),
    ).rejects.toMatchObject({ body: { code: "EMAIL_NOT_VERIFIED" } });
    await auth.api.sendVerificationEmail({
      headers,
      body: { email: identity.email, callbackURL: verificationCallbackPath("/") },
    });
    await verify();
    expect((await auth.api.getSession({ headers }))?.user.emailVerified).toBe(true);
  },
);

integration("legacy MCP grants cannot authorize an account whose email is unverified", async () => {
  const account = await signUp();
  const verified = await verify();
  const session = (await auth.api.getSession({
    headers: new Headers({ cookie: cookie(verified.headers) }),
  }))!;
  const registered = await auth.handler(
    new Request(`${origin}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Verification test agent",
        redirect_uris: ["http://127.0.0.1:4319/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: "mcp:read",
      }),
    }),
  );
  expect(registered.status).toBe(201);
  const client = (await registered.json()) as { client_id: string };
  const resource = `${origin}/api/mcp`;
  await db.query(
    `insert into "oauthConsent" ("id","clientId","userId","resources","scopes","createdAt","updatedAt")
    values ($1,$2,$3,$4::jsonb,'["mcp:read"]',now(),now())`,
    [crypto.randomUUID(), client.client_id, account.response.user.id, JSON.stringify([resource])],
  );
  const claims = {
    sub: account.response.user.id,
    client_id: client.client_id,
    sid: session.session.id,
    exp: Math.floor(Date.now() / 1000) + 900,
  };
  const { hasMcpAuthorization } = await import("./mcp/authorizations");
  expect(await hasMcpAuthorization(claims, resource)).toBe(true);
  await db.query('update "user" set "emailVerified"=false where "id"=$1', [
    account.response.user.id,
  ]);
  expect(await hasMcpAuthorization(claims, resource)).toBe(false);
});

for (const provider of ["google", "github"] as const) {
  integration(
    `${provider} completes verified social sign-up using the real provider adapter`,
    async () => {
      const start = await startSocial(provider);
      expect(start.target.searchParams.get("client_id")).toBe(`test-${provider}-client`);
      expect(start.target.searchParams.get("redirect_uri")).toBe(
        `${origin}/api/auth/callback/${provider}`,
      );
      expect(start.target.searchParams.get("state")).toBeTruthy();
      if (provider === "google") {
        expect(start.target.searchParams.get("code_challenge_method")).toBe("S256");
        expect(start.target.searchParams.get("code_challenge")).toBeTruthy();
      }
      const response = await finishSocial(provider, start);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/accept-invitation/test-invite");
      const session = await auth.api.getSession({
        headers: new Headers({ cookie: cookie(response.headers) }),
      });
      expect(session?.user).toMatchObject({ email: identity.email, emailVerified: true });
      expect(deliveries).toHaveLength(0);
      const stored = (
        await db.query('select "accessToken" from "account" where "providerId"=$1', [provider])
      ).rows[0];
      expect(stored.accessToken).not.toBe(`test-${provider}-access-token`);
      expect(tokenRequests[0].get("redirect_uri")).toBe(`${origin}/api/auth/callback/${provider}`);
      if (provider === "google") expect(tokenRequests[0].get("code_verifier")).toBeTruthy();
      const replay = await finishSocial(provider, start);
      expect(
        new URL(replay.headers.get("location")!, origin).searchParams.get("error"),
      ).toBeTruthy();
      expect(tokenRequests).toHaveLength(1);
    },
  );

  integration(`${provider} rejects an unverified provider email`, async () => {
    identity.verified = false;
    const response = await finishSocial(provider, await startSocial(provider));
    expect(new URL(response.headers.get("location")!, origin).searchParams.get("error")).toBe(
      "email_not_verified",
    );
    expect((await db.query('select * from "user"')).rowCount).toBe(0);
    expect(cookie(response.headers)).not.toContain("session_token");
  });

  integration(`${provider} lets any verified email sign in to an existing account`, async () => {
    identity.email = "another-designer@example.test";
    const first = await finishSocial(provider, await startSocial(provider));
    const firstSession = await auth.api.getSession({
      headers: new Headers({ cookie: cookie(first.headers) }),
    });
    expect(firstSession?.user).toMatchObject({ email: identity.email, emailVerified: true });
    const response = await finishSocial(provider, await startSocial(provider));
    expect(response.headers.get("location")).toBe("/accept-invitation/test-invite");
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: cookie(response.headers) }),
    });
    expect(session?.user.id).toBe(firstSession!.user.id);
    expect((await db.query('select * from "user"')).rowCount).toBe(1);
  });

  integration(
    `${provider} links to a verified password account without a duplicate user`,
    async () => {
      const existing = await signUp();
      await verify();
      const response = await finishSocial(provider, await startSocial(provider));
      const session = await auth.api.getSession({
        headers: new Headers({ cookie: cookie(response.headers) }),
      });
      expect(session?.user.id).toBe(existing.response.user.id);
      expect((await db.query('select * from "user"')).rowCount).toBe(1);
      expect((await db.query('select * from "account"')).rowCount).toBe(2);
    },
  );

  integration(
    `${provider} cannot attach to a pre-registered unverified password account`,
    async () => {
      await signUp();
      const response = await finishSocial(provider, await startSocial(provider));
      expect(new URL(response.headers.get("location")!, origin).searchParams.get("error")).toBe(
        "account_not_linked",
      );
      expect((await db.query('select * from "account"')).rowCount).toBe(1);
      expect((await db.query('select * from "session"')).rowCount).toBe(0);
    },
  );

  integration(`${provider} rejects a callback with the wrong state`, async () => {
    const response = await finishSocial(provider, await startSocial(provider), "wrong-state");
    expect(response.status).toBe(302);
    expect(
      new URL(response.headers.get("location")!, origin).searchParams.get("error"),
    ).toBeTruthy();
    expect(tokenRequests).toHaveLength(0);
    expect((await db.query('select * from "session"')).rowCount).toBe(0);
  });
}

integration("Google rejects an ID token issued to another client", async () => {
  googleAudience = "another-google-client";
  const response = await finishSocial("google", await startSocial("google"));
  expect(new URL(response.headers.get("location")!, origin).searchParams.get("error")).toBeTruthy();
  expect((await db.query('select * from "session"')).rowCount).toBe(0);
});

for (const problem of ["signature", "issuer", "expired"] as const) {
  integration(`Google rejects an ID token with invalid ${problem}`, async () => {
    googleTokenProblem = problem;
    const response = await finishSocial("google", await startSocial("google"));
    expect(
      new URL(response.headers.get("location")!, origin).searchParams.get("error"),
    ).toBeTruthy();
    expect((await db.query('select * from "session"')).rowCount).toBe(0);
  });
}

integration(
  "an already-used verification link does not create another anonymous session",
  async () => {
    await signUp();
    const token = mailUrl().searchParams.get("token")!;
    await verify();
    const repeated = await auth.api.verifyEmail({ query: { token }, returnHeaders: true });
    expect(cookie(repeated.headers)).not.toContain("session_token");
    expect((await db.query('select * from "session"')).rowCount).toBe(1);
  },
);

test("closed signup redirects retain safe OAuth recovery and return destinations", () => {
  const next = "/mcp/consent?client_id=client&scope=mcp%3Aread";
  for (const error of [
    "signup_disabled",
    "email_not_verified",
    "email_not_verified_local",
    "account_not_linked",
  ]) {
    const login = new URL(closedSignupLoginPath({ next, error }), origin);
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("next")).toBe(next);
    expect(login.searchParams.get("error")).toBe(error);
  }
  expect(closedSignupLoginPath({})).toBe("/login");
  expect(closedSignupLoginPath({ next: "//evil.example", error: ["a", "b"] })).toBe("/login");
  expect(closedSignupLoginPath({ error: "provider detail&next=/other" })).toBe(
    "/login?error=oauth_error",
  );
  expect(closedSignupLoginPath({ next: "/accept-invitation/example" })).toBe(
    "/login?next=%2Faccept-invitation%2Fexample",
  );
});

test("auth destinations and provider errors remain bounded", () => {
  expect(authReturnPath("/onboarding/organization", "/")).toBe("/onboarding/organization");
  expect(authReturnPath("/account/privacy", "/")).toBe("/account/privacy");
  expect(authReturnPath("/settings#account-data", "/")).toBe("/settings#account-data");
  for (const value of [
    "/settings#account-data?next=https://evil.example",
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/login?next=https://evil.example",
  ]) {
    expect(authReturnPath(value, "/")).toBe("/");
    expect(verificationCallbackPath(value)).toBe("/verify-email?next=%2F");
  }
  expect(socialSignInError("arbitrary-provider-details")).not.toContain(
    "arbitrary-provider-details",
  );
  expect(socialSignInError("signup_disabled")).toContain("existing Tidy account");
  expect(socialSignInError("account_not_linked")).toContain("inbox link");
});

test("provider configuration requires both dedicated credentials and does not reuse connector keys", async () => {
  const { socialProviderConfiguration, enabledSocialProviders } = await import("./auth-social");
  const previous = new Map(keys.map((key) => [key, env[key]]));
  try {
    for (const key of keys.slice(0, 4)) delete env[key];
    expect(socialProviderConfiguration()).toEqual({});
    expect(enabledSocialProviders()).toEqual([]);
    env.GOOGLE_CLIENT_ID = "only-id";
    env.AUTH_GITHUB_CLIENT_SECRET = "only-secret";
    expect(enabledSocialProviders()).toEqual([]);
    env.GOOGLE_CLIENT_SECRET = " google-secret ";
    env.AUTH_GITHUB_CLIENT_ID = "github-id";
    expect(enabledSocialProviders()).toEqual(["google", "github"]);
    expect(socialProviderConfiguration().google?.clientSecret).toBe("google-secret");
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
});

integration(
  "GitHub reauthentication callback preserves the signed-in account and normal sign-in",
  async () => {
    const { GET: callback } = await import("../app/api/auth/[...all]/route");
    const { GET: methods, POST: start } = await import("../app/api/privacy/reauth/route");
    const { checkPrivacyAuthentication } = await import("./privacy/reauth");
    // Exercise ordinary sign-in through the same route that dispatches reauthentication.
    const signIn = await startSocial("github");
    const signedIn = await callback(
      new Request(
        `${origin}/api/auth/callback/github?code=test-code&state=${signIn.target.searchParams.get("state")}`,
        { headers: { cookie: signIn.cookie } },
      ),
    );
    expect(signedIn.status).toBe(302);
    const headers = new Headers({
      cookie: cookie(signedIn.headers),
      origin,
      "X-Tidy-Privacy": "1",
      "Content-Type": "application/json",
    });
    const session = (await auth.api.getSession({ headers }))!;
    expect(session.user.email).toBe(identity.email);
    await db.query("update session set \"createdAt\"=now()-interval '1 day' where id=$1", [
      session.session.id,
    ]);
    await expect(checkPrivacyAuthentication(session.user.id, session.session.id)).rejects.toThrow(
      "Authenticate again",
    );
    const available = (await (
      await methods(new Request(`${origin}/api/privacy/reauth`, { headers }))
    ).json()) as { password: boolean; google: boolean; github: boolean };
    expect(available).toEqual({ password: false, google: false, github: true });
    const begin = async () => {
      const response = await start(
        new Request(`${origin}/api/privacy/reauth`, {
          method: "POST",
          headers,
          body: JSON.stringify({ provider: "github" }),
        }),
      );
      expect(response.status).toBe(200);
      const payload = (await response.json()) as { url: string };
      return new URL(payload.url).searchParams.get("state")!;
    };
    const finish = (state: string, extra = "code=test-code", withSession = true) =>
      callback(
        new Request(
          `${origin}/api/auth/callback/github?state=${encodeURIComponent(state)}&${extra}`,
          { headers: withSession ? headers : {} },
        ),
      );
    let state = await begin();
    const canceled = await finish(state, "error=access_denied");
    expect(new URL(canceled.headers.get("location")!).searchParams.get("result")).toBe("error");
    const missingSession = await finish(state, "code=test-code", false);
    expect(new URL(missingSession.headers.get("location")!).searchParams.get("result")).toBe(
      "error",
    );
    identity.subject = "another-github-account";
    const wrongAccount = await finish(state);
    expect(new URL(wrongAccount.headers.get("location")!).searchParams.get("result")).toBe("error");
    await expect(checkPrivacyAuthentication(session.user.id, session.session.id)).rejects.toThrow(
      "Authenticate again",
    );
    identity.subject = "test-provider-user";
    state = await begin();
    const verified = await finish(state);
    expect(verified.status).toBe(303);
    expect(new URL(verified.headers.get("location")!).searchParams.get("result")).toBe("success");
    expect(verified.headers.getSetCookie()).toEqual([]);
    expect(verified.headers.get("cache-control")).toBe("private, no-store");
    await checkPrivacyAuthentication(session.user.id, session.session.id);
    const replay = await finish(state);
    expect(new URL(replay.headers.get("location")!).searchParams.get("result")).toBe("error");
    const preserved = (await auth.api.getSession({
      headers,
      query: { disableCookieCache: true },
    }))!;
    expect(preserved.user.id).toBe(session.user.id);
    expect(preserved.session.id).toBe(session.session.id);
    expect((await db.query("select count(*)::integer as count from session")).rows[0].count).toBe(
      1,
    );
  },
);

integration(
  "overlapping email changes condition the PostgreSQL update on the original address",
  async () => {
    const created = await signUp("overlap@example.test");
    const initial = await verify();
    const headers = new Headers({ cookie: cookie(initial.headers) });
    async function proof(newEmail: string) {
      await auth.api.changeEmail({ headers, body: { newEmail } });
      await auth.handler(new Request(mailUrl()));
      return mailUrl();
    }
    const older = await proof("older@example.test");
    const newer = await proof("newer@example.test");
    const userId = created.response.user.id;
    const initialSessions = (
      await db.query<{ count: number }>(
        'select count(*)::int as count from "session" where "userId"=$1',
        [userId],
      )
    ).rows[0].count;
    const { adapter } = await auth.$context;
    const update = adapter.update.bind(adapter);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let intercepted = false;
    const writing = spyOn(adapter, "update").mockImplementation(async (input) => {
      if (!intercepted && input.model === "user" && input.update.email === "older@example.test") {
        intercepted = true;
        entered.resolve();
        await release.promise;
      }
      return update(input);
    });
    const stale = auth.handler(new Request(older));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        entered.promise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("The older verification did not reach its update.")),
            5000,
          );
        }),
      ]);
      const completed = await auth.handler(new Request(newer));
      expect(completed.headers.get("location")).not.toContain("error=");
      expect(
        (await auth.api.getSession({ headers: new Headers({ cookie: cookie(completed.headers) }) }))
          ?.user.email,
      ).toBe("newer@example.test");
    } finally {
      clearTimeout(timeout);
      release.resolve();
      await stale.catch(() => {});
      writing.mockRestore();
    }
    const rejected = await stale;
    expect(rejected.headers.get("location")).toContain("error=INVALID_TOKEN");
    expect(rejected.headers.getSetCookie()).toHaveLength(0);
    expect(
      (await db.query('select email,"emailVerified" from "user" where id=$1', [userId])).rows,
    ).toEqual([{ email: "newer@example.test", emailVerified: true }]);
    expect(
      (await db.query('select count(*)::int as count from "session" where "userId"=$1', [userId]))
        .rows[0].count,
    ).toBe(initialSessions + 1);
  },
  20_000,
);

integration(
  "account deletion retries memberships committed after enumeration before any effects",
  async () => {
    const { deleteAccount } = await import("./privacy/delete");
    await db.query(`insert into "user" (id,name,email,"emailVerified") values
    ('deletion-alice','Alice','deletion-alice@example.test',true),
    ('deletion-bob','Bob','deletion-bob@example.test',true)`);
    await db.query(`insert into session (id,token,"userId","expiresAt","createdAt","updatedAt")
    values ('deletion-session','dummy-deletion-session','deletion-alice',now()+interval '1 day',now(),now())`);
    await db.query(`insert into organization (id,name,slug,"createdAt")
    values ('deletion-org','Existing workspace','deletion-existing',now())`);
    await db.query(`insert into member (id,"userId","organizationId",role,"createdAt") values
    ('deletion-member','deletion-alice','deletion-org','editor',now()),
    ('deletion-owner','deletion-bob','deletion-org','owner',now())`);
    await db.query(`insert into verification (id,identifier,value,"expiresAt")
    values ('deletion-proof','deletion-proof','deletion-alice',now()+interval '1 hour')`);
    const blocker = await db.connect();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>("select pg_backend_pid() as pid");
    await blocker.query("begin");
    await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", ["deletion-org"]);
    const pending = deleteAccount(
      "deletion-alice",
      "deletion-session",
      "deletion-alice@example.test",
    );
    void pending.catch(() => {});
    try {
      let waiting = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        await blocker.query("select pg_stat_clear_snapshot()");
        const blocked = await blocker.query(
          `select 1 from pg_stat_activity where datname=current_database()
        and wait_event_type='Lock' and $1=any(pg_blocking_pids(pid))
        and query like 'select pg_advisory_xact_lock%'`,
          [pid],
        );
        if (blocked.rowCount) {
          waiting = true;
          break;
        }
        await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
      await blocker.query(`insert into organization (id,name,slug,"createdAt")
      values ('deletion-added-org','Added workspace','deletion-added',now())`);
      await blocker.query(`insert into member (id,"userId","organizationId",role,"createdAt") values
      ('deletion-added-owner','deletion-bob','deletion-added-org','owner',now()),
      ('deletion-added-member','deletion-alice','deletion-added-org','editor',now())`);
      await blocker.query("commit");
      await expect(pending).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("memberships changed"),
      });
      expect(
        (await db.query('select id from "user" where id=$1', ["deletion-alice"])).rows,
      ).toEqual([{ id: "deletion-alice" }]);
      expect(
        (await db.query("select id from session where id=$1", ["deletion-session"])).rowCount,
      ).toBe(1);
      expect(
        (await db.query("select id from member where id=$1", ["deletion-added-member"])).rowCount,
      ).toBe(1);
      expect(
        (await db.query("select id from verification where id=$1", ["deletion-proof"])).rowCount,
      ).toBe(1);
    } finally {
      await blocker.query("rollback");
      await pending.catch(() => {});
      blocker.release();
    }
  },
  15000,
);
