import { redirect } from "next/navigation";
import { getCurrentUser } from "../../lib/server-auth";
import ChangePasswordForm from "./password-form";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function ChangePasswordPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return <ChangePasswordForm username={user.username} mustChangePassword={user.mustChangePassword} userId={user.id} warehouseId={user.warehouseId} />;
}
