// Called again under the migration advisory lock immediately before any DDL.
// A missing deployment-state file is never evidence that the database is empty.
export async function assertEmptyDatabase(client) {
  const result = await client.query(`SELECT NOT (
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_namespace
      WHERE nspname NOT IN ('public', 'information_schema')
        AND left(nspname, 3) <> 'pg_'
    )
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::regnamespace)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace = 'public'::regnamespace)
  ) AS empty`);
  if (result.rows[0]?.empty !== true) {
    throw new Error('数据库已有内容，已拒绝首次安装迁移；保留现有数据卷，恢复 deploy/runtime 发布状态或由维护人员接管。');
  }
}
