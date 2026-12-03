export function parseCSV(text: string): string[][] {
  const source = text.replace(/^\ufeff/, "");
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, closed = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') { quoted = false; closed = true; }
      else cell += ch;
    } else if (ch === '"') {
      if (cell.trim() || closed) throw new Error("CSV 引号格式不正确，请将含逗号的字段用双引号包住。");
      cell = ""; quoted = true;
    } else if (ch === ",") { row.push(cell); cell = ""; closed = false; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      row.push(cell); if (row.some(v => v.trim())) rows.push(row);
      row = []; cell = ""; closed = false;
    } else if (closed && ch.trim()) throw new Error("CSV 双引号后存在多余字符。");
    else if (!closed) cell += ch;
  }
  if (quoted) throw new Error("CSV 存在未闭合的双引号。");
  row.push(cell); if (row.some(v => v.trim())) rows.push(row);
  return rows;
}
export async function readCsvFile(file: File) {
  if (file.size > 5 * 1024 * 1024) throw new Error("文件不能超过 5 MB，请分批导入。");
  const bytes = await file.arrayBuffer();
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("gb18030").decode(bytes); }
}
export function validInteger(value: string, min = 0) { return /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value)) && Number(value) >= min && Number(value) <= 10000000; }
