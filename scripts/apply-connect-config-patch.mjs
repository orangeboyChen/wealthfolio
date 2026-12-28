#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const rootDir = process.cwd();

function filePath(relativePath) {
  return resolve(rootDir, relativePath);
}

function readText(relativePath) {
  return readFileSync(filePath(relativePath), "utf8");
}

function writeText(relativePath, content) {
  writeFileSync(filePath(relativePath), content);
}

function replaceOnce(content, from, to, label) {
  if (content.includes(to)) {
    return content;
  }

  const next = content.replace(from, to);
  if (next === content) {
    throw new Error(`Unable to update ${label}`);
  }

  return next;
}

function insertAfter(content, anchor, insert, label) {
  if (content.includes(insert)) {
    return content;
  }

  const index = content.indexOf(anchor);
  if (index === -1) {
    throw new Error(`Unable to find anchor for ${label}`);
  }

  return content.slice(0, index + anchor.length) + insert + content.slice(index + anchor.length);
}

function insertAfterAny(content, anchors, insert, label) {
  if (content.includes(insert)) {
    return content;
  }

  for (const anchor of anchors) {
    const index = content.indexOf(anchor);
    if (index !== -1) {
      return content.slice(0, index + anchor.length) + insert + content.slice(index + anchor.length);
    }
  }

  throw new Error(`Unable to find anchor for ${label}`);
}

function insertBefore(content, anchor, insert, label) {
  if (content.includes(insert)) {
    return content;
  }

  const index = typeof anchor === "string" ? content.indexOf(anchor) : content.search(anchor);
  if (index === -1) {
    throw new Error(`Unable to find anchor for ${label}`);
  }

  return content.slice(0, index) + insert + content.slice(index);
}

function updateBackend() {
  let content = readText("apps/server/src/api/connect.rs");

  content = insertBefore(
    content,
    /^(?:\/\/\/[^\n]*\n)*async fn create_connect_client\(/m,
    `// --- Connect Config endpoint (public, no auth required) ---

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectConfigResponse {
    pub enabled: bool,
    pub auth_url: Option<String>,
    pub auth_publishable_key: Option<String>,
    pub api_url: Option<String>,
    pub oauth_callback_url: Option<String>,
}

async fn get_connect_config() -> Json<ConnectConfigResponse> {
    let auth_url = connect_auth_url();
    let publishable_key = connect_auth_api_key();
    let api_url = crate::features::cloud_api_base_url();
    let oauth_callback_url = std::env::var("CONNECT_OAUTH_CALLBACK_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
        .or_else(|| option_env!("CONNECT_OAUTH_CALLBACK_URL").map(|v| v.trim_end_matches('/').to_string()));

    let enabled = auth_url.is_some()
        && publishable_key.is_some()
        && crate::features::cloud_sync_enabled();

    Json(ConnectConfigResponse {
        enabled,
        auth_url,
        auth_publishable_key: publishable_key,
        api_url,
        oauth_callback_url,
    })
}

`,
    "backend connect config block",
  );

  content = insertAfterAny(
    content,
    ["    let router = Router::new()\n", "    Router::new()\n"],
    `        // Connect config (public, no auth required)
        .route("/connect/config", get(get_connect_config))
`,
    "backend connect config route",
  );

  writeText("apps/server/src/api/connect.rs", content);
}

function updateFrontendCore() {
  let content = readText("apps/frontend/src/adapters/web/core.ts");
  content = insertAfter(
    content,
    "  // Wealthfolio Connect (Broker Sync)\n",
    `  get_connect_config: { method: "GET", path: "/connect/config" },
`,
    "frontend connect command",
  );
  writeText("apps/frontend/src/adapters/web/core.ts", content);
}

function updateConnectionStatus() {
  const connectedCheck = 'connection.status === "connected" && !connection.disabled';
  const selfHostedConnectedCheck =
    '(connection.status === "connected" || connection.status === "active") && !connection.disabled';

  const connectDir = "apps/frontend/src/features/wealthfolio-connect";
  const overview = `${connectDir}/lib/connect-overview.ts`;
  const statusChecks = [
    [`${connectDir}/components/connected-view.tsx`, connectedCheck, selfHostedConnectedCheck],
    // Newer Connect pages delegate the status check to the overview helper.
    existsSync(filePath(overview))
      ? [
          overview,
          'connection.status !== "connected" || !!connection.disabled',
          '(connection.status !== "connected" && connection.status !== "active") || !!connection.disabled',
        ]
      : [`${connectDir}/pages/connect-page.tsx`, connectedCheck, selfHostedConnectedCheck],
  ];

  for (const [relativePath, originalCheck, patchedCheck] of statusChecks) {
    let content = readText(relativePath);
    content = replaceOnce(
      content,
      originalCheck,
      patchedCheck,
      `self-hosted connection status in ${relativePath}`,
    );
    writeText(relativePath, content);
  }

  let content = readText("crates/connect/src/post_login_bootstrap.rs");
  content = replaceOnce(
    content,
    'status.eq_ignore_ascii_case("connected")',
    'status.eq_ignore_ascii_case("connected") || status.eq_ignore_ascii_case("active")',
    "post-login self-hosted connection status",
  );
  writeText("crates/connect/src/post_login_bootstrap.rs", content);
}

function updateServerCsp() {
  let content = readText("apps/server/src/api.rs");
  content = replaceOnce(
    content,
    "https://connect-staging.wealthfolio.app;",
    "https://connect-staging.wealthfolio.app https://wealthfolio-connect.home.nowcent.cn:54443;",
    "self-hosted Connect CSP origin",
  );
  writeText("apps/server/src/api.rs", content);
}

function updateFrontendConnectConfig() {
  const relativePath = "apps/frontend/src/lib/connect-config.ts";
  let content = readText(relativePath);
  const runtimeConfig = `/**
 * Wealthfolio Connect runtime configuration.
 *
 * Instead of relying on compile-time environment variables (import.meta.env),
 * the frontend fetches connect configuration from the backend at runtime.
 * This allows changing CONNECT_AUTH_URL, CONNECT_AUTH_PUBLISHABLE_KEY, etc.
 * via Docker environment variables without rebuilding the frontend.
 */

export interface ConnectConfig {
  enabled: boolean;
  authUrl: string | null;
  authPublishableKey: string | null;
  apiUrl: string | null;
  oauthCallbackUrl: string | null;
}

/**
 * Hook to fetch connect configuration from the backend.
 * The config is fetched once and cached indefinitely (staleTime: Infinity)
 * since these values don't change during a session.
 */
export function useConnectConfig() {
  return useQuery<ConnectConfig>({
    queryKey: ["connect-config"],
    queryFn: () => invoke<ConnectConfig>("get_connect_config", {}),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    retry: 2,
  });
}
`;

  if (!content.includes(runtimeConfig)) {
    content = `import { useQuery } from "@tanstack/react-query";
import { invoke } from "#platform";
${content.trimEnd()}

${runtimeConfig}`;
  }

  writeText(relativePath, content);
}

function updateFrontendProvider() {
  let content = readText("apps/frontend/src/features/wealthfolio-connect/providers/wealthfolio-connect-provider.tsx");

  content = content.replace('import { StartupScreen } from "@/components/startup-screen";\n', "");

  content = replaceOnce(
    content,
    /import \{ CONNECT_ENABLED(?:, CONNECT_OAUTH_CALLBACK_URL)? \} from "@\/lib\/connect-config";/,
    content.includes("const HOSTED_OAUTH_CALLBACK_URL = CONNECT_OAUTH_CALLBACK_URL;")
      ? 'import { CONNECT_OAUTH_CALLBACK_URL, useConnectConfig, type ConnectConfig } from "@/lib/connect-config";'
      : 'import { useConnectConfig, type ConnectConfig } from "@/lib/connect-config";',
    "connect config import",
  );

  content = replaceOnce(
    content,
    `// Auth configuration - these are public/publishable keys (safe for client-side)
// Can be overridden via environment variables: CONNECT_AUTH_URL and CONNECT_AUTH_PUBLISHABLE_KEY
const AUTH_URL = (import.meta.env.CONNECT_AUTH_URL as string) || "https://auth.wealthfolio.app";
const AUTH_PUBLISHABLE_KEY =
  (import.meta.env.CONNECT_AUTH_PUBLISHABLE_KEY as string) ||
  "sb_publishable_ZSZbXNtWtnh9i2nqJ2UL4A_NV8ZVutd";
`,
    `// Auth configuration defaults - used only when backend config is unavailable
const DEFAULT_AUTH_URL = "https://auth.wealthfolio.app";
const DEFAULT_AUTH_PUBLISHABLE_KEY = "sb_publishable_ZSZbXNtWtnh9i2nqJ2UL4A_NV8ZVutd";
`,
    "auth defaults",
  );

  content = replaceOnce(
    content,
    `const createSupabaseClient = () => {
  const storageKey = getAuthStorageKey(AUTH_URL);
  return createClient(AUTH_URL, AUTH_PUBLISHABLE_KEY, {
`,
    `const createSupabaseClient = (authUrl: string, publishableKey: string) => {
  const storageKey = getAuthStorageKey(authUrl);
  return createClient(authUrl, publishableKey, {
`,
    "supabase client factory",
  );

  content = replaceOnce(
    content,
    `function EnabledWealthfolioConnectProvider({ children }: { children: ReactNode }) {
`,
    `function EnabledWealthfolioConnectProvider({
  children,
  config,
}: {
  children: ReactNode;
  config: ConnectConfig;
}) {
  const authUrl = config.authUrl || DEFAULT_AUTH_URL;
  const publishableKey = config.authPublishableKey || DEFAULT_AUTH_PUBLISHABLE_KEY;
  const oauthCallbackUrl = config.oauthCallbackUrl || HOSTED_OAUTH_CALLBACK_URL;
`,
    "enabled provider signature",
  );

  content = replaceOnce(
    content,
    `  // Initialize Supabase client
  supabaseRef.current ??= createSupabaseClient();
`,
    `  // Initialize Supabase client with runtime config
  supabaseRef.current ??= createSupabaseClient(authUrl, publishableKey);
`,
    "enabled provider client init",
  );

  if (content.includes("? HOSTED_OAUTH_CALLBACK_URL")) {
    content = content.replaceAll("? HOSTED_OAUTH_CALLBACK_URL", "? oauthCallbackUrl");
  } else if (!content.includes("? oauthCallbackUrl")) {
    throw new Error("Unable to update hosted OAuth redirects");
  }

  const providerStart = content.indexOf(
    "export function WealthfolioConnectProvider({ children }: { children: ReactNode }) {",
  );
  const providerEnd = content.indexOf("\nexport const useWealthfolioConnect", providerStart);
  if (providerStart === -1 || providerEnd === -1) {
    throw new Error("Unable to locate main provider");
  }

  content = content.slice(0, providerStart) + `export function WealthfolioConnectProvider({ children }: { children: ReactNode }) {
  const { data: connectConfig, isLoading: isConfigLoading } = useConnectConfig();
  const [isCapabilityCheckComplete, setIsCapabilityCheckComplete] = useState(false);
  const [isCloudSyncAvailable, setIsCloudSyncAvailable] = useState(false);

  const isConnectEnabled = connectConfig?.enabled ?? false;

  useEffect(() => {
    if (isConfigLoading) return;
    if (!isConnectEnabled) {
      setIsCapabilityCheckComplete(true);
      return;
    }

    let cancelled = false;

    void getPlatform()
      .then((platform) => {
        if (cancelled) return;
        setIsCloudSyncAvailable(
          platform.capabilities?.cloud_sync ?? platform.capabilities?.connect_sync ?? true,
        );
      })
      .catch(() => {
        // Fall back to enabled on detection errors to preserve current behavior.
        if (cancelled) return;
        setIsCloudSyncAvailable(true);
      })
      .finally(() => {
        if (cancelled) return;
        setIsCapabilityCheckComplete(true);
      });

    return () => {
      cancelled = true;
    };
  }, [isConfigLoading, isConnectEnabled]);

  if (isConfigLoading || !isCapabilityCheckComplete) {
    return (
      <WealthfolioConnectContext.Provider
        value={{
          ...disabledContextValue,
          isEnabled: isConnectEnabled,
          isInitializing: true,
        }}
      >
        {children}
      </WealthfolioConnectContext.Provider>
    );
  }

  if (!isConnectEnabled || !isCloudSyncAvailable) {
    return (
      <WealthfolioConnectContext.Provider value={disabledContextValue}>
        {children}
      </WealthfolioConnectContext.Provider>
    );
  }

  return (
    <EnabledWealthfolioConnectProvider config={connectConfig!}>
      {children}
    </EnabledWealthfolioConnectProvider>
  );
}
` + content.slice(providerEnd);

  writeText("apps/frontend/src/features/wealthfolio-connect/providers/wealthfolio-connect-provider.tsx", content);
}

function updateTauri() {
  let content = readText("apps/tauri/src/commands/wealthfolio_connect.rs");

  if (!content.includes("use crate::services::{cloud_api_base_url, is_cloud_sync_enabled};")) {
    content = insertAfter(
      content,
      "use crate::context::ServiceContext;\n",
      "use crate::services::{cloud_api_base_url, is_cloud_sync_enabled};\n",
      "tauri services import",
    );
  }

  if (!content.includes("pub async fn get_connect_config()")) {
    content = insertBefore(
      content,
      "#[tauri::command]\n",
    `#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectConfigResponse {
    pub enabled: bool,
    pub auth_url: Option<String>,
    pub auth_publishable_key: Option<String>,
    pub api_url: Option<String>,
    pub oauth_callback_url: Option<String>,
}

#[tauri::command]
pub async fn get_connect_config() -> Result<ConnectConfigResponse, String> {
    let auth_url = option_env!("CONNECT_AUTH_URL")
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty());
    let publishable_key = option_env!("CONNECT_AUTH_PUBLISHABLE_KEY")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let api_url = cloud_api_base_url();
    let oauth_callback_url = option_env!("CONNECT_OAUTH_CALLBACK_URL")
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty());

    let enabled = auth_url.is_some()
        && publishable_key.is_some()
        && is_cloud_sync_enabled();

    Ok(ConnectConfigResponse {
        enabled,
        auth_url,
        auth_publishable_key: publishable_key,
        api_url,
        oauth_callback_url,
    })
}
`,
      "tauri connect config command",
    );
  }

  writeText("apps/tauri/src/commands/wealthfolio_connect.rs", content);

  content = readText("apps/tauri/src/lib.rs");
  if (!content.includes("commands::wealthfolio_connect::get_connect_config,")) {
    content = insertAfter(
      content,
      "            // Sync commands\n",
      "            commands::wealthfolio_connect::get_connect_config,\n",
      "tauri command registration",
    );
  }
  writeText("apps/tauri/src/lib.rs", content);

  content = readText("apps/tauri/src/services/mod.rs");
  if (!content.includes("is_cloud_sync_enabled")) {
    content = replaceOnce(
      content,
      "pub use connect_service::{cloud_api_base_url, ConnectService};\n",
      "pub use connect_service::{cloud_api_base_url, is_cloud_sync_enabled, ConnectService};\n",
      "tauri services export",
    );
  }
  writeText("apps/tauri/src/services/mod.rs", content);
}

function main() {
  updateBackend();
  updateServerCsp();
  updateFrontendCore();
  updateConnectionStatus();
  updateFrontendConnectConfig();
  updateFrontendProvider();
  updateTauri();
  console.log("Applied connect config transformations.");
}

main();
