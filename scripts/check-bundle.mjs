/**
 * Budget de taille du site après `npm run build` : échoue si un script livré au navigateur
 * dépasse sa limite une fois compressé (gzip, comme en ligne). Relever une limite est possible,
 * mais doit être un choix.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const LIMITS_KB = { index: 320, 'pdf-worker': 280, 'geotiff-worker': 20 };
const dir = new URL('../dist/assets/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.js'));
let failed = false;

for (const [name, limit] of Object.entries(LIMITS_KB)) {
  const file = files.find((f) => f.startsWith(`${name}-`));
  if (!file) {
    console.error(`${name} : fichier introuvable dans dist/assets`);
    failed = true;
    continue;
  }
  const kb = gzipSync(readFileSync(new URL(file, dir)), { level: 9 }).length / 1000;
  const over = kb > limit;
  failed ||= over;
  console.log(`${over ? '✗' : '✓'} ${name} : ${kb.toFixed(0)} ko sur ${limit} (gzip)`);
}
process.exit(failed ? 1 : 0);
