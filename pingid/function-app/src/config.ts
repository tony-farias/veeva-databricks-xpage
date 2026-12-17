// Which Genie Agents a caller may open: one fixed Agent for everyone, or the
// rows a claim-scoped directory view returns for that caller's identity claim.
export type AgentSource =
  | { kind: "fixed"; agentId: string }
  | { kind: "directory"; view: string; warehouseId: string };

export interface BrokerConfig {
  workspaceHost: string;
  agentSource: AgentSource;
  identityClaimName: string;
  servicePrincipalClientId: string;
  servicePrincipalClientSecret: string;
  servicePrincipalDisplayName: string;
  servicePrincipalOauthScope: string;
  stateSecret: string;
  allowedParentOrigins: ReadonlySet<string>;
  allowOpaqueParentOrigin: boolean;
  allowVeevaParentOrigins: boolean;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BrokerConfig {
  const workspaceHost = normalizeHost(required(env, "DBX_WORKSPACE_HOST"));
  if (!/^[a-z0-9.-]+$/i.test(workspaceHost)) throw new Error("DBX_WORKSPACE_HOST is invalid");

  const agentSource = parseAgentSource(env);

  // Name of the claim in the Ping Federate bearer token that holds the end
  // user's identity. Ping puts the user identifier in the standard `sub`
  // claim. The broker reads this claim on every request and passes its value
  // to Databricks as the OAuth custom claim.
  const identityClaimName = env.IDENTITY_CLAIM_NAME?.trim() || "sub";
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(identityClaimName)) {
    throw new Error("IDENTITY_CLAIM_NAME must be a valid JWT claim name");
  }

  const servicePrincipalClientId = required(env, "DBX_SP_CLIENT_ID");
  if (!/^[a-z0-9_-]{8,128}$/i.test(servicePrincipalClientId)) throw new Error("DBX_SP_CLIENT_ID is invalid");
  const servicePrincipalClientSecret = required(env, "DBX_SP_CLIENT_SECRET");
  if (servicePrincipalClientSecret.length < 16) throw new Error("DBX_SP_CLIENT_SECRET is invalid");

  // Signs conversation tickets. The broker keeps no session state of its own.
  const stateSecret = required(env, "STATE_ENCRYPTION_SECRET");
  if (Buffer.byteLength(stateSecret, "utf8") < 32) {
    throw new Error("STATE_ENCRYPTION_SECRET must contain at least 32 bytes");
  }

  const origins = parseOrigins(env.ALLOWED_PARENT_ORIGINS ?? "", "ALLOWED_PARENT_ORIGINS");

  const allowOpaqueParentOrigin = parseBoolean(env.ALLOW_OPAQUE_PARENT_ORIGIN ?? "false");
  const allowVeevaParentOrigins = parseBoolean(env.ALLOW_VEEVA_PARENT_ORIGINS ?? "false");
  if (origins.size === 0 && !allowOpaqueParentOrigin && !allowVeevaParentOrigins) {
    throw new Error("Configure an allowed caller origin policy");
  }

  const port = Number(env.PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT is invalid");

  return {
    workspaceHost,
    agentSource,
    identityClaimName,
    servicePrincipalClientId,
    servicePrincipalClientSecret,
    servicePrincipalDisplayName: env.DBX_SP_DISPLAY_NAME?.trim() || servicePrincipalClientId,
    servicePrincipalOauthScope: env.DBX_SP_OAUTH_SCOPE?.trim() || "all-apis",
    stateSecret,
    allowedParentOrigins: origins,
    allowOpaqueParentOrigin,
    allowVeevaParentOrigins,
    port,
  };
}

function parseAgentSource(env: NodeJS.ProcessEnv): AgentSource {
  const agentId = env.DBX_GENIE_AGENT_ID?.trim();
  const view = env.GENIE_AGENT_DIRECTORY_VIEW?.trim();
  if (agentId && view) throw new Error("Set DBX_GENIE_AGENT_ID or GENIE_AGENT_DIRECTORY_VIEW, not both");
  if (agentId) {
    if (!/^[a-z0-9_-]{8,128}$/i.test(agentId)) throw new Error("DBX_GENIE_AGENT_ID is invalid");
    return { kind: "fixed", agentId };
  }
  if (!view) throw new Error("DBX_GENIE_AGENT_ID or GENIE_AGENT_DIRECTORY_VIEW is required");
  // The view name is interpolated into SQL, so accept only a plain three-part name.
  if (!/^[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+$/i.test(view)) {
    throw new Error("GENIE_AGENT_DIRECTORY_VIEW must be catalog.schema.view");
  }
  const warehouseId = required(env, "DBX_WAREHOUSE_ID");
  if (!/^[a-z0-9]{8,64}$/i.test(warehouseId)) throw new Error("DBX_WAREHOUSE_ID is invalid");
  return { kind: "directory", view, warehouseId };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function normalizeHost(value: string): string {
  return value.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

function parseOrigins(value: string, name: string): Set<string> {
  const origins = new Set<string>();
  for (const raw of value.split(",")) {
    const candidate = raw.trim();
    if (!candidate) continue;
    const url = new URL(candidate);
    if (url.origin !== candidate.replace(/\/$/, "")) {
      throw new Error(`${name} must contain origins only: ${candidate}`);
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost(url.hostname))) {
      throw new Error(`${name} entries must use HTTPS: ${candidate}`);
    }
    origins.add(url.origin);
  }
  return origins;
}

function isLocalhost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function parseBoolean(value: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`Expected true or false, received ${value}`);
}
