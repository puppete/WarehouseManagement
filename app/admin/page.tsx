import { redirect } from "next/navigation";
import { getCurrentUser } from "../../lib/server-auth";
import { listUsers } from "../../lib/auth.mjs";
import UsersClient from "./users-client";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function AdminPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.mustChangePassword) redirect("/change-password");
  if (user.role !== "admin") redirect("/");
  return <UsersClient initialUsers={await listUsers(user)} currentUserId={user.id} warehouseId={user.warehouseId} />;
}
