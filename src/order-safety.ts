import { promises as fs, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ConfigError, ENV_NAMES, isReadOnlyMode } from './config.js';
import { logger } from './utils/logger.js';

/** Local caps on order size. These are this connector's own safety limits, not TD SYNNEX limits. */
export interface OrderLimits {
  maxLines: number;
  maxLineQuantity: number;
}

export const ORDER_LIMIT_ENV = {
  maxLines: 'TDSYNNEX_MAX_ORDER_LINES',
  maxLineQuantity: 'TDSYNNEX_MAX_LINE_QUANTITY',
} as const;

export const DEFAULT_ORDER_LIMITS: OrderLimits = {
  maxLines: 25,
  maxLineQuantity: 1000,
};

function positiveInt(raw: string | undefined, name: string, fallback: number): number {
  const t = raw?.trim();
  if (!t) return fallback;
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) throw new ConfigError(`Invalid ${name}: must be a positive whole number.`);
  return n;
}

/** Reads and validates the order caps. Throws ConfigError on a non-positive or non-numeric value. */
export function loadOrderLimits(env: NodeJS.ProcessEnv = process.env): OrderLimits {
  const d = DEFAULT_ORDER_LIMITS;
  const e = ORDER_LIMIT_ENV;
  return {
    maxLines: positiveInt(env[e.maxLines], e.maxLines, d.maxLines),
    maxLineQuantity: positiveInt(env[e.maxLineQuantity], e.maxLineQuantity, d.maxLineQuantity),
  };
}

/** A limit was exceeded or a confirm check failed. The message tells the agent what to do next. */
export class OrderLimitError extends Error {}

export function checkLineCount(count: number, limits: OrderLimits, what = 'order'): void {
  if (count > limits.maxLines) {
    throw new OrderLimitError(
      `This ${what} has ${count} lines; the local limit is ${limits.maxLines}. Split it into separate requests, each approved by the user, or ask whoever runs this connector to raise ${ORDER_LIMIT_ENV.maxLines}.`,
    );
  }
}

export function checkLineQuantity(qty: number, label: string, limits: OrderLimits): void {
  if (qty > limits.maxLineQuantity) {
    throw new OrderLimitError(
      `${label} is ${qty}; the local per-line limit is ${limits.maxLineQuantity}. Lower it, split it into separate orders each approved by the user, or ask whoever runs this connector to raise ${ORDER_LIMIT_ENV.maxLineQuantity}.`,
    );
  }
}

// ---------------------------------------------------------------------
// Preview -> confirm binding
// ---------------------------------------------------------------------

export const CONFIRM_TOKEN_TTL_MS = 30 * 60 * 1000;
export const CONFIRM_SECRET_ENV = 'TDSYNNEX_CONFIRM_SECRET';
export const CONFIRM_SECRET_MIN_BYTES = 32;
export const CONFIRM_STORE_ENV = ENV_NAMES.confirmStoreDir;

/** Per-process random key, used when TDSYNNEX_CONFIRM_SECRET is not set. Tokens then do not survive a restart or cross replicas. */
const processConfirmKey = randomBytes(32);

/**
 * Reads TDSYNNEX_CONFIRM_SECRET. Undefined when unset/blank; throws ConfigError (never echoing the
 * value) when it is shorter than CONFIRM_SECRET_MIN_BYTES UTF-8 bytes.
 */
export function loadConfirmSecret(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  const raw = env[CONFIRM_SECRET_ENV]?.trim();
  if (!raw) return undefined;
  if (Buffer.byteLength(raw, 'utf8') < CONFIRM_SECRET_MIN_BYTES) {
    throw new ConfigError(
      `Invalid ${CONFIRM_SECRET_ENV}: must be at least ${CONFIRM_SECRET_MIN_BYTES} bytes long. Use a random value, e.g. from \`openssl rand -hex 32\`.`,
    );
  }
  return Buffer.from(raw, 'utf8');
}

function confirmKey(): Buffer {
  return loadConfirmSecret() ?? processConfirmKey;
}

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x ?? null)).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** What a confirm token is bound to, besides the payload. */
export interface ConfirmScope {
  tool: string;
  accountId: string;
  customerId?: string;
}

function confirmMac(issuedAt: string, scope: ConfirmScope, payload: unknown): Buffer {
  const scopeHash = createHash('sha256').update(canonicalJson(scope)).digest('hex');
  return createHmac('sha256', confirmKey())
    .update(`${issuedAt}.${canonicalJson({ scope: scopeHash, payload })}`)
    .digest();
}

/** Token for the preview: `<issuedAt ms>.<HMAC-SHA256 hex>` over the normalized payload and scope (tool, account, customer). */
export function makeConfirmToken(scope: ConfirmScope, payload: unknown): string {
  const issuedAt = String(Date.now());
  return `${issuedAt}.${confirmMac(issuedAt, scope, payload).toString('hex')}`;
}

export interface ConfirmTokenStore {
  claim(token: string, expiresAt: number): Promise<void>;
  clear(): Promise<void>;
}

class InMemoryConfirmTokenStore implements ConfirmTokenStore {
  private readonly consumed = new Map<string, number>();

  async claim(token: string, expiresAt: number): Promise<void> {
    if (this.consumed.has(token)) {
      throw new OrderLimitError('This confirmToken was already used. If the earlier call failed or its outcome is unclear, check the current state with the read-only tools before previewing again.');
    }
    this.consumed.set(token, expiresAt);
  }

  async clear(): Promise<void> {
    this.consumed.clear();
  }
}

class FileConfirmTokenStore implements ConfirmTokenStore {
  constructor(private readonly dir: string) {}

  private async path(token: string): Promise<string> {
    return join(this.dir, `confirm-${token}`);
  }

  async claim(token: string, expiresAt: number): Promise<void> {
    const path = await this.path(token);
    try {
      const handle = await fs.open(path, 'wx', 0o600);
      await handle.close();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new OrderLimitError('This confirmToken was already used. If the earlier call failed or its outcome is unclear, check the current state with the read-only tools before previewing again.');
      }
      throw err;
    }
  }

  async clear(): Promise<void> {
    try {
      const entries = await fs.readdir(this.dir);
      await Promise.all(entries.map((entry) => fs.rm(join(this.dir, entry), { force: true })));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // A missing store directory is equivalent to an empty store.
        return;
      }
      throw err;
    }
  }
}

let confirmTokenStore: ConfirmTokenStore | undefined;

/**
 * Startup check for the durable confirm store. When TDSYNNEX_CONFIRM_STORE_DIR is set, the directory is
 * created if missing and probed with an exclusive-create write, so a directory this process cannot write
 * (for example a fresh volume mount created as root) stops the server at startup with a ConfigError
 * instead of failing every confirmed order later. Does nothing when the variable is unset or the server is read-only.
 */
export function assertConfirmStoreWritable(env: NodeJS.ProcessEnv = process.env): void {
  const dir = env[CONFIRM_STORE_ENV]?.trim();
  // Only confirmed writes use the store; read-only deployments do not need it to be writable.
  if (!dir || isReadOnlyMode(env)) return;
  const probe = join(dir, `.startup-probe-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new ConfigError(
      `${CONFIRM_STORE_ENV} points to a directory this process cannot write (${code}). ` +
        'Confirmed orders would fail, so the server refuses to start. Make the directory writable by the user the server runs as ' +
        '(UID 1001 in the container image), or unset the variable to use the in-memory store.',
    );
  }
  try {
    rmSync(probe, { force: true });
  } catch (err) {
    // Cleanup stays best-effort so startup continues; the leftover probe file is harmless.
    // Report the filesystem error code only, never the raw error or the configured path.
    logger.warn(
      CONFIRM_STORE_ENV + ' startup probe file could not be removed (' + fsErrorCode(err) + '). Startup continues; the leftover probe file is harmless.',
    );
  }
}

function getConfirmTokenStore(env: NodeJS.ProcessEnv = process.env): ConfirmTokenStore {
  const dir = env[CONFIRM_STORE_ENV]?.trim();
  if (dir) return new FileConfirmTokenStore(dir);
  confirmTokenStore ??= new InMemoryConfirmTokenStore();
  return confirmTokenStore;
}

export async function clearConsumedTokens(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const store = getConfirmTokenStore(env);
  await store.clear();
}

/**
 * Throws OrderLimitError unless `token` was issued for exactly this payload and scope within 30 minutes
 * and has not been used. On success the token is atomically claimed in the configured durable store before
 * the vendor call, so a replay or restart cannot place a second billable order.
 */
export async function consumeConfirmToken(scope: ConfirmScope, payload: unknown, token: string | undefined): Promise<void> {
  const mismatch = () =>
    new OrderLimitError(
      "This request doesn't match a preview. Call the tool without confirmToken first, show the preview to the user, and only after their explicit approval call again with the confirmToken it returns.",
    );
  const m = typeof token === 'string' ? /^(\d{1,15})\.([0-9a-f]{64})$/.exec(token) : null;
  if (!m) throw mismatch();
  const given = Buffer.from(m[2], 'hex');
  const expected = confirmMac(m[1], scope, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw mismatch();
  const now = Date.now();
  if (now - Number(m[1]) > CONFIRM_TOKEN_TTL_MS) {
    throw new OrderLimitError("This preview has expired. Run the preview again and get the user's OK before confirming.");
  }
  const expiresAt = Number(m[1]) + CONFIRM_TOKEN_TTL_MS;
  await getConfirmTokenStore().claim(m[2], expiresAt);
}

/** Filesystem error code (e.g. EACCES) only; never the raw error or a path. */
function fsErrorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'unknown error';
}
