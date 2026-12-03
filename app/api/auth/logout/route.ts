import { cookies } from "next/headers";
import { SESSION_COOKIE, revokeSession } from "../../../../lib/auth.mjs";
import { authErrorResponse, authJson, clearSessionCookie, verifyWriteRequest } from "../../../../lib/server-auth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    verifyWriteRequest(request);
    await revokeSession((await cookies()).get(SESSION_COOKIE)?.value);
    const response = authJson({ ok: true });
    clearSessionCookie(response);
    return response;
  } catch (error) { return authErrorResponse(error); }
}
