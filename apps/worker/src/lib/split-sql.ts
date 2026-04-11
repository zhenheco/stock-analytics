/**
 * 將一段 SQL 腳本依 statement 分隔。單引號 string literal 內的分號會被保留。
 * 支援 '' 作為 SQLite 的 escaped single quote。
 * 行註解 (-- ...) 會被剝除；不支援 block 註解（/* ... *\/）— 目前 migrations 沒用到。
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inString = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (!inString && ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === "'") {
      if (inString && sql[i + 1] === "'") {
        buf += "''";
        i += 2;
        continue;
      }
      inString = !inString;
      buf += ch;
      i++;
      continue;
    }
    if (ch === ';' && !inString) {
      const trimmed = buf.trim();
      if (trimmed.length > 0) out.push(trimmed);
      buf = '';
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  const tail = buf.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}
