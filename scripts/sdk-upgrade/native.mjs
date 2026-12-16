import { createHash } from 'node:crypto';
import { basename } from 'node:path';

// A failed capture can leave an old fixture on disk. Require fresh, successful
// results for exactly the defined cases before comparing either snapshot.
export function complete(rows, files, ids) {
  if (!Array.isArray(rows) || rows.length !== ids.length || files.size !== ids.length + 1 ||
      !files.get('tools.json')?.length) return false;
  const expected = new Set(ids);
  const byId = new Map(rows.map(row => [row?.case, row]));
  for (const [file, bytes] of files) {
    if (file === 'tools.json') continue;
    const id = basename(file, '.json');
    const row = byId.get(id);
    if (!expected.delete(id) || !row || row.error || !Number.isInteger(row.steps) || row.steps < 1 ||
        row.sha256 !== createHash('sha256').update(bytes).digest('hex')) return false;
    const fixture = JSON.parse(bytes);
    if (fixture.case !== id || fixture.steps?.length !== row.steps) return false;
  }
  return !expected.size;
}
