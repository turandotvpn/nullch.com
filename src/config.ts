/**
 * Typed configuration. Single source of truth; reads env / .env, fails fast on
 * bad values. Runtime-tunable values live in the settings table instead.
 */
import { join } from "node:path";

export interface Config {
  port: number;
  host: string;
  baseUrl: string;
  dataDir: string;
  dbPath: string;
  uploadDir: string;
  secret: string; // used for IP-hash salting etc. MUST be set in production
  adminToken: string;
  sessionTtlDays: number;
  challengeTtlMinutes: number;
  challengeDifficultyBits: number;
  uploadMaxImageBytes: number;
  uploadMaxDocBytes: number;
  postMaxChars: number;
  threadTitleMaxChars: number;
  ipHashRetentionDays: number;
  attachmentOrphanTtlHours: number;
  imgurEnabled: boolean;
  imgurClientId: string;
  paymentNetwork: string;
  paymentAddress: string;
  paymentCurrency: string;
  errorWebhookUrl: string; // ERROR_WEBHOOK_URL — optional JSON POST sink for 5xx/crashes
  logLevel: "debug" | "info" | "warn" | "error";
  seedBoardsIfEmpty: boolean;
}

export function loadConfig(env: Record<string, string | undefined> = Bun.env): Config {
  // small local reader so tests can pass custom env without touching Bun.env
  const get = (n: string) => env[n];
  const s = (n: string, d: string) => (get(n) === undefined || get(n) === "" ? d : (get(n) as string));
  const i = (n: string, d: number) => {
    const v = get(n);
    if (v === undefined || v === "") return d;
    const n2 = Number(v);
    if (!Number.isInteger(n2) || n2 < 0) throw new Error(`env ${n} must be a non-negative integer, got: ${v}`);
    return n2;
  };
  const b = (n: string, d: boolean) => {
    const v = get(n);
    if (v === undefined || v === "") return d;
    return ["1", "true", "yes", "on"].includes(v.toLowerCase());
  };

  const dataDir = s("NULLCHAN_DATA_DIR", "./data");
  const imgurClientId = s("IMGUR_CLIENT_ID", "");

  return {
    port: i("PORT", 3131),
    host: s("HOST", "0.0.0.0"),
    baseUrl: s("NULLCHAN_BASE_URL", "http://localhost:3131"),
    dataDir,
    dbPath: s("NULLCHAN_DB_PATH", join(dataDir, "nullchan.db")),
    uploadDir: join(dataDir, "uploads"),
    secret: s("NULLCHAN_SECRET", ""),
    adminToken: s("NULLCHAN_ADMIN_TOKEN", ""),
    sessionTtlDays: i("NULLCHAN_SESSION_TTL_DAYS", 30),
    challengeTtlMinutes: i("NULLCHAN_CHALLENGE_TTL_MINUTES", 10),
    challengeDifficultyBits: i("NULLCHAN_CHALLENGE_DIFFICULTY_BITS", 20),
    uploadMaxImageBytes: i("NULLCHAN_MAX_IMAGE_BYTES", 10 * 1024 * 1024),
    uploadMaxDocBytes: i("NULLCHAN_MAX_DOC_BYTES", 25 * 1024 * 1024),
    postMaxChars: i("NULLCHAN_POST_MAX_CHARS", 20_000),
    threadTitleMaxChars: i("NULLCHAN_TITLE_MAX_CHARS", 200),
    ipHashRetentionDays: i("NULLCHAN_IP_HASH_RETENTION_DAYS", 14),
    attachmentOrphanTtlHours: i("NULLCHAN_ORPHAN_ATTACHMENT_TTL_HOURS", 24),
    imgurEnabled: b("IMGUR_ENABLED", false),
    imgurClientId,
    paymentNetwork: s("PAYMENT_NETWORK", "base"),
    paymentAddress: s("PAYMENT_ADDRESS", ""),
    errorWebhookUrl: s("ERROR_WEBHOOK_URL", ""),
    paymentCurrency: s("PAYMENT_CURRENCY", "USDC"),
    logLevel: s("NULLCHAN_LOG_LEVEL", "info") as Config["logLevel"],
    seedBoardsIfEmpty: b("NULLCHAN_SEED_BOARDS", true),
  };
}

/** Guardrails for production: refuse to boot with insecure defaults. */
export function assertProductionReady(cfg: Config): void {
  const problems: string[] = [];
  if (!cfg.secret) problems.push("NULLCHAN_SECRET is required (used for IP-hash salting)");
  if (!cfg.adminToken) problems.push("NULLCHAN_ADMIN_TOKEN is required (admin API)");
  if (cfg.secret.length < 32) problems.push("NULLCHAN_SECRET must be at least 32 chars");
  if (cfg.adminToken.length < 24) problems.push("NULLCHAN_ADMIN_TOKEN must be at least 24 chars");
  if (problems.length) {
    throw new Error(
      "Refusing to start with insecure configuration:\n  - " +
        problems.join("\n  - ") +
        "\nGenerate secrets with: openssl rand -hex 32",
    );
  }
}
