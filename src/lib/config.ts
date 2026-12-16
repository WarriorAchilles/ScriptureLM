/**
 * Server-only configuration: validated environment variables.
 *
 * Do **not** import this module from `"use client"` components or any client bundle.
 * Call sites (Route Handlers, Server Actions, server components, future worker) should
 * use `getServerEnv()` so values stay on the server.
 *
 * Step 16 (deployment): the same variable names can be populated from AWS Secrets Manager
 * or SSM Parameter Store in App Runner / ECS without changing this module’s API — inject
 * them into the process environment as today.
 */

import type { WorkspaceMode } from "./workspace-mode";

export type StorageBackend = "filesystem" | "s3";

export type ServerEnv = Readonly<{
  databaseUrl: string;
  workspaceMode: WorkspaceMode;
  /** Optional reference URL; app runtime still uses `databaseUrl` only (see README). */
  databaseUrlRdsDev: string;
  /** Where raw source blobs are stored (Step 06). */
  storageBackend: StorageBackend;
  /** Required when `storageBackend` is `filesystem`; absolute path to blob root. */
  sourceStorageRoot: string;
  /** Optional custom S3 API endpoint (LocalStack, MinIO). */
  s3Endpoint: string;
  awsRegion: string;
  s3Bucket: string;
  bedrockEmbeddingModelId: string;
  /** Must match `chunks.embedding` column width and Titan `dimensions` (Step 08). */
  embeddingDimensions: number;
  anthropicApiEnabled: boolean;
  anthropicApiKey: string;
  /** Chat tier: Short (Haiku). Default when `ANTHROPIC_MODEL_HAIKU` unset. */
  anthropicModelHaiku: string;
  /** Chat tier: Medium (Sonnet). Default when `ANTHROPIC_MODEL_SONNET` unset. */
  anthropicModelSonnet: string;
  /** Chat tier: Long (Opus). Default when `ANTHROPIC_MODEL_OPUS` unset. */
  anthropicModelOpus: string;
  /** Chat tier: Extra long (Fable). Default when `ANTHROPIC_MODEL_FABLE` unset. */
  anthropicModelFable: string;
  /** Session / JWT signing (Auth.js); `NEXTAUTH_SECRET` is still read as fallback. */
  authSecret: string;
  operatorIngestSecret: string;
  sqsQueueUrl: string;
  authGoogleId: string;
  authGoogleSecret: string;
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
  awsProfile: string;
}>;

const EMPTY = "";

function trimOrEmpty(value: string | undefined): string {
  return value?.trim() ?? EMPTY;
}

/** True when full env validation must pass before serving (prod build / explicit opt-in). */
export function isStrictEnvMode(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.REQUIRE_FULL_ENV === "1"
  );
}

/**
 * Returns true if the AWS SDK can resolve credentials (static keys, shared profile, or
 * role-based runtimes such as App Runner / Lambda).
 */
export function hasAwsCredentialChain(): boolean {
  const accessKeyId = trimOrEmpty(process.env.AWS_ACCESS_KEY_ID);
  const secretAccessKey = trimOrEmpty(process.env.AWS_SECRET_ACCESS_KEY);
  if (accessKeyId && secretAccessKey) {
    return true;
  }
  if (trimOrEmpty(process.env.AWS_PROFILE)) {
    return true;
  }
  if (trimOrEmpty(process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI)) {
    return true;
  }
  if (trimOrEmpty(process.env.AWS_EXECUTION_ENV)) {
    return true;
  }
  if (trimOrEmpty(process.env.AWS_LAMBDA_FUNCTION_NAME)) {
    return true;
  }
  return false;
}

function resolveAuthSecret(): string {
  return (
    trimOrEmpty(process.env.AUTH_SECRET) ||
    trimOrEmpty(process.env.NEXTAUTH_SECRET)
  );
}

/**
 * Blob storage for source files. Local mode defaults to the filesystem.
 */
export function resolveStorageBackend(): StorageBackend {
  const raw = trimOrEmpty(process.env.STORAGE_BACKEND).toLowerCase();
  if (raw === "filesystem") {
    return "filesystem";
  }
  if (raw === "s3") {
    return "s3";
  }
  return process.env.NODE_ENV === "production" && resolveWorkspaceMode() === "cloud"
    ? "s3"
    : "filesystem";
}

function resolveWorkspaceMode(): WorkspaceMode {
  const raw = trimOrEmpty(process.env.SCRIPTURELM_MODE) || "local";
  if (raw === "local" || raw === "cloud") return raw;
  throw new Error("SCRIPTURELM_MODE must be local or cloud.");
}

export function hasCloudModeConfig(env: Pick<ServerEnv,
  "anthropicApiEnabled" | "anthropicApiKey" | "awsRegion" | "bedrockEmbeddingModelId"
>): boolean {
  return env.anthropicApiEnabled && Boolean(env.anthropicApiKey && env.awsRegion && env.bedrockEmbeddingModelId);
}

function missingName(name: string): Error {
  return new Error(`Missing required environment variable: ${name}`);
}

function assertNonEmpty(name: string, value: string): void {
  if (!value) {
    throw missingName(name);
  }
}

function parseEmbeddingDimensions(): number {
  const raw = trimOrEmpty(process.env.EMBEDDING_DIMENSIONS);
  if (!raw) {
    return 1024;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      "Invalid EMBEDDING_DIMENSIONS: must be a positive integer (e.g. 1024 for Titan Text Embeddings v2).",
    );
  }
  return parsed;
}

/**
 * Throws with a clear message (variable name or credential guidance) if strict mode
 * requirements are not met. Safe to call from instrumentation and check-env.
 */
export function assertStrictServerEnv(): void {
  assertNonEmpty("DATABASE_URL", trimOrEmpty(process.env.DATABASE_URL));

  assertNonEmpty("OPERATOR_INGEST_SECRET", trimOrEmpty(process.env.OPERATOR_INGEST_SECRET));

  const blobBackend = resolveStorageBackend();
  if (blobBackend === "s3") {
    assertNonEmpty("AWS_REGION", trimOrEmpty(process.env.AWS_REGION));
    assertNonEmpty("S3_BUCKET", trimOrEmpty(process.env.S3_BUCKET));
  }
  if (blobBackend === "filesystem") {
    assertNonEmpty(
      "SOURCE_STORAGE_ROOT",
      trimOrEmpty(process.env.SOURCE_STORAGE_ROOT),
    );
  }

  const authSecret = resolveAuthSecret();
  if (!authSecret) {
    throw missingName("AUTH_SECRET (or NEXTAUTH_SECRET as fallback)");
  }

  if ((blobBackend === "s3" || trimOrEmpty(process.env.SQS_QUEUE_URL)) && !hasAwsCredentialChain()) {
    throw new Error(
      "Missing AWS credentials for strict mode: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, " +
        "or AWS_PROFILE (see AWS SDK config), or run with an IAM role (e.g. App Runner / Lambda).",
    );
  }
  if (trimOrEmpty(process.env.ANTHROPIC_API_ENABLED) === "1") {
    assertNonEmpty("ANTHROPIC_API_KEY", trimOrEmpty(process.env.ANTHROPIC_API_KEY));
  }
  assertWorkspaceModeConfig(buildServerEnv());
}

function assertMinimalDevServerEnv(): void {
  assertNonEmpty("DATABASE_URL", trimOrEmpty(process.env.DATABASE_URL));
}

function buildServerEnv(): ServerEnv {
  return {
    databaseUrl: trimOrEmpty(process.env.DATABASE_URL),
    workspaceMode: resolveWorkspaceMode(),
    databaseUrlRdsDev: trimOrEmpty(process.env.DATABASE_URL_RDS_DEV),
    storageBackend: resolveStorageBackend(),
    sourceStorageRoot: trimOrEmpty(process.env.SOURCE_STORAGE_ROOT),
    s3Endpoint: trimOrEmpty(process.env.S3_ENDPOINT_URL),
    awsRegion: trimOrEmpty(process.env.AWS_REGION),
    s3Bucket: trimOrEmpty(process.env.S3_BUCKET),
    bedrockEmbeddingModelId: trimOrEmpty(process.env.BEDROCK_EMBEDDING_MODEL_ID),
    embeddingDimensions: parseEmbeddingDimensions(),
    anthropicApiEnabled: trimOrEmpty(process.env.ANTHROPIC_API_ENABLED) === "1",
    anthropicApiKey: trimOrEmpty(process.env.ANTHROPIC_API_KEY),
    anthropicModelHaiku:
      trimOrEmpty(process.env.ANTHROPIC_MODEL_HAIKU) || "claude-haiku-4-5",
    anthropicModelSonnet:
      trimOrEmpty(process.env.ANTHROPIC_MODEL_SONNET) || "claude-sonnet-5",
    anthropicModelOpus:
      trimOrEmpty(process.env.ANTHROPIC_MODEL_OPUS) || "claude-opus-4-8",
    anthropicModelFable:
      trimOrEmpty(process.env.ANTHROPIC_MODEL_FABLE) || "claude-fable-5",
    authSecret: resolveAuthSecret(),
    operatorIngestSecret: trimOrEmpty(process.env.OPERATOR_INGEST_SECRET),
    sqsQueueUrl: trimOrEmpty(process.env.SQS_QUEUE_URL),
    authGoogleId: trimOrEmpty(process.env.AUTH_GOOGLE_ID),
    authGoogleSecret: trimOrEmpty(process.env.AUTH_GOOGLE_SECRET),
    awsAccessKeyId: trimOrEmpty(process.env.AWS_ACCESS_KEY_ID),
    awsSecretAccessKey: trimOrEmpty(process.env.AWS_SECRET_ACCESS_KEY),
    awsProfile: trimOrEmpty(process.env.AWS_PROFILE),
  };
}

function assertWorkspaceModeConfig(env: ServerEnv): void {
  if (env.workspaceMode === "cloud" && !hasCloudModeConfig(env)) {
    throw new Error("Cloud mode requires ANTHROPIC_API_ENABLED=1, ANTHROPIC_API_KEY, AWS_REGION, and BEDROCK_EMBEDDING_MODEL_ID.");
  }
}

let cachedEnv: ServerEnv | undefined;
let strictStartupValidated = false;

/** Clears cached env (for tests that mutate `process.env`). */
export function resetServerEnvCacheForTests(): void {
  cachedEnv = undefined;
  strictStartupValidated = false;
}

/**
 * Parsed, typed server environment. In `production` or when `REQUIRE_FULL_ENV=1`, all
 * strict fields must be set before this returns. In local dev otherwise, only
 * `DATABASE_URL` is required.
 */
export function getServerEnv(): ServerEnv {
  if (cachedEnv) {
    return cachedEnv;
  }
  if (isStrictEnvMode()) {
    assertStrictServerEnv();
  } else {
    assertMinimalDevServerEnv();
  }
  const env = buildServerEnv();
  assertWorkspaceModeConfig(env);
  cachedEnv = env;
  return cachedEnv;
}

/** Next.js instrumentation entry: no-op in edge; validates once in Node when strict. */
export function assertStrictServerEnvOnStartup(): void {
  if (!isStrictEnvMode()) {
    return;
  }
  if (strictStartupValidated) {
    return;
  }
  assertStrictServerEnv();
  strictStartupValidated = true;
}
