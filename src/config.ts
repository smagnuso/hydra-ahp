import { delimiter, join } from "node:path";
import { homedir } from "node:os";

export const DEFAULT_PORT = 55590;

export interface TlsConfig {
  cert: string;
  key: string;
}

export interface Config {
  daemonUrl: string;
  wsUrl: string;
  token: string;
  extensionName: string;
  home: string;
  host: string;
  hostExplicit: boolean;
  port: number;
  tls: TlsConfig | undefined;
  preferredHost: string | undefined;
  allowedHosts: string[];
  idleMs: number | undefined;
  pollMs: number | undefined;
  warmPollMs: number | undefined;
  permissionDelayMs: number;
  debug: boolean;
  showImported: boolean;
  tokensPath: string;
  flagsPath: string;
  modelsPath: string;
  configsPath: string;
  modelOptionsPath: string;
  endpointPath: string;
  attachmentsPath: string;
  dirRoots: string[];
}

function numberFrom(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${key} must be a non-negative number, got ${raw}`);
  }
  return value;
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(1)) : path;
}

function tlsFrom(env: NodeJS.ProcessEnv): TlsConfig | undefined {
  const cert = env.HYDRA_AHP_TLS_CERT;
  const key = env.HYDRA_AHP_TLS_KEY;
  if (cert && key) {
    return { cert: expandHome(cert), key: expandHome(key) };
  }
  if (cert || key) {
    throw new Error("HYDRA_AHP_TLS_CERT and HYDRA_AHP_TLS_KEY must both be set or both omitted");
  }
  return undefined;
}

function booleanFrom(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  if (["1", "true", "yes", "on"].includes(raw.toLowerCase())) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(raw.toLowerCase())) {
    return false;
  }
  throw new Error(`${key} must be a boolean, got ${raw}`);
}

export function hydraHome(env: NodeJS.ProcessEnv): string {
  return env.HYDRA_ACP_HOME ?? join(homedir(), ".hydra-acp");
}

export function tokensPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "tokens.json");
}

export function flagsPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "flags.json");
}

export function modelsPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "models.json");
}

export function attachmentsPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "attachments");
}

export function configsPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "configs.json");
}

export function modelOptionsPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "model-options.json");
}

export function confPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "ahp.conf");
}

export function endpointPath(env: NodeJS.ProcessEnv): string {
  return join(hydraHome(env), "extensions", "ahp", "endpoint.json");
}

// Directories the folder picker may browse (directories only) at the scoped level; defaults to the home directory.
export function dirRoots(env: NodeJS.ProcessEnv): string[] {
  const raw = env.HYDRA_AHP_DIR_ROOTS;
  if (raw === undefined) {
    return [homedir()];
  }
  return raw.split(delimiter).filter((entry) => entry !== "");
}

// Hydra injects the daemon coordinates and the extension token; the HYDRA_AHP_* variables come from the config.json env block.
// Long enough for an auto-approver to answer first, so its requests never flash up in the client.
const DEFAULT_PERMISSION_DELAY_MS = 500;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.HYDRA_ACP_TOKEN;
  if (!token) {
    throw new Error("HYDRA_ACP_TOKEN is not set: hydra-ahp runs as a Hydra extension (register it as 'ahp' in config.json)");
  }
  const daemonUrl = env.HYDRA_ACP_DAEMON_URL ?? `http://127.0.0.1:${env.HYDRA_ACP_DAEMON_PORT ?? "55514"}`;
  const wsUrl = env.HYDRA_ACP_WS_URL ?? `${daemonUrl.replace(/^http/, "ws")}/acp`;
  const idleDays = numberFrom(env, "HYDRA_AHP_TOKEN_IDLE_DAYS");
  return {
    daemonUrl,
    wsUrl,
    token,
    // Hydra names each extension it runs, and records that name as the owner of what the extension creates.
    extensionName: env.HYDRA_ACP_EXTENSION_NAME || "ahp",
    home: hydraHome(env),
    host: env.HYDRA_AHP_HOST || "127.0.0.1",
    hostExplicit: Boolean(env.HYDRA_AHP_HOST),
    port: numberFrom(env, "HYDRA_AHP_PORT") ?? DEFAULT_PORT,
    tls: tlsFrom(env),
    preferredHost: env.HYDRA_AHP_PREFERRED_HOST || undefined,
    allowedHosts: (env.HYDRA_AHP_ALLOWED_HOSTS ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== ""),
    idleMs: idleDays === undefined ? undefined : idleDays * 24 * 60 * 60 * 1000,
    pollMs: numberFrom(env, "HYDRA_AHP_POLL_MS"),
    warmPollMs: numberFrom(env, "HYDRA_AHP_WARM_POLL_MS"),
    permissionDelayMs: numberFrom(env, "HYDRA_AHP_PERMISSION_DELAY_MS") ?? DEFAULT_PERMISSION_DELAY_MS,
    debug: env.HYDRA_AHP_LOG_LEVEL === "debug",
    // Sessions copied in from another machine are someone else's work and usually outnumber this machine's own.
    showImported: booleanFrom(env, "HYDRA_AHP_SHOW_IMPORTED", false),
    tokensPath: tokensPath(env),
    flagsPath: flagsPath(env),
    modelsPath: modelsPath(env),
    configsPath: configsPath(env),
    modelOptionsPath: modelOptionsPath(env),
    endpointPath: endpointPath(env),
    attachmentsPath: attachmentsPath(env),
    dirRoots: dirRoots(env),
  };
}
