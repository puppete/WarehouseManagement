import { getPool } from '../../../lib/db.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export async function GET() {
  try {
    const result = await getPool().query("SELECT count(*)::int AS total FROM schema_migrations WHERE name IN ('001_auth.sql','002_warehouse.sql')");
    if (result.rows[0].total !== 2) throw new Error('migrations pending');
    return Response.json({status:'ok'}, {headers:{'Cache-Control':'no-store'}});
  } catch {
    return Response.json({status:'unavailable'}, {status:503,headers:{'Cache-Control':'no-store'}});
  }
}
