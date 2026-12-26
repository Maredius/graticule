/**
 * Test de bout en bout (Playwright, Chromium) sur le build de production servi par `vite preview`.
 * Le réseau extérieur est simulé : rien ne sort vers la Géoplateforme ou les autres services, et
 * le test ne dépend pas de leur disponibilité.
 *
 * - `ok` : tuiles absentes (404, tuiles vides, comme hors de la couverture), autres services refusés ;
 * - `down` : tout le réseau extérieur échoue (tuiles comprises).
 *
 * Lancer : `npm run test:e2e` (build puis tests). `PW_CHROMIUM_PATH` désigne un Chromium local
 * si celui de Playwright n'est pas installé.
 */
import { after, before, test } from 'node:test';
import { inflateSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { preview, type PreviewServer } from 'vite';
import { chromium, type Browser, type Page } from 'playwright';

let server: PreviewServer;
let browser: Browser;
let baseUrl: string;

before(async () => {
  server = await preview({ preview: { port: 4317, strictPort: false, open: false }, logLevel: 'error' });
  baseUrl = server.resolvedUrls?.local[0] ?? 'http://localhost:4317/';
  browser = await chromium.launch(process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {});
});

after(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server?.httpServer.close(() => resolve()));
});

async function openApp(network: 'ok' | 'down'): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    acceptDownloads: true,
    serviceWorkers: 'block',
  });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(baseUrl).origin) return route.continue();
    if (network === 'ok' && url.pathname.endsWith('.pbf')) return route.fulfill({ status: 404, body: '' });
    return route.abort('failed');
  });
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.waitForFunction(() => /feuille \d{4}-[1-4]/.test(document.getElementById('layout-floating-summary')?.textContent ?? ''));
  return page;
}

const summary = (page: Page) => page.locator('#layout-floating-summary').textContent();

async function exportPdf(page: Page, format: 'vector' | 'palette' | 'geotiff' = 'palette'): Promise<Buffer> {
  await page.selectOption('#layout-export-format', format);
  if (format !== 'vector') await page.selectOption('#layout-dpi', '150');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 120_000 }),
    page.click('#btn-export-pdf'),
  ]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** Dimensions de la première page du PDF, en mm. */
function mediaBoxMm(pdf: Buffer): [number, number] {
  const m = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(pdf.toString('latin1'));
  assert.ok(m, 'MediaBox introuvable');
  return [(Number(m[1]) * 25.4) / 72, (Number(m[2]) * 25.4) / 72];
}

test('chargement : feuille DTM50 calée et statut « Non certifié » visible', { timeout: 60_000 }, async () => {
  const page = await openApp('ok');
  assert.match((await summary(page)) ?? '', /^DTM50 • feuille \d{4}-[1-4] • 1\s?:\s?50\s000/);
  assert.ok(await page.locator('#btn-product-status').isVisible());
  assert.ok(await page.locator('.sig-product-status').isVisible());
  await page.context().close();
});

test('modification de la feuille : série DTM100, puis déplacement de la carte', { timeout: 60_000 }, async () => {
  const page = await openApp('ok');
  await page.click('[data-mil-scale="100000"]');
  await page.waitForFunction(() => /^DTM100 • feuille \d{4} •/.test(document.getElementById('layout-floating-summary')?.textContent ?? ''));
  const before100 = await summary(page);
  // Glisser la carte d'environ deux feuilles vers l'ouest : la feuille calée change.
  const map = page.locator('#map');
  const box = (await map.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.95, y, { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction(
    (prev) => {
      const t = document.getElementById('layout-floating-summary')?.textContent ?? '';
      return /^DTM100 • feuille \d{4} •/.test(t) && t !== prev;
    },
    before100,
    { timeout: 15_000 },
  );
  await page.context().close();
});

test('export PDF : 570 × 780 mm en bilingue (AC annexe B.2), 570 × 750 mm en anglais seul (DPS § 7.2.4)', { timeout: 240_000 }, async () => {
  const page = await openApp('ok');
  for (const [lang, height] of [['en-fr', 780], ['en', 750]] as const) {
    await page.selectOption('#mil-language', lang, { force: true }); // réglage dans un volet replié
    const pdf = await exportPdf(page);
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
    const [w, h] = mediaBoxMm(pdf);
    assert.ok(Math.abs(w - 570) < 0.1 && Math.abs(h - height) < 0.1, `${lang} : ${w.toFixed(1)} × ${h.toFixed(1)} mm`);
    await page.waitForFunction(() => !(document.getElementById('btn-export-pdf') as HTMLButtonElement).disabled);
  }
  await page.context().close();
});

test('export PDF vectoriel : fond dans le flux de la page (affichage progressif), sans bloc raster', { timeout: 240_000 }, async () => {
  const page = await openApp('ok');
  // Avancement affiché pendant l'export.
  await page.evaluate(() => {
    const seen: [number, string][] = [];
    (window as unknown as { progressSeen: [number, string][] }).progressSeen = seen;
    new MutationObserver(() =>
      seen.push([
        parseInt(document.getElementById('pdf-export-progress-pct')?.textContent ?? '', 10),
        document.getElementById('pdf-export-progress-label')?.textContent ?? '',
      ]),
    ).observe(document.getElementById('pdf-export-progress')!, { subtree: true, childList: true, characterData: true });
  });
  const pdf = await exportPdf(page, 'vector');
  const progress = await page.evaluate(() => (window as unknown as { progressSeen: [number, string][] }).progressSeen);
  assert.ok(progress.every(([pct], i) => i === 0 || pct >= progress[i - 1][0]), 'la barre d’avancement recule');
  const tilesPct = Math.max(...progress.filter(([, label]) => label.startsWith('Tuiles')).map(([pct]) => pct));
  assert.ok(tilesPct >= 60, `la barre n’avance que jusqu’à ${tilesPct} % pendant le chargement des tuiles`);
  // Fichiers de tuiles absents du site de test : ce qui manque sur la feuille est signalé.
  await page.waitForSelector('#pdf-export-warning:not([hidden])');
  assert.match((await page.locator('#pdf-export-warning-text').textContent()) ?? '', /non dessinées sur la feuille : lignes électriques .*objets maritimes/);
  const raw = pdf.toString('latin1');
  assert.equal(raw.slice(0, 5), '%PDF-');
  assert.ok(!raw.includes('/GrtMap'), 'formulaire unique inattendu');
  // Flux de contenu de la page, compressé.
  const ref = /\/Type \/Page\b[^]*?\/Contents (\d+) 0 R/.exec(raw);
  assert.ok(ref, 'contenu de la page introuvable');
  const at = raw.indexOf(`\n${ref[1]} 0 obj`);
  const head = raw.indexOf('stream', at);
  assert.match(raw.slice(at, head), /\/Filter \/FlateDecode/);
  const start = raw.indexOf('\n', head) + 1;
  const content = inflateSync(pdf.subarray(start, raw.indexOf('endstream', start))).toString('latin1');
  // Fond (tracés et écritures de la carte) avant le quadrillage et l'habillage.
  assert.ok((content.match(/ re\b/g) ?? []).length > 0);
  assert.ok((content.match(/ [lc]\n/g) ?? []).length > 100, 'tracés du fond absents du flux de la page');
  assert.ok((content.match(/\bBT\b/g) ?? []).length > 10);
  // Dictionnaire des ressources de la page bien formé : images de l'habillage dans `/XObject`,
  // seuls les motifs du fond dans `/Pattern`.
  const res = /<<\n\/ProcSet \[[^\]]*\][^]*?\nendobj/.exec(raw)?.[0] ?? '';
  assert.equal((res.match(/<</g) ?? []).length, (res.match(/>>/g) ?? []).length, 'dictionnaire des ressources déséquilibré');
  const patterns = /\/Pattern <<([^>]*)/.exec(res)?.[1] ?? '';
  assert.ok(!/\/I\d/.test(patterns), 'image de l’habillage rangée parmi les motifs');
  // Pas de mosaïque raster : aucune image de la taille d'un bloc du fond.
  assert.ok(!/\/Width (\d{4,})/.test(raw), 'bloc raster inattendu');
  await page.context().close();
});

test('export GeoTIFF : fond seul, en palette, géoréférencé dans la projection de la feuille', { timeout: 240_000 }, async () => {
  const page = await openApp('ok');
  assert.equal(await page.locator('#layout-export-format').inputValue(), 'vector', 'PDF vectoriel par défaut');
  assert.ok(await page.locator('#layout-dpi-field').isHidden(), 'pas de résolution en vectoriel');
  const tif = await exportPdf(page, 'geotiff');
  assert.equal(tif.subarray(0, 4).toString('latin1'), 'II*\0');
  const ifd = tif.readUInt32LE(4);
  const tags = new Map<number, number>();
  for (let i = 0; i < tif.readUInt16LE(ifd); i++) {
    const e = ifd + 2 + i * 12;
    tags.set(tif.readUInt16LE(e), tif.readUInt32LE(e + 8));
  }
  assert.equal(tags.get(262) & 0xffff, 3, 'image en palette');
  for (const id of [320, 322, 324, 33550, 33922, 34735]) assert.ok(tags.has(id), `étiquette ${id} absente`);
  assert.ok(tif.includes(Buffer.from('Transverse Mercator')), 'projection de la feuille absente');
  assert.equal(await page.locator('#btn-export-pdf').textContent().then((t) => t?.trim()), 'Exporter en GeoTIFF');
  await page.context().close();
});

test('tuiles indisponibles : l’export aboutit et le signale', { timeout: 240_000 }, async () => {
  const page = await openApp('down');
  const pdf = await exportPdf(page);
  assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
  await page.waitForSelector('#pdf-export-warning:not([hidden])');
  assert.match((await page.locator('#pdf-export-warning-text').textContent()) ?? '', /indisponible/);
  await page.context().close();
});

test('annulation : aucun PDF, bouton rendu', { timeout: 60_000 }, async () => {
  const page = await openApp('ok');
  await page.selectOption('#layout-export-format', 'palette');
  await page.selectOption('#layout-dpi', '150');
  let downloaded = false;
  page.on('download', () => (downloaded = true));
  await page.click('#btn-export-pdf');
  await page.waitForSelector('#btn-cancel-export-pdf:not([hidden])');
  await page.click('#btn-cancel-export-pdf');
  await page.waitForFunction(() => !(document.getElementById('btn-export-pdf') as HTMLButtonElement).disabled, null, { timeout: 15_000 });
  assert.ok(await page.locator('#btn-cancel-export-pdf').isHidden());
  // Le message reste affiché malgré les tuiles encore en vol.
  await page.waitForTimeout(1000);
  assert.match((await page.locator('#pdf-export-progress-label').textContent()) ?? '', /annulé/);
  assert.equal(downloaded, false);
  await page.context().close();
});
