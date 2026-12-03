import { authenticateUser } from "../../../../lib/auth.mjs";
import { authErrorResponse, authJson, readJsonBody, setSessionCookie, verifyWriteRequest } from "../../../../lib/server-auth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    verifyWriteRequest(request);
    const body = await readJsonBody(request);
    const session = await authenticateUser(body);
    const response = authJson({ user: session.user, redirect: session.user.mustChangePassword ? "/change-password" : "/" });
    setSessionCookie(response, session.token, session.expiresAt);
    return response;
  } catch (error) { return authErrorResponse(error); }
}
