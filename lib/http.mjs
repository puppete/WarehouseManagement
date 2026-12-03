export async function readJsonBody(request, limit = 2000000) {
  const fail = (message, status) => Object.assign(new Error(message), { status });
  if (Number(request.headers.get('content-length')) > limit) throw fail('提交内容过大，请分批处理。', 413);
  const reader = request.body?.getReader();
  if (!reader) throw fail('提交内容不能为空。', 400);
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw fail('提交内容过大，请分批处理。', 413); }
    chunks.push(value);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fail('提交内容格式无效。', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('提交内容格式无效。', 400);
  return body;
}
