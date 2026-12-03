import { createUser, listUsers } from "../../../lib/auth.mjs";
import { authErrorResponse, authJson, readJsonBody, requireUser, verifyWriteRequest } from "../../../lib/server-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try { return authJson({ users: await listUsers(await requireUser({ roles: ["admin"] })) }); }
  catch (error) { return authErrorResponse(error); }
}

export async function POST(request: Request) {
  try {
    verifyWriteRequest(request);
    const actor = await requireUser({ roles: ["admin"] });
    return authJson({ user: await createUser(actor, await readJsonBody(request)) }, 201);
  } catch (error) { return authErrorResponse(error); }
}
