import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { Request } from "express";
import { clearAgentCacheForTests } from "./agents.js";
import { createBrokerApp, rateLimitKey } from "./app.js";
import { loadConfig } from "./config.js";
import { clearIdentityCachesForTests } from "./databricks.js";

const config = loadConfig({
  DBX_WORKSPACE_HOST: "workspace.example.com",
  DBX_GENIE_AGENT_ID: "01f1b7b1764a1a04adc67a648599a233",
  DBX_SP_CLIENT_ID: "service-principal-client-id",
  DBX_SP_CLIENT_SECRET: "service-principal-client-secret",
  STATE_ENCRYPTION_SECRET: "this-is-a-test-secret-with-more-than-thirty-two-bytes",
  ALLOWED_PARENT_ORIGINS: "https://caller.example.com",
});

function request(authorization: string | undefined, ip = "203.0.113.7"): Request {
  return { ip, header: (name: string) => (name.toLowerCase() === "authorization" ? authorization : undefined) } as Request;
}

function bearer(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `Bearer ${encode({ alg: "RS256" })}.${encode(payload)}.signature`;
}

test("rate limits are counted per identity claim, so reps behind one gateway IP do not share a budget", () => {
  assert.equal(rateLimitKey(request(bearer({ sub: "REP-001" })), config), "claim:rep-001");
  assert.equal(rateLimitKey(request(bearer({ sub: "rep-002" })), config), "claim:rep-002");
});

test("requests without a usable Ping token fall back to the client IP", () => {
  assert.equal(rateLimitKey(request(undefined), config), "ip:203.0.113.7");
  assert.equal(rateLimitKey(request(bearer({ sub: "rep-001", exp: 1 })), config), "ip:203.0.113.7");
});

const entitledAgent = "01f1b7b1764a1a04adc67a648599a233";
const otherAgent = "01f1bd3908071673887fd1a3ba14d351";

// Runs the broker on a local port and fakes the Databricks workspace, so a test
// can follow a caller from connect to a Genie call.
async function brokerWithDirectory(context: test.TestContext): Promise<{ base: string; calls: string[] }> {
  const directoryConfig = loadConfig({
    DBX_WORKSPACE_HOST: "workspace.example.com",
    GENIE_AGENT_DIRECTORY_VIEW: "demo_catalog.genie_access.my_genie_agents",
    DBX_WAREHOUSE_ID: "befedd56fadee1fa",
    DBX_SP_CLIENT_ID: "service-principal-client-id",
    DBX_SP_CLIENT_SECRET: "service-principal-client-secret",
    STATE_ENCRYPTION_SECRET: "this-is-a-test-secret-with-more-than-thirty-two-bytes",
    ALLOWED_PARENT_ORIGINS: "https://caller.example.com",
    IDENTITY_CLAIM_NAME: "email",
  });
  clearAgentCacheForTests();
  clearIdentityCachesForTests();
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host !== "workspace.example.com") return originalFetch(input, init);
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/oidc/v1/token") {
      const claim = new URLSearchParams(String(init?.body)).get("custom_claim");
      const jwt = bearer({ sub: "service-principal-client-id", custom: { claim } }).slice("Bearer ".length);
      return Response.json({ access_token: jwt, expires_in: 3_600 });
    }
    if (url.pathname === "/api/2.0/sql/statements") {
      return Response.json({ status: { state: "SUCCEEDED" }, result: { data_array: [[entitledAgent]] } });
    }
    if (url.pathname === `/api/2.0/genie/spaces/${entitledAgent}`) {
      return Response.json({ space_id: entitledAgent, title: "Territory Performance" });
    }
    if (url.pathname === `/api/2.0/genie/spaces/${entitledAgent}/start-conversation`) {
      return Response.json({ conversation_id: "01f1conversation0001", message_id: "01f1message00000001" });
    }
    return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
  };
  const server = createBrokerApp(directoryConfig).listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  context.after(() => {
    server.close();
    globalThis.fetch = originalFetch;
    clearAgentCacheForTests();
    clearIdentityCachesForTests();
  });
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, calls };
}

const repToken = bearer({ email: "Rep.One@Example.com", name: "Rep One" });

test("connect lists the caller's Agents from the claim-scoped directory", async (context) => {
  const { base } = await brokerWithDirectory(context);
  const response = await fetch(`${base}/api/session`, { method: "POST", headers: { Authorization: repToken } });
  assert.equal(response.status, 200);
  const body = await response.json() as { agents: unknown; dataScope: { identityClaim: string }; workspaceUrl: string };
  assert.deepEqual(body.agents, [{ id: entitledAgent, title: "Territory Performance", description: null }]);
  assert.equal(body.dataScope.identityClaim, "rep.one@example.com");
  assert.equal(body.workspaceUrl, "https://workspace.example.com");
});

test("a Genie call for an Agent outside the caller's territories is refused", async (context) => {
  const { base, calls } = await brokerWithDirectory(context);
  const refused = await fetch(`${base}/api/agents/${otherAgent}/chat/start`, {
    method: "POST",
    headers: { Authorization: repToken, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "How many calls last week?" }),
  });
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "agent_not_entitled" });
  assert.ok(!calls.some((call) => call.includes(otherAgent)), "the other Agent must never be called");

  const allowed = await fetch(`${base}/api/agents/${entitledAgent}/chat/start`, {
    method: "POST",
    headers: { Authorization: repToken, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "How many calls last week?" }),
  });
  assert.equal(allowed.status, 200);
  const started = await allowed.json() as { conversation_ticket?: string };
  assert.ok(started.conversation_ticket);
});
