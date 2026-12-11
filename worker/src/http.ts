/** HTTP helpers. Error bodies keep the Django contract: `detail` plus a machine-readable
 * `error_code` the app and dashboard branch on. */

export class ApiError extends Error {
  readonly status: number;
  readonly errorCode: string | undefined;
  readonly extra: Record<string, unknown> | undefined;

  constructor(status: number, detail: string, errorCode?: string, extra?: Record<string, unknown>) {
    super(detail);
    this.status = status;
    this.errorCode = errorCode;
    this.extra = extra;
  }

  toResponse(): Response {
    return json(this.status, {detail: this.message, ...(this.errorCode ? {error_code: this.errorCode} : {}), ...this.extra});
  }
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers},
  });
}

export function noContent(): Response {
  return new Response(null, {status: 204, headers: {'Cache-Control': 'no-store'}});
}

const MAX_BODY_BYTES = 16 * 1024;

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > MAX_BODY_BYTES) throw new ApiError(413, 'request body is too large');
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new ApiError(413, 'request body is too large');
  if (!text.trim()) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'request body must be JSON', 'invalid_json');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'request body must be a JSON object', 'invalid_json');
  }
  return body as Record<string, unknown>;
}

// --- Input validation ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const BLE_SESSION_ID = /^[0-9a-fA-F]{16}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function invalid(field: string, message: string): never {
  throw new ApiError(400, `${field}: ${message}`, 'invalid_request', {field});
}

export function requireUuid(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (!isUuid(value)) invalid(field, 'must be a UUID');
  return value.toLowerCase();
}

export function optionalUuid(body: Record<string, unknown>, field: string): string | null {
  const value = body[field];
  if (value === undefined || value === null || value === '') return null;
  if (!isUuid(value)) invalid(field, 'must be a UUID');
  return value.toLowerCase();
}

export function requireString(body: Record<string, unknown>, field: string, min: number, max: number): string {
  const value = body[field];
  if (typeof value !== 'string') invalid(field, 'is required');
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) invalid(field, `must be ${min} to ${max} characters`);
  return trimmed;
}

export function requireMatch(body: Record<string, unknown>, field: string, pattern: RegExp): string {
  const value = body[field];
  if (typeof value !== 'string' || !pattern.test(value)) invalid(field, 'has an invalid format');
  return value;
}

export function optionalMatch(body: Record<string, unknown>, field: string, pattern: RegExp): string | null {
  const value = body[field];
  if (value === undefined || value === null || value === '') return null;
  return requireMatch(body, field, pattern);
}

export function requireChoice<T extends string>(body: Record<string, unknown>, field: string, choices: readonly T[]): T {
  const value = body[field];
  if (typeof value !== 'string' || !(choices as readonly string[]).includes(value)) {
    invalid(field, `must be one of ${choices.join(', ')}`);
  }
  return value as T;
}
