import assert from "node:assert/strict";
import test from "node:test";
import { clearAgentCacheForTests, isAgentEntitled, MAX_AGENTS, resolveAgents } from "./agents.js";
import type { BrokerConfig } from "./config.js";

const territoryAgent = "01f1b7b1764a1a04adc67a648599a233";
const medicalAgent = "01f1bd3908071673887fd1a3ba14d351";
const claim = "rep.one@example.com";

const baseConfig: BrokerConfig = {
  workspaceHost: "workspace.example.com",
  agentSource: { kind: "directory", view: "demo_catalog.genie_access.my_genie_agents", warehouseId: "befedd56fadee1fa" },
  identityClaimName: "email",
  servicePrincipalClientId: "service-principal-client-id",
  servicePrincipalClientSecret: "service-principal-client-secret",
  servicePrincipalDisplayName: "shared-genie-runtime",
  servicePrincipalOauthScope: "all-apis",
  stateSecret: "this-is-a-test-secret-with-more-than-thirty-two-bytes",
  allowedParentOrigins: new Set(["https://caller.example.com"]),
  allowOpaqueParentOrigin: false,
  allowVeevaParentOrigins: false,
  port: 8787,
};

interface FakeWorkspace {
  directoryRows?: unknown[];
  directoryState?: string;
  spaces?: Record<string, { status: number; title?: string; description?: string }>;
}

function fakeWorkspace(context: test.TestContext, workspace: FakeWorkspace): string[] {
  clearAgentCacheForTests();
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
    clearAgentCacheForTests();
  });
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.host, "workspace.example.com");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer claim-bearing-token");
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/2.0/sql/statements") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.equal(body.statement, "SELECT agent_id FROM demo_catalog.genie_access.my_genie_agents");
      assert.equal(body.warehouse_id, "befedd56fadee1fa");
      return Response.json({
        status: { state: workspace.directoryState ?? "SUCCEEDED" },
        result: { data_array: workspace.directoryRows ?? [] },
      });
    }
    const id = url.pathname.match(/^\/api\/2\.0\/genie\/spaces\/([^/]+)$/)?.[1] ?? "";
    const space = workspace.spaces?.[id] ?? { status: 404 };
    if (space.status !== 200) return Response.json({ error_code: "RESOURCE_DOES_NOT_EXIST" }, { status: space.status });
    return Response.json({ space_id: id, title: space.title, description: space.description });
  };
  return calls;
}

test("lists the Agents the directory returns for this claim, titled by their Genie spaces", async (context) => {
  fakeWorkspace(context, {
    directoryRows: [[medicalAgent], [territoryAgent]],
    spaces: {
      [territoryAgent]: { status: 200, title: "Territory Performance", description: "Calls and sales by territory" },
      [medicalAgent]: { status: 200, title: "Field Medical Insights" },
    },
  });
  assert.deepEqual(await resolveAgents(baseConfig, claim, "claim-bearing-token"), [
    { id: medicalAgent, title: "Field Medical Insights", description: null },
    { id: territoryAgent, title: "Territory Performance", description: "Calls and sales by territory" },
  ]);
});

test("returns no Agents when the claim has no mapped territory", async (context) => {
  fakeWorkspace(context, { directoryRows: [] });
  assert.deepEqual(await resolveAgents(baseConfig, claim, "claim-bearing-token"), []);
});

test("leaves out an entitled Agent the service principal cannot open", async (context) => {
  fakeWorkspace(context, {
    directoryRows: [[territoryAgent], [medicalAgent]],
    spaces: { [territoryAgent]: { status: 200, title: "Territory Performance" }, [medicalAgent]: { status: 403 } },
  });
  assert.deepEqual((await resolveAgents(baseConfig, claim, "claim-bearing-token")).map((agent) => agent.id), [territoryAgent]);
});

test("ignores malformed and duplicate Agent IDs from the directory", async (context) => {
  const calls = fakeWorkspace(context, {
    directoryRows: [[territoryAgent], [territoryAgent], ["../../oidc"], [null], "not-a-row"],
    spaces: { [territoryAgent]: { status: 200, title: "Territory Performance" } },
  });
  assert.deepEqual((await resolveAgents(baseConfig, claim, "claim-bearing-token")).map((agent) => agent.id), [territoryAgent]);
  assert.deepEqual(calls, ["POST /api/2.0/sql/statements", `GET /api/2.0/genie/spaces/${territoryAgent}`]);
});

test("keeps at most the Agent limit", async (context) => {
  const ids = Array.from({ length: MAX_AGENTS + 5 }, (_, index) => `01f1agent${String(index).padStart(4, "0")}`);
  fakeWorkspace(context, {
    directoryRows: ids.map((id) => [id]),
    spaces: Object.fromEntries(ids.map((id) => [id, { status: 200, title: id }])),
  });
  assert.equal((await resolveAgents(baseConfig, claim, "claim-bearing-token")).length, MAX_AGENTS);
});

test("fails closed when the directory query does not succeed", async (context) => {
  fakeWorkspace(context, { directoryState: "FAILED" });
  await assert.rejects(resolveAgents(baseConfig, claim, "claim-bearing-token"), /agent_directory_unavailable/);
  await assert.rejects(isAgentEntitled(baseConfig, claim, "claim-bearing-token", territoryAgent), /agent_directory_unavailable/);
});

test("reads the directory on every connect but caches space titles", async (context) => {
  const calls = fakeWorkspace(context, {
    directoryRows: [[territoryAgent]],
    spaces: { [territoryAgent]: { status: 200, title: "Territory Performance" } },
  });
  await resolveAgents(baseConfig, claim, "claim-bearing-token");
  await resolveAgents(baseConfig, claim, "claim-bearing-token");
  assert.deepEqual(calls, [
    "POST /api/2.0/sql/statements",
    `GET /api/2.0/genie/spaces/${territoryAgent}`,
    "POST /api/2.0/sql/statements",
  ]);
});

test("checks each Genie call against the caller's Agents, reusing the list from connect", async (context) => {
  const calls = fakeWorkspace(context, {
    directoryRows: [[territoryAgent]],
    spaces: { [territoryAgent]: { status: 200, title: "Territory Performance" } },
  });
  await resolveAgents(baseConfig, claim, "claim-bearing-token");
  assert.equal(await isAgentEntitled(baseConfig, claim, "claim-bearing-token", territoryAgent), true);
  assert.equal(await isAgentEntitled(baseConfig, claim, "claim-bearing-token", medicalAgent), false);
  assert.deepEqual(calls, ["POST /api/2.0/sql/statements", `GET /api/2.0/genie/spaces/${territoryAgent}`]);
});

test("reads the directory for a Genie call when this instance has no list for the caller", async (context) => {
  const calls = fakeWorkspace(context, { directoryRows: [[territoryAgent]] });
  assert.equal(await isAgentEntitled(baseConfig, claim, "claim-bearing-token", territoryAgent), true);
  assert.equal(await isAgentEntitled(baseConfig, "rep.two@example.com", "claim-bearing-token", medicalAgent), false);
  assert.deepEqual(calls, ["POST /api/2.0/sql/statements", "POST /api/2.0/sql/statements"]);
});

test("offers the one fixed Agent to everyone without a directory", async (context) => {
  const calls = fakeWorkspace(context, { spaces: { [territoryAgent]: { status: 200, title: "Territory Performance" } } });
  const fixed: BrokerConfig = { ...baseConfig, agentSource: { kind: "fixed", agentId: territoryAgent } };
  assert.deepEqual((await resolveAgents(fixed, claim, "claim-bearing-token")).map((agent) => agent.id), [territoryAgent]);
  assert.equal(await isAgentEntitled(fixed, claim, "claim-bearing-token", territoryAgent), true);
  assert.equal(await isAgentEntitled(fixed, claim, "claim-bearing-token", medicalAgent), false);
  assert.deepEqual(calls, [`GET /api/2.0/genie/spaces/${territoryAgent}`]);
});
