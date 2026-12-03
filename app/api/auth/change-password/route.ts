import { changePassword } from "../../../../lib/auth.mjs";
import { authErrorResponse, authJson, clearSessionCookie, ensureKeys, readJsonBody, requireUser, verifyWriteRequest } from "../../../../lib/server-auth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    verifyWriteRequest(request);
    const user = await requireUser({ allowPasswordChange: true });
    const body = await readJsonBody(request);
    ensureKeys(body, ["currentPassword", "newPassword"]);
    await changePassword(user, body.currentPassword, body.newPassword);
    const response = authJson({ ok: true, redirect: "/login?changed=1" });
    clearSessionCookie(response);
    return response;
  } catch (error) { return authErrorResponse(error); }
}
