import type { GenieXPageConfig, ResolvedGenieXPageConfig } from "../types/config";
import { hasInjectedAccessToken } from "./pingToken";

const defaults: ResolvedGenieXPageConfig = {
  authBrokerBaseUrl: "",
  ssoAuthIdentifier: "",
  ssoProviderName: "",
  defaultMode: "chat",
};

export function getConfig(): ResolvedGenieXPageConfig {
  const supplied: Partial<GenieXPageConfig> = window.__GENIE_XPAGE_CONFIG__ ?? {};
  return {
    ...defaults,
    ...supplied,
    authBrokerBaseUrl: (supplied.authBrokerBaseUrl ?? "").replace(/\/$/, ""),
    ssoAuthIdentifier: (supplied.ssoAuthIdentifier ?? "").trim(),
    ssoProviderName: (supplied.ssoProviderName ?? "").trim(),
  };
}

export function configProblems(config: ResolvedGenieXPageConfig): string[] {
  const problems: string[] = [];
  if (!isUsableBrokerUrl(config.authBrokerBaseUrl)) {
    problems.push("authBrokerBaseUrl is missing or still contains REPLACE-ME");
  }
  // A token injected for local testing does not need the SSO bridge.
  if (!hasInjectedAccessToken()) {
    if (!isConfigured(config.ssoAuthIdentifier)) problems.push("ssoAuthIdentifier is missing or still contains REPLACE-ME");
    if (!isConfigured(config.ssoProviderName)) problems.push("ssoProviderName is missing or still contains REPLACE-ME");
  }
  return problems;
}

// The broker reports its workspace, so the X-Page needs no workspace config.
// An Azure Databricks host names exactly one workspace, so no ?o= is needed.
export function genieWorkspaceUrl(workspaceUrl: string | undefined, agentId: string): string | null {
  if (!workspaceUrl || !/^https:\/\//.test(workspaceUrl)) return null;
  return `${workspaceUrl.replace(/\/$/, "")}/genie/rooms/${encodeURIComponent(agentId)}`;
}

function isConfigured(value: string): boolean {
  return Boolean(value) && !/replace-me/i.test(value);
}

function isUsableBrokerUrl(value: string): boolean {
  if (!value || /replace-me/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
  } catch {
    return false;
  }
}
