import { redirect } from "next/navigation";
import { getCurrentUser } from "../../lib/server-auth";
import LoginForm from "./login-form";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ changed?: string }> }) {
  const user = await getCurrentUser();
  if (user) redirect(user.mustChangePassword ? "/change-password" : "/");
  return <LoginForm passwordChanged={(await searchParams).changed === "1"} />;
}
