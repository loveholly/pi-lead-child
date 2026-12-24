import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export const sha = value => createHash('sha256').update(value).digest('hex');
export function fingerprint(raw) {
  const { base, head, staged, unstaged } = JSON.parse(raw);
  return sha(JSON.stringify([base, head, staged, unstaged]));
}

export function permitted(root, files, name) {
  if (!Array.isArray(files) || !files.includes(name) || typeof name !== 'string' ||
    !name.split('/').every(s => /^[a-zA-Z0-9_][a-zA-Z0-9_. -]*$/.test(s))) throw new Error('File outside configured scope');
  const path = join(realpathSync(root), name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || stat.size > 128 * 1024) {
    throw new Error('Expected a small regular file without links');
  }
  const bytes = readFileSync(path);
  if (bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes)) throw new Error('Expected UTF-8 text');
  return { path, text: bytes.toString(), mode: stat.mode & 0o777 };
}
