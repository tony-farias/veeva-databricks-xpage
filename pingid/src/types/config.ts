export type GenieExperienceMode = "chat" | "research";

// The Genie Agents are not configured here: the broker lists the ones the
// signed-in user may open.
export interface GenieXPageConfig {
  workspaceHost: string;
  workspaceOrgId: string;
  authBrokerBaseUrl: string;
  // Arguments for ds.getSSOAccessToken. In the customer's MyInsights setup they
  // live in the Veeva Message AUTH_PROVIDER as "authIdentifier;;;providerName".
  ssoAuthIdentifier?: string;
  ssoProviderName?: string;
  defaultMode?: GenieExperienceMode;
}

export interface ResolvedGenieXPageConfig extends GenieXPageConfig {
  ssoAuthIdentifier: string;
  ssoProviderName: string;
  defaultMode: GenieExperienceMode;
}

declare global {
  interface Window {
    __GENIE_XPAGE_CONFIG__?: GenieXPageConfig;
  }
}

export {};
