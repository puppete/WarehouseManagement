import { resetUserPassword } from "../../../../../lib/auth.mjs";
import { authErrorResponse, authJson, clearSessionCookie, ensureKeys, readJsonBody, requireUser, verifyWriteRequest } from "../../../../../lib/server-auth";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    verifyWriteRequest(request);
    const actor = await requireUser({ roles: ["admin"] });
    const { id } = await context.params;
    const body = await readJsonBody(request);
    ensureKeys(body, ["password"]);
    const user = await resetUserPassword(actor, id, body.password);
    const response = authJson({ user, reauthenticate: id === actor.id });
    if (id === actor.id) clearSessionCookie(response);
    return response;
  } catch (error) { return authErrorResponse(error); }
}
