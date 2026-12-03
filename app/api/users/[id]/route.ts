import { updateUser } from "../../../../lib/auth.mjs";
import { authErrorResponse, authJson, clearSessionCookie, readJsonBody, requireUser, verifyWriteRequest } from "../../../../lib/server-auth";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    verifyWriteRequest(request);
    const actor = await requireUser({ roles: ["admin"] });
    const { id } = await context.params;
    const result = await updateUser(actor, id, await readJsonBody(request));
    const reauthenticate = result.sessionsRevoked && id === actor.id;
    const response = authJson({ ...result, reauthenticate });
    if (reauthenticate) clearSessionCookie(response);
    return response;
  } catch (error) { return authErrorResponse(error); }
}
