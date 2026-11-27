import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { WeeklyUsageSnapshot, WeeklyUsageSource } from "./types";
import { knownWindow, projectWeekly, validateBinding } from "./quota";
import type { AccountBinding, AccountObservation, QuotaSource, QuotaWindow, TelemetryIssue, WindowScope } from "./quota";

const DEFAULT_AUTH_FILE = join(homedir(), ".pi", "agent", "auth.json");
export class TelemetryError extends Error {
  constructor(readonly issue: TelemetryIssue, message: string) { super(message); }
}
const object = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
function timestamp(value: unknown): string | undefined {
  const ms = finite(value) ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}
function windowReading(id: string, label: string, raw: unknown, scope: WindowScope, durationSeconds: number | undefined, source: string, now: Date, claude = false): QuotaWindow {
  const value = object(raw);
  const used = claude ? value.utilization : value.used_percent;
  const absolute = timestamp(claude ? value.resets_at : value.reset_at);
  const relative = !claude && finite(value.reset_after_seconds) && value.reset_after_seconds >= 0 ? timestamp(now.getTime() / 1000 + value.reset_after_seconds) : undefined;
  const resetAt = absolute ?? relative;
  const valid = finite(used) && used >= 0 && used <= 100 && !!resetAt;
  return { id, label, scope, durationSeconds, usedPct: finite(used) && used >= 0 && used <= 100 ? used : undefined,
    resetAt, observedAt: now.toISOString(), source, revision: now.toISOString(), evidence: valid ? absolute ? "published" : "reconstructed" : "unavailable" };
}
/** All returned WHAM windows, with duration as identity rather than primary/secondary role.
 * Unknown durations/scopes remain unknown, never guessed as a weekly or model allowance. */
export function parseWhamUsage(body: unknown, account: AccountBinding, now = new Date()): AccountObservation {
  account = validateBinding(account);
  if (account.provider !== "openai-codex") throw new Error("WHAM requires an openai-codex binding.");
  const root = object(body), limits = object(root.rate_limit);
  const windows: QuotaWindow[] = [];
  const additional = root.additional_rate_limits;
  // An explicit null is a published absence. An omitted role is unknown.
  let inventoryComplete = Object.hasOwn(limits, "primary_window") && Object.hasOwn(limits, "secondary_window")
    && (additional == null || Array.isArray(additional));
  for (const [pool, raw, scope] of [["rate_limit", limits, { kind: "all" }],
    ...(Array.isArray(additional) ? additional.map((entry: unknown, index: number) => {
      const limit = object(entry);
      return [`additional:${typeof limit.limit_name === "string" ? limit.limit_name : index}`, object(limit.rate_limit), { kind: "unknown" }];
    }) : [])] as Array<[string, Record<string, any>, WindowScope]>) {
    if (!raw.primary_window && !raw.secondary_window) inventoryComplete = false;
    for (const role of ["primary_window", "secondary_window"]) {
      if (raw[role] == null) continue;
      const duration = object(raw[role]).limit_window_seconds;
      const seconds = finite(duration) && duration > 0 ? duration : undefined;
      const id = `${pool}:${seconds ?? role}`;
      const window = windowReading(id, `${pool} · ${seconds == null ? "duration unknown" : seconds === 18000 ? "5h" : seconds === 604800 ? "weekly" : `${seconds}s`}`, raw[role], scope, seconds, "codex-wham", now);
      window.providerLabel = role;
      // Duplicate durations cannot silently overwrite competing provider evidence.
      const duplicate = windows.find((entry) => entry.id === id);
      if (duplicate) { duplicate.scope = { kind: "unknown" }; window.id += `:${role}`; window.scope = { kind: "unknown" }; }
      windows.push(window);
    }
  }
  const complete = inventoryComplete && windows.every((window) => window.evidence !== "unavailable" && window.durationSeconds != null && window.scope.kind !== "unknown");
  return { account, windows, complete, issue: complete ? undefined : "partial", observedAt: now.toISOString(), source: "codex-wham", revision: now.toISOString() };
}
/** Unofficial telemetry shape; extra_usage is spend, not subscription percentage. */
export function parseClaudeUsage(body: unknown, account: AccountBinding, now = new Date()): AccountObservation {
  account = validateBinding(account);
  if (account.provider !== "anthropic") throw new Error("Claude telemetry requires an anthropic binding.");
  const root = object(body), windows: QuotaWindow[] = [];
  // A null five_hour with a published limits inventory that has no session row means
  // the plan has no 5h limit in force, not that the reading is missing.
  const noSessionLimit = root.five_hour === null && Array.isArray(root.limits) && !root.limits.some((limit: unknown) => object(limit).kind === "session");
  for (const key of ["five_hour", "seven_day", ...Object.keys(root).filter((key) => key.startsWith("seven_day_") && key !== "seven_day_breakdown")]) {
    if (root[key] == null && (key !== "five_hour" || noSessionLimit) && key !== "seven_day") continue;
    const family = key === "seven_day_sonnet" ? "sonnet" : key === "seven_day_opus" ? "opus" : undefined;
    const scope: WindowScope = key === "five_hour" || key === "seven_day" ? { kind: "all" } : family ? { kind: "models", families: [family] } : { kind: "unknown" };
    windows.push(windowReading(key, key.replaceAll("_", " "), root[key], scope, key === "five_hour" ? 18000 : 604800, "claude-oauth-usage", now, true));
  }
  if (Array.isArray(root.limits)) root.limits.forEach((raw: unknown, index: number) => {
    const value = object(raw);
    const namedId = value.kind === "session" ? "five_hour" : value.kind === "weekly_all" ? "seven_day" : undefined;
    const named = windows.find(window => window.id === namedId);
    // Published aliases are one window, but only when scope, usage and reset agree.
    if (value.scope === null && named && knownWindow(named) && value.percent === named.usedPct && timestamp(value.resets_at) === named.resetAt) return;
    const reading = value.weekly_scoped ?? { ...value, utilization: value.percent ?? value.utilization };
    // A model-only scope (e.g. weekly_scoped Fable) is a model allowance; surface or mixed scopes stay unknown.
    const model = object(object(value.scope).model), surface = object(value.scope).surface;
    const name = typeof model.display_name === "string" ? model.display_name : typeof model.id === "string" ? model.id : undefined;
    const family = name && surface == null ? /(sonnet|opus|haiku|fable)/i.exec(name)?.[1]?.toLowerCase() : undefined;
    const duration = value.group === "weekly" ? 604800 : value.group === "session" ? 18000 : undefined;
    windows.push(windowReading(`limits:${index}`, name ? `${duration === 604800 ? "weekly" : String(value.kind ?? "limit")} ${name}` : `additional limit ${index}`, reading,
      family ? { kind: "models", families: [family] } : { kind: "unknown" }, family ? duration : undefined, "claude-oauth-usage", now, true));
  });
  // Inventory completeness is separate from row validity: an unreadable known
  // Sonnet-only row need not stop Opus when both all-model windows are present.
  const complete = (root.five_hour != null || noSessionLimit) && root.seven_day != null && (root.limits == null || Array.isArray(root.limits));
  const partial = !complete || windows.some((window) => window.evidence === "unavailable" || window.scope.kind === "unknown");
  return { account, windows, complete, issue: partial ? "partial" : undefined, observedAt: now.toISOString(), source: "claude-oauth-usage", revision: now.toISOString() };
}
/** Every Pi process polls the same endpoints, so responses and 429 backoff are shared
 * through one file. Unset (tests, embedders) means every call goes to the network. */
let telemetryCachePath: string | undefined;
export function configureTelemetryCache(path: string | undefined) { telemetryCachePath = path; }
const BACKOFF_BASE_MS = 2 * 60_000, BACKOFF_MAX_MS = 30 * 60_000;
interface CacheEntry { fetchedAt?: number; body?: unknown; backoffUntil?: number; failures?: number }
async function readCache(path: string): Promise<Record<string, CacheEntry>> {
  try { return object(JSON.parse(await readFile(path, "utf8"))); } catch { return {}; }
}
async function updateCache(path: string, key: string, entry: CacheEntry) {
  const cache = await readCache(path), now = Date.now();
  for (const [name, value] of Object.entries(cache)) if (now - (object(value).fetchedAt ?? 0) > 86_400_000 && (object(value).backoffUntil ?? 0) < now) delete cache[name];
  cache[key] = entry;
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${now}.${Math.random().toString(16).slice(2)}.tmp`;
  try { await writeFile(temporary, JSON.stringify(cache), { mode: 0o600 }); await rename(temporary, path); }
  catch { /* Sharing is an optimisation; a failed write only costs extra polls. */ }
  finally { await unlink(temporary).catch(() => {}); }
}
/** Returns the body and when it was fetched; a cached body keeps its original fetch time. */
async function fetchUsage(url: string, headers: Record<string, string>, fetchFn: typeof fetch, signal?: AbortSignal, ttlMs = 110_000): Promise<{ body: unknown; fetchedAt: Date }> {
  const path = telemetryCachePath;
  // Hashing the credential keeps tokens out of the file and separates accounts.
  const key = createHash("sha256").update(JSON.stringify([url, headers])).digest("hex").slice(0, 32);
  const now = Date.now(), cached: CacheEntry = path ? object((await readCache(path))[key]) : {};
  const fresh = cached.body !== undefined && cached.fetchedAt !== undefined && now - cached.fetchedAt < ttlMs;
  if (fresh) return { body: cached.body, fetchedAt: new Date(cached.fetchedAt!) };
  if ((cached.backoffUntil ?? 0) > now) throw new TelemetryError("throttled", `Quota telemetry throttled (HTTP 429); backing off until ${new Date(cached.backoffUntil!).toLocaleTimeString()}.`);
  let response: Response;
  try { response = await fetchFn(url, { headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) }); }
  catch { throw new TelemetryError("network", "Quota telemetry network request failed or was cancelled."); }
  if (!response.ok) {
    const issue = response.status === 401 ? "authentication" : response.status === 403 ? "permission" : response.status === 429 ? "throttled" : "network";
    if (path && issue === "throttled") {
      const failures = (cached.failures ?? 0) + 1, retryAfter = Number(response.headers.get("retry-after")) * 1000 || 0;
      await updateCache(path, key, { ...cached, failures, backoffUntil: now + Math.max(Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS), retryAfter) });
    }
    throw new TelemetryError(issue, `Quota telemetry ${issue} (HTTP ${response.status}); ${issue === "permission" ? "check telemetry permission" : issue === "authentication" ? "repair authentication" : "retry later"}.`);
  }
  let body: unknown;
  try { body = await response.json(); if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(); }
  catch { throw new TelemetryError("malformed", "Quota telemetry returned malformed data."); }
  if (path) await updateCache(path, key, { fetchedAt: now, body });
  return { body, fetchedAt: new Date(now) };
}
export interface CodexCredentials { access?: string; accountId?: string }
export class WhamUsageSource implements QuotaSource, WeeklyUsageSource {
  readonly name = "codex-wham";
  constructor(private readonly options: { authFile?: string; credentials?: () => Promise<CodexCredentials>; fetchFn?: typeof fetch } = {}) {}
  async getObservation(signal?: AbortSignal): Promise<AccountObservation> {
    let credentials: CodexCredentials;
    try { credentials = this.options.credentials ? await this.options.credentials() : JSON.parse(await readFile(this.options.authFile ?? DEFAULT_AUTH_FILE, "utf8"))["openai-codex"]; }
    catch { throw new TelemetryError("authentication", "Codex credentials are unavailable."); }
    if (!credentials?.access) throw new TelemetryError("authentication", "Codex access credential is unavailable.");
    if (!credentials.accountId?.trim()) throw new TelemetryError("authentication", "Codex stable account binding is unavailable; repair authentication.");
    const account = { provider: "openai-codex", accountId: credentials.accountId };
    const { body, fetchedAt } = await fetchUsage("https://chatgpt.com/backend-api/wham/usage", { Authorization: `Bearer ${credentials.access}`, "ChatGPT-Account-Id": credentials.accountId }, this.options.fetchFn ?? fetch, signal);
    return parseWhamUsage(body, account, fetchedAt);
  }
  async getUsage(signal?: AbortSignal): Promise<WeeklyUsageSnapshot> {
    const snapshot = projectWeekly(await this.getObservation(signal));
    if (!snapshot) throw new TelemetryError("partial", "Codex API did not publish one complete all-model weekly-length quota window.");
    return snapshot;
  }
}
export interface ClaudeTelemetryCredentials { accessToken: string; account: AccountBinding; verified: true; scopes: string[] }
/** Verify the existing grant's profile permission and subscription identity.
 * A quota belongs to an account in an organization, not to a bearer token. */
export async function claudeProfileCredentials(accessToken: string | undefined, fetchFn: typeof fetch = fetch, signal?: AbortSignal): Promise<ClaudeTelemetryCredentials> {
  if (!accessToken) throw new TelemetryError("authentication", "Existing Claude OAuth credential is unavailable.");
  // The binding of a token does not change, so the shared cache keeps it for 6 h.
  const body = object((await fetchUsage("https://api.anthropic.com/api/oauth/profile",
    { Authorization: `Bearer ${accessToken}`, Accept: "application/json", "anthropic-beta": "oauth-2025-04-20" }, fetchFn, signal, 6 * 3_600_000)).body);
  const accountId = object(body.account).uuid, organizationId = object(body.organization).uuid;
  if (typeof accountId !== "string" || !accountId.trim() || typeof organizationId !== "string" || !organizationId.trim()) {
    throw new TelemetryError("malformed", "Claude profile did not verify a stable account and organization binding.");
  }
  // Successful profile access is the permission evidence; no token introspection.
  return { accessToken, account: { provider: "anthropic", accountId: JSON.stringify([accountId, organizationId]) }, verified: true, scopes: ["user:profile"] };
}
/** Opt-in observer only. Caller supplies existing authorized credentials and verified binding.
 * No cookies, client impersonation or inference/billing integration. */
export class ClaudeUsageSource implements QuotaSource {
  readonly name = "claude-oauth-usage";
  constructor(private readonly options: { enabled: boolean; credentials: (signal?: AbortSignal) => Promise<ClaudeTelemetryCredentials>; fetchFn?: typeof fetch }) {}
  async getObservation(signal?: AbortSignal): Promise<AccountObservation> {
    if (!this.options.enabled) throw new TelemetryError("permission", "Claude telemetry is not enabled.");
    const credentials = await this.options.credentials(signal);
    validateBinding(credentials.account);
    if (credentials.verified !== true || credentials.account.provider !== "anthropic" || !credentials.accessToken) throw new TelemetryError("authentication", "Explicit verified Claude telemetry credentials/binding are required.");
    if (!credentials.scopes.includes("user:profile")) throw new TelemetryError("permission", "Claude telemetry requires user:profile permission.");
    const { body, fetchedAt } = await fetchUsage("https://api.anthropic.com/api/oauth/usage", { Authorization: `Bearer ${credentials.accessToken}`, Accept: "application/json", "anthropic-beta": "oauth-2025-04-20" }, this.options.fetchFn ?? fetch, signal);
    return parseClaudeUsage(body, credentials.account, fetchedAt);
  }
}
/** Existing weekly callback compatibility; not a separate admission domain. */
export class CallbackUsageSource implements WeeklyUsageSource {
  constructor(readonly name: string, private readonly callback: (signal?: AbortSignal) => Promise<WeeklyUsageSnapshot | null>) {}
  getUsage(signal?: AbortSignal) { return this.callback(signal); }
}
export class FallbackUsageSource implements WeeklyUsageSource {
  readonly name = "fallback";
  constructor(private readonly sources: WeeklyUsageSource[]) {}
  async getUsage(signal?: AbortSignal): Promise<WeeklyUsageSnapshot | null> {
    const failures: string[] = [];
    for (const source of this.sources) {
      try { const result = await source.getUsage(signal); if (result) return result; failures.push(`${source.name}: no quota snapshot returned`); }
      catch (error) { failures.push(`${source.name}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    throw new Error(failures.join("; ") || "No quota source is configured.");
  }
}
