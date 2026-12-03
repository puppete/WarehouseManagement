import { authErrorResponse, authJson, requireUser } from "../../../../lib/server-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try { return authJson({ user: await requireUser({ allowPasswordChange: true }) }); }
  catch (error) { return authErrorResponse(error); }
}
