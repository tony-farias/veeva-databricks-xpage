import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./config.js";

const baseEnv: NodeJS.ProcessEnv = {
  DBX_WORKSPACE_HOST: "workspace.example.com",
  DBX_GENIE_AGENT_ID: "01f1b7b1764a1a04adc67a648599a233",
  DBX_SP_CLIENT_ID: "service-principal-client-id",
  DBX_SP_CLIENT_SECRET: "service-principal-client-secret",
  DBX_SP_DISPLAY_NAME: "shared-genie-runtime",
  STATE_ENCRYPTION_SECRET: "this-is-a-test-secret-with-more-than-thirty-two-bytes",
  ALLOWED_PARENT_ORIGINS: "https://caller.example.com",
};

test("loads the fixed service-principal configuration", () => {
  const config = loadConfig(baseEnv);
  assert.deepEqual(config.agentSource, { kind: "fixed", agentId: "01f1b7b1764a1a04adc67a648599a233" });
  assert.equal(config.servicePrincipalClientId, "service-principal-client-id");
  assert.equal(config.servicePrincipalDisplayName, "shared-genie-runtime");
  assert.equal(config.servicePrincipalOauthScope, "all-apis");
});

test("reads Agents from a claim-scoped directory view when one is configured", () => {
  const withoutAgent = { ...baseEnv, DBX_GENIE_AGENT_ID: undefined };
  const config = loadConfig({
    ...withoutAgent,
    GENIE_AGENT_DIRECTORY_VIEW: "demo_catalog.genie_access.my_genie_agents",
    DBX_WAREHOUSE_ID: "befedd56fadee1fa",
  });
  assert.deepEqual(config.agentSource, {
    kind: "directory",
    view: "demo_catalog.genie_access.my_genie_agents",
    warehouseId: "befedd56fadee1fa",
  });
});

test("requires exactly one Agent source", () => {
  const withoutAgent = { ...baseEnv, DBX_GENIE_AGENT_ID: undefined };
  assert.throws(() => loadConfig(withoutAgent), /DBX_GENIE_AGENT_ID or GENIE_AGENT_DIRECTORY_VIEW is required/);
  assert.throws(
    () => loadConfig({ ...baseEnv, GENIE_AGENT_DIRECTORY_VIEW: "a.b.c", DBX_WAREHOUSE_ID: "befedd56fadee1fa" }),
    /not both/,
  );
});

test("accepts only a plain three-part directory view name and a warehouse", () => {
  const withoutAgent = { ...baseEnv, DBX_GENIE_AGENT_ID: undefined };
  for (const view of ["genie_access.my_genie_agents", "a.b.c; DROP TABLE x", "`a`.b.c"]) {
    assert.throws(
      () => loadConfig({ ...withoutAgent, GENIE_AGENT_DIRECTORY_VIEW: view, DBX_WAREHOUSE_ID: "befedd56fadee1fa" }),
      /catalog\.schema\.view/,
    );
  }
  assert.throws(
    () => loadConfig({ ...withoutAgent, GENIE_AGENT_DIRECTORY_VIEW: "a.b.c" }),
    /DBX_WAREHOUSE_ID is required/,
  );
});

test("defaults the identity claim name to sub and allows an override", () => {
  assert.equal(loadConfig(baseEnv).identityClaimName, "sub");
  assert.equal(loadConfig({ ...baseEnv, IDENTITY_CLAIM_NAME: "territory_id" }).identityClaimName, "territory_id");
});

test("rejects an invalid identity claim name", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, IDENTITY_CLAIM_NAME: "has spaces" }),
    /IDENTITY_CLAIM_NAME must be a valid JWT claim name/,
  );
});

test("requires a ticket-signing secret of at least 32 bytes", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, STATE_ENCRYPTION_SECRET: "too-short" }),
    /at least 32 bytes/,
  );
});

test("requires a server-side service-principal secret", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, DBX_SP_CLIENT_SECRET: "short" }),
    /DBX_SP_CLIENT_SECRET is invalid/,
  );
});

test("requires an allowed caller origin policy", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, ALLOWED_PARENT_ORIGINS: "" }),
    /Configure an allowed caller origin policy/,
  );
});

test("allows opaque native caller origins only when explicitly enabled", () => {
  const config = loadConfig({
    ...baseEnv,
    ALLOWED_PARENT_ORIGINS: "",
    ALLOW_OPAQUE_PARENT_ORIGIN: "true",
  });
  assert.equal(config.allowOpaqueParentOrigin, true);
});

test("requires HTTPS caller origins", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, ALLOWED_PARENT_ORIGINS: "http://caller.example.com" }),
    /entries must use HTTPS/,
  );
});
