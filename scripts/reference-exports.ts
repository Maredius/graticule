/**
 * Exports de référence : ouvre le site en ligne dans Chromium, cale chaque feuille de
 * `tests/reference/exports.json` et enregistre son PDF vectoriel et son GeoTIFF, avec les vraies
 * tuiles et les vrais services. `scripts/check_exports.py` contrôle ensuite les fichiers.
 *
 * Usage : node scripts/reference-exports.ts DOSSIER [feuille…]
 * `SITE_URL` : autre adresse que le site ; `PW_CHROMIUM_PATH` : Chromium local.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';

const SITE_URL = process.env.SITE_URL || 'https://app.graticule.fr';
/** Vue de départ écrite dans `src/main.ts` : remplacée au chargement par le centre de la feuille. */
const START_VIEW = /\[2\.2137,46\.6033\]\),zoom:6\b/g;
const EXPORT_TIMEOUT_MS = 10 * 60_000;
const ATTEMPTS = 3;
const FORMATS = { vector: 'pdf', geotiff: 'tif' } as const;

interface Sheet {
  center: [number, number];
}

/** Site ouvert sur la feuille voulue, seule sa vue de départ étant changée. */
async function openSheet(browser: Browser, id: string, center: [number, number]): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true, serviceWorkers: 'block' });
  let replaced = 0;
  await context.route('**/assets/*.js', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(START_VIEW, () => {
      replaced++;
      return `[${center.join(',')}]),zoom:11`;
    });
    await route.fulfill({ response, body });
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.error(`  erreur dans la page : ${err.message}`));
  await page.goto(SITE_URL);
  await page.waitForFunction(() => /feuille \d/.test(document.getElementById('layout-floating-summary')?.textContent ?? ''));
  const summary = (await page.locator('#layout-floating-summary').textContent()) ?? '';
  if (replaced !== 1) throw new Error(`vue de départ introuvable dans le code du site (${replaced} remplacement)`);
  if (!summary.includes(`feuille ${id} `)) throw new Error(`feuille ${id} attendue, « ${summary} » affichée`);
  await page.click('#btn-lock-extent-floating');
  return page;
}

/** Enregistre l'export et rend les alertes que le site affiche à la fin. */
async function exportSheet(page: Page, format: keyof typeof FORMATS, path: string): Promise<string> {
  await page.selectOption('#layout-export-format', format);
  if (format !== 'vector') await page.selectOption('#layout-dpi', '150');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: EXPORT_TIMEOUT_MS }),
    page.click('#btn-export-pdf'),
  ]);
  await download.saveAs(path);
  await page.waitForFunction(() => !(document.getElementById('btn-export-pdf') as HTMLButtonElement).disabled);
  if (await page.locator('#pdf-export-warning').isHidden()) return '';
  return ((await page.locator('#pdf-export-warning-text').textContent()) ?? '').trim();
}

const [dir, ...only] = process.argv.slice(2);
if (!dir) throw new Error('Usage : node scripts/reference-exports.ts DOSSIER [feuille…]');
await mkdir(dir, { recursive: true });
const { sheets } = JSON.parse(await readFile(new URL('../tests/reference/exports.json', import.meta.url), 'utf8')) as {
  sheets: Record<string, Sheet>;
};
const browser = await chromium.launch(process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {});
const report: Record<string, { warnings: string[] }> = {};
try {
  for (const [id, { center }] of Object.entries(sheets)) {
    if (only.length > 0 && !only.includes(id)) continue;
    // Service public momentanément en panne : la feuille est refaite en entier avant de conclure.
    for (let attempt = 1; ; attempt++) {
      let page: Page | undefined;
      let warnings: string[];
      try {
        page = await openSheet(browser, id, center);
        warnings = [];
        for (const [format, ext] of Object.entries(FORMATS) as [keyof typeof FORMATS, string][]) {
          const start = Date.now();
          const warning = await exportSheet(page, format, join(dir, `${id}.${ext}`));
          console.log(`${id}.${ext} : ${Math.round((Date.now() - start) / 1000)} s${warning && `, alerte : ${warning}`}`);
          if (warning) warnings.push(`${ext} : ${warning}`);
        }
      } catch (err) {
        warnings = [`export impossible : ${err instanceof Error ? err.message : String(err)}`];
        console.error(`${id} : ${warnings[0]}`);
      } finally {
        await page?.context().close();
      }
      report[id] = { warnings };
      if (warnings.length === 0 || attempt === ATTEMPTS) break;
      await new Promise((resolve) => setTimeout(resolve, 60_000 * attempt));
    }
  }
} finally {
  await browser.close();
}
await writeFile(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
