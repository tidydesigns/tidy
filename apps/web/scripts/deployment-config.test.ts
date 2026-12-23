import { describe, expect, spyOn, test } from "bun:test";
import { workerDeploymentArgs } from "./worker-source-maps.mjs";
import {
  assertRuntimeSafety,
  configFromBindings,
  deploymentAuthHeaders,
  resolveDeploymentConfig,
} from "../../../scripts/deployment-config.mjs";
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("deployment preflight accepts token, OAuth and API-key authentication", () => {
  for (const type of ["api_token", "oauth"])
    expect(deploymentAuthHeaders({ type, token: "fixture-token" })).toEqual({
      Authorization: "Bearer fixture-token",
    });
  expect(
    deploymentAuthHeaders({ type: "api_key", key: "fixture-key", email: "operator@example.test" }),
  ).toEqual({
    "X-Auth-Key": "fixture-key",
    "X-Auth-Email": "operator@example.test",
  });
  for (const credentials of [{}, { type: "api_key", key: "fixture-key" }])
    expect(() => deploymentAuthHeaders(credentials)).toThrow("Missing valid");
});

const template = {
  name: "fixture-app",
  vars: { BETTER_AUTH_URL: "http://localhost:3000" },
  r2_buckets: [
    { binding: "DESIGN_OBJECTS", bucket_name: "example" },
    { binding: "FEEDBACK_IMAGES", bucket_name: "example" },
  ],
  hyperdrive: [],
  services: [{ binding: "WORKER_SELF_REFERENCE", service: "example" }],
  images: { binding: "IMAGES" },
  assets: { binding: "ASSETS", directory: ".open-next/assets" },
  version_metadata: { binding: "CF_VERSION_METADATA" },
  durable_objects: {
    bindings: [
      { name: "FILE_ROOMS", class_name: "FileRoom" },
      { name: "AUTH_GUARD", class_name: "AuthGuard" },
    ],
  },
  migrations: [{ tag: "existing-v1", new_sqlite_classes: ["FileRoom", "AuthGuard"] }],
};
const bindings = [
  { name: "BETTER_AUTH_URL", type: "plain_text", text: "https://app.example.test" },
  { name: "BETTER_AUTH_SECRET", type: "secret_text", text: "must-not-be-copied" },
  { name: "DESIGN_OBJECTS", type: "r2_bucket", bucket_name: "fixture-design" },
  {
    name: "FEEDBACK_IMAGES",
    type: "r2_bucket",
    bucket_name: "fixture-feedback",
    jurisdiction: "eu",
  },
  { name: "HYPERDRIVE", type: "hyperdrive", id: "a".repeat(32) },
  {
    name: "WORKER_SELF_REFERENCE",
    type: "service",
    service: "fixture-app",
    environment: "production",
  },
  { name: "IMAGES", type: "images" },
  {
    name: "FILE_ROOMS",
    type: "durable_object_namespace",
    class_name: "FileRoom",
    namespace_id: "existing-file-namespace",
  },
  {
    name: "AUTH_GUARD",
    type: "durable_object_namespace",
    class_name: "AuthGuard",
    namespace_id: "existing-auth-namespace",
  },
  { name: "ASSETS", type: "assets" },
  { name: "CF_VERSION_METADATA", type: "version_metadata" },
];

describe("existing Worker deployment configuration", () => {
  test("replaces example resources and localhost origin while keeping generated assets, migrations and secrets private", () => {
    const config = configFromBindings(template, bindings);
    expect(config.vars).toEqual({ BETTER_AUTH_URL: "https://app.example.test" });
    expect(config.hyperdrive).toEqual([{ binding: "HYPERDRIVE", id: "a".repeat(32) }]);
    expect(
      config.r2_buckets.map((binding: { bucket_name: string }) => binding.bucket_name),
    ).toEqual(["fixture-design", "fixture-feedback"]);
    expect(config.assets).toEqual(template.assets);
    expect(config.migrations).toEqual(template.migrations);
    expect(config.durable_objects).toEqual(template.durable_objects);
    expect(JSON.stringify(config)).not.toContain("must-not-be-copied");
    expect(template.vars.BETTER_AUTH_URL).toBe("http://localhost:3000");
  });
  test("deployment preserves live variables omitted from the generated config", () => {
    const args = workerDeploymentArgs("wrangler.deploy.jsonc", "worker.js");
    expect(args.slice(args.indexOf("--") + 1)).toContain("--keep-vars");
  });
  test.each(["0", "1"])("Workers CI does not replay a wind-down snapshot of %s", (text) => {
    for (const binding of [
      { name: "TIDY_WIND_DOWN", type: "plain_text", text },
      { name: "TIDY_WIND_DOWN", type: "json", json: text },
    ]) {
      const config = configFromBindings(template, [...bindings, binding]);
      expect(config.vars).not.toHaveProperty("TIDY_WIND_DOWN");
      expect(config.vars.BETTER_AUTH_URL).toBe("https://app.example.test");
    }
  });
  test("fails instead of dropping an unrecognized existing resource", () => {
    expect(() =>
      configFromBindings(template, [...bindings, { name: "QUEUE", type: "queue" }]),
    ).toThrow("unsupported binding type queue");
  });
  test("fails if a required database binding is absent", () => {
    expect(() =>
      configFromBindings(
        template,
        bindings.filter((binding) => binding.name !== "HYPERDRIVE"),
      ),
    ).toThrow("missing required binding HYPERDRIVE");
  });
  test("fails if the self-reference targets another Worker", () => {
    expect(() =>
      configFromBindings(
        template,
        bindings.map((binding) =>
          binding.name === "WORKER_SELF_REFERENCE"
            ? { ...binding, service: "other-worker" }
            : binding,
        ),
      ),
    ).toThrow("self-reference binding");
  });
  test("fails instead of changing the class behind an existing Durable Object namespace", () => {
    expect(() =>
      configFromBindings(
        template,
        bindings.map((binding) =>
          binding.name === "FILE_ROOMS" ? { ...binding, class_name: "OtherRoom" } : binding,
        ),
      ),
    ).toThrow("must match the local exported class");
  });
});

test("fresh Cloudflare site checkout generates a private config; local deployments require an explicit config", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "tidy-deploy-config-"));
  const variable = "TIDY_FIXTURE_DEPLOY_CONFIG";
  const previousCI = process.env.WORKERS_CI;
  const previousConfig = process.env[variable];
  try {
    delete process.env.WORKERS_CI;
    delete process.env[variable];
    writeFileSync(
      path.join(directory, "wrangler.jsonc"),
      JSON.stringify({ name: "fixture-site", assets: { directory: "./out" } }),
    );
    await expect(resolveDeploymentConfig(directory, variable)).rejects.toThrow(`Set ${variable}`);
    process.env.WORKERS_CI = "1";
    const file = await resolveDeploymentConfig(directory, variable);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      name: "fixture-site",
      assets: { directory: "./out" },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    process.env[variable] = "wrangler.deploy.jsonc";
    writeFileSync(file, JSON.stringify({ name: "operator-site" }));
    expect(await resolveDeploymentConfig(directory, variable)).toBe(file);
    expect(JSON.parse(readFileSync(file, "utf8")).name).toBe("operator-site");
    process.env[variable] = "wrangler.jsonc";
    await expect(resolveDeploymentConfig(directory, variable)).rejects.toThrow(
      "private wrangler.deploy.jsonc",
    );
  } finally {
    if (previousCI === undefined) delete process.env.WORKERS_CI;
    else process.env.WORKERS_CI = previousCI;
    if (previousConfig === undefined) delete process.env[variable];
    else process.env[variable] = previousConfig;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("runtime safety preflight requires explicit cost/routing settings and authentication", () => {
  const settings = { workers_dev: false, preview_urls: false, limits: { cpu_ms: 10000 } };
  const secrets = [
    { name: "BETTER_AUTH_SECRET", type: "secret_text" },
    { name: "PRIVACY_CLEANUP_SECRET", type: "secret_text" },
  ];
  expect(() => assertRuntimeSafety(settings, secrets)).not.toThrow();
  expect(() => assertRuntimeSafety(settings, secrets.slice(1))).toThrow("BETTER_AUTH_SECRET");
  expect(() =>
    assertRuntimeSafety(settings, [{ name: "BETTER_AUTH_SECRET", type: "plain_text" }]),
  ).toThrow("BETTER_AUTH_SECRET");
  expect(() => assertRuntimeSafety({ ...settings, workers_dev: true }, secrets)).toThrow(
    "workers_dev",
  );
  expect(() => assertRuntimeSafety({ ...settings, preview_urls: true }, secrets)).toThrow(
    "preview_urls",
  );
  expect(() => assertRuntimeSafety({ ...settings, limits: {} }, secrets)).toThrow("CPU limit");
});

test("deployment can proceed with a warning when scheduled cleanup is not configured", () => {
  const settings = { workers_dev: false, preview_urls: false, limits: { cpu_ms: 10000 } };
  const auth = { name: "BETTER_AUTH_SECRET", type: "secret_text" };
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(() => assertRuntimeSafety(settings, [auth])).not.toThrow();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toContain("PRIVACY_CLEANUP_SECRET");
    warning.mockClear();
    assertRuntimeSafety(settings, [auth, { name: "PRIVACY_CLEANUP_SECRET", type: "secret_text" }]);
    expect(warning).not.toHaveBeenCalled();
  } finally {
    warning.mockRestore();
  }
});

test("deployment preflight bounds enabled log and trace sampling", () => {
  const settings = { workers_dev: false, preview_urls: false, limits: { cpu_ms: 10000 } };
  const secrets = [
    { name: "BETTER_AUTH_SECRET", type: "secret_text" },
    { name: "PRIVACY_CLEANUP_SECRET", type: "secret_text" },
  ];
  for (const [kind, rate] of [
    ["logs", 0.1],
    ["traces", 0.01],
  ] as const) {
    expect(() =>
      assertRuntimeSafety(
        { ...settings, observability: { [kind]: { enabled: true, head_sampling_rate: rate } } },
        secrets,
      ),
    ).not.toThrow();
    for (const invalid of [undefined, 1, -1, NaN, "0.01"]) {
      expect(() =>
        assertRuntimeSafety(
          {
            ...settings,
            observability: { [kind]: { enabled: true, head_sampling_rate: invalid } },
          },
          secrets,
        ),
      ).toThrow("head_sampling_rate");
    }
  }
  expect(() =>
    assertRuntimeSafety(
      { ...settings, observability: { enabled: true, head_sampling_rate: 1 } },
      secrets,
    ),
  ).toThrow("head_sampling_rate");
});
