import { redirect } from 'next/navigation';
import { getCurrentUser } from '../lib/server-auth';
import WarehouseClient from './warehouse-client';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export default async function Home() {
  const user = await getCurrentUser();
  if (!user) redirect('/login');
  if (user.mustChangePassword) redirect('/change-password');
  return <WarehouseClient displayName={user.displayName} role={user.role} userId={user.id} warehouseId={user.warehouseId} />;
}
