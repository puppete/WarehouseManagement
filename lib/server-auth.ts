import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { AuthError, SESSION_COOKIE, SESSION_SECONDS, assertUserAccess, getAuthConfig, getSessionUser, verifyWriteOrigin } from "./auth.mjs";

export type AppUser = {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "operator" | "viewer";
  warehouseId: string;
  mustChangePassword: boolean;
};

export async function getCurrentUser(): Promise<AppUser | null> {
  const cookieStore = await cookies();
  return getSessionUser(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function requireUser(options: { roles?: string[]; allowPasswordChange?: boolean } = {}): Promise<AppUser> {
  return assertUserAccess(await getCurrentUser(), options);
}

/** The configured public origin is authoritative; request Host and forwarding headers are not. */
export function verifyWriteRequest(request: Request): void {
  verifyWriteOrigin(request);
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const limit = 16 * 1024;
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > limit)) {
    throw new AuthError("提交内容过大。", 413, "BODY_TOO_LARGE");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError("请求内容不能为空。");
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new AuthError("提交内容过大。", 413, "BODY_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try {
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected object");
    return value;
  } catch {
    throw new AuthError("提交内容不是有效的 JSON 对象。");
  }
}

export function ensureKeys(body: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(body).some((key) => !keys.includes(key))) throw new AuthError("提交的参数不正确。");
}

export function authJson(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function authErrorResponse(error: unknown): NextResponse {
  if (error instanceof AuthError) {
    const response = authJson({ error: error.message, code: error.code }, error.status);
    if (error.retryAfter) response.headers.set("Retry-After", String(error.retryAfter));
    return response;
  }
  // Do not return database details, credentials, or request bodies to clients or logs.
  return authJson({ error: "服务暂时不可用，请稍后重试。", code: "INTERNAL_ERROR" }, 500);
}

const cookieOptions = () => ({
  httpOnly: true,
  secure: getAuthConfig().secureCookie,
  sameSite: "lax" as const,
  path: "/",
});

export function setSessionCookie(response: NextResponse, token: string, expiresAt: Date): void {
  response.cookies.set(SESSION_COOKIE, token, { ...cookieOptions(), maxAge: SESSION_SECONDS, expires: expiresAt });
}

export function clearSessionCookie(response: NextResponse): void {
  response.cookies.set(SESSION_COOKIE, "", { ...cookieOptions(), maxAge: 0, expires: new Date(0) });
}
