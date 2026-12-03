#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { AuthError, createInitialAdmin, normalizeUsername, validatePassword } from '../lib/auth.mjs';
import { getPool } from '../lib/db.mjs';

function hiddenQuestion(prompt) {
  return new Promise((resolve, reject) => {
    let value = '';
    let finished = false;
    const previousRaw = Boolean(stdin.isRaw);
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write(prompt);
    function finish(error) {
      if (finished) return;
      finished = true;
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.setRawMode(previousRaw);
      stdin.pause();
      stdout.write('\n');
      if (error) reject(error); else resolve(value);
    }
    function onEnd() { finish(new AuthError('输入已中断。')); }
    function onData(chunk) {
      // Ignore terminal escape sequences (arrow keys, bracketed paste markers).
      const text = String(chunk).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
      for (const char of text) {
        if (finished) break;
        if (char === '\u0003' || char === '\u0004') { finish(new AuthError('初始化已取消。')); break; }
        if (char === '\r' || char === '\n') { finish(); break; }
        if (char === '\u007f' || char === '\b') { value = [...value].slice(0, -1).join(''); continue; }
        if (char >= ' ') {
          if (Buffer.byteLength(value + char, 'utf8') > 512) { finish(new AuthError('密码输入过长，未创建账号。')); break; }
          value += char;
        }
      }
    }
    stdin.on('data', onData);
    stdin.once('end', onEnd);
  });
}

async function main() {
  if (!stdin.isTTY || !stdout.isTTY || process.argv.length !== 2) {
    throw new AuthError('请在交互终端运行：docker compose exec app node scripts/create-admin.mjs。账号和密码只通过提示输入，不接受命令行参数。');
  }
  const pool = getPool();
  const { rows: [existing] } = await pool.query('SELECT count(*)::integer AS count FROM app_users');
  if (existing.count > 0) throw new AuthError('已有账号，初始化已停止；不会覆盖账号或仓库数据。');
  stdout.write('创建仓序首任管理员。密码输入不会显示在终端。\n');
  const readline = createInterface({ input: stdin, output: stdout, terminal: true });
  let username, displayName;
  try {
    username = normalizeUsername(await readline.question('管理员账号（3–64 位字母、数字、点、下划线或短横线）：'));
    displayName = (await readline.question('管理员姓名：')).trim();
  } finally { readline.close(); }
  const password = await hiddenQuestion('密码（12–128 个字符，不回显）：');
  validatePassword(password);
  const confirmation = await hiddenQuestion('再次输入密码（不回显）：');
  if (password !== confirmation) throw new AuthError('两次密码不一致，未创建账号。');
  const admin = await createInitialAdmin({ username, displayName, password }, pool);
  stdout.write(`管理员 ${admin.username} 已创建，可在系统登录页使用。\n`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof AuthError ? error.message : '创建失败，请确认数据库可用且已执行数据库迁移。'}\n`);
  process.exitCode = 1;
} finally {
  // end() is safe even after a validation failure and does not reveal connection details.
  try { await getPool().end(); } catch { /* No configured database, or already closed. */ }
}
