/**
 * Incorporation du fond vectoriel (voir `vector-recorder.ts`) dans le PDF de jsPDF.
 *
 * Le fond est écrit dans le flux de contenu de la page, couche par couche. Ses ressources
 * (motifs répétés, images, opacités et masques d'effacement) ne sont pas des objets que jsPDF
 * sait écrire lui-même : elles sont ajoutées à la sortie du document par ses points d'extension
 * (`putResources`, `putGStateDict`, `putXobjectDict`).
 */

import { GState, type jsPDF } from 'jspdf';
import { zlibSync } from 'fflate';
import type { VecImage, VectorMapBody } from './pdf-types.ts';

/** Familles de la police étroite enregistrées par `pdf-marginalia.ts`. */
const CONDENSED = 'GratCondensed';
const CONDENSED_MEDIUM = 'GratCondensedMedium';
const CONDENSED_LIGHT = 'GratCondensedLight';

interface JsPdfFont {
  id: string;
  encoding: string;
  objectNumber: number;
}

interface JsPdfInternal {
  write: (s: string) => void;
  newObject: () => number;
  putStream: (o: { data: string; additionalKeyValues?: Array<{ key: string; value: string | number }>; alreadyAppliedFilters?: string[]; filters?: string[]; objectId?: number }) => void;
  events: { subscribe: (name: string, fn: () => void) => void };
  getFont: (family?: string, style?: string) => JsPdfFont;
}

function bytesToBinaryString(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]));
  }
  return parts.join('');
}

function asciiBytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function flate(bytes: Uint8Array): string {
  return bytesToBinaryString(zlibSync(bytes, { level: 6 }));
}

/** Choisit la police incorporée la plus proche d'une graisse et d'un style CSS. */
function fontFor(doc: jsPDF, condensed: boolean, weight: number, italic: boolean): JsPdfFont {
  const internal = doc.internal as unknown as JsPdfInternal;
  const families = doc.getFontList() as Record<string, string[]>;
  const has = (family: string, style: string) => Boolean(families[family]?.includes(style));
  if (condensed) {
    if (weight <= 350 && has(CONDENSED_LIGHT, italic ? 'italic' : 'normal')) return internal.getFont(CONDENSED_LIGHT, italic ? 'italic' : 'normal');
    if (weight >= 450 && weight < 600 && has(CONDENSED_MEDIUM, italic ? 'italic' : 'normal')) return internal.getFont(CONDENSED_MEDIUM, italic ? 'italic' : 'normal');
    const style = weight >= 600 ? (italic ? 'bolditalic' : 'bold') : italic ? 'italic' : 'normal';
    if (has(CONDENSED, style)) return internal.getFont(CONDENSED, style);
  }
  const style = weight >= 600 ? (italic ? 'bolditalic' : 'bold') : italic ? 'italic' : 'normal';
  return internal.getFont('helvetica', style);
}

/** Texte au codage de la police : glyphes de la police incorporée, sinon WinAnsi. */
function encodeText(doc: jsPDF, font: JsPdfFont, s: string): string {
  if (font.encoding === 'Identity-H') {
    const escape16 = (doc as unknown as { pdfEscape16: (t: string, f: JsPdfFont) => string }).pdfEscape16;
    return `<${escape16(s, font)}>`;
  }
  const latin = s
    .replace(/[\u2009\u202f\u00a0]/g, ' ')
    .replace(/[\u2212\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'");
  let hex = '';
  for (const ch of latin) {
    const code = ch.charCodeAt(0);
    hex += (code < 256 ? code : 63).toString(16).padStart(2, '0');
  }
  return `<${hex}>`;
}

function mat(m: number[]): string {
  return m.map((v) => String(Math.round(v * 10000) / 10000)).join(' ');
}

/** Taille des morceaux écrits dans le flux de la page. */
const CHUNK_CHARS = 1 << 16;

/**
 * Écrit le fond vectoriel directement dans le flux de contenu de la page courante (sous
 * l'habillage), découpé au cadre utile et dans l'ordre des couches : les lecteurs
 * PDF affichent alors la carte au fur et à mesure (surfaces, puis réseaux, puis écritures) au
 * lieu d'attendre la fin d'un formulaire unique. Les polices de l'habillage doivent déjà être
 * enregistrées (`registerCondensed`) ; `condensedFonts` dit si elles le sont. `drawGrid` est appelé
 * sous les écritures, dont le halo interrompt ainsi le quadrillage (catalogue § 4.5).
 */
export function placeVectorMap(
  doc: jsPDF,
  body: VectorMapBody,
  clipMm: { x: number; y: number; w: number; h: number },
  condensedFonts: boolean,
  drawGrid: () => void,
): void {
  const internal = doc.internal as unknown as JsPdfInternal;
  // Le dictionnaire `/ExtGState` de la page n'est écrit (avec l'évènement `putGStateDict`) que si
  // jsPDF connaît au moins un état graphique : on lui en déclare un, neutre.
  if (body.alphas.length > 0 || body.masks.length > 0) {
    doc.addGState('GrtOpaque', new GState({ opacity: 1 }));
  }

  writeItems(doc, internal, body.items.slice(0, body.labelsAt), clipMm, condensedFonts);
  drawGrid();
  writeItems(doc, internal, body.items.slice(body.labelsAt), clipMm, condensedFonts);

  // Ressources de la page : images, motifs, opacités et masques, écrits à la sortie du document.
  let written = false;
  const imageObjects = new Map<string, number>();
  const patternObjects = new Map<string, number>();
  const gsEntries: string[] = [];
  internal.events.subscribe('putResources', () => {
    if (written) return;
    written = true;
    writeObjects(internal, body, imageObjects, patternObjects, gsEntries);
    // Abonnés ici, à la sortie, pour passer après ceux de jsPDF (le greffon d'images s'abonne à
    // `putXobjectDict` lors du premier `addImage`, qui peut suivre le fond).
    internal.events.subscribe('putGStateDict', () => {
      if (gsEntries.length) internal.write(gsEntries.join(' '));
    });
    internal.events.subscribe('putXobjectDict', () => {
      const images = [...imageObjects].map(([n, id]) => `/${n} ${id} 0 R`).join(' ');
      if (images) internal.write(images);
      // jsPDF n'a pas de motif à lui (pas de `/Pattern` écrit) : on ferme `/XObject` et on ouvre
      // `/Pattern`, que le `>>` de jsPDF refermera.
      if (patternObjects.size > 0) {
        internal.write(`>> /Pattern << ${[...patternObjects].map(([n, id]) => `/${n} ${id} 0 R`).join(' ')}`);
      }
    });
  });
}

/** Écrit une suite d'éléments du fond dans le flux de la page, découpée au cadre utile. */
function writeItems(
  doc: jsPDF,
  internal: JsPdfInternal,
  items: VectorMapBody['items'],
  clipMm: { x: number; y: number; w: number; h: number },
  condensedFonts: boolean,
): void {
  if (!items.length) return;
  doc.saveGraphicsState();
  doc.rect(clipMm.x, clipMm.y, clipMm.w, clipMm.h, null);
  doc.clip();
  doc.discardPath();
  const fontCache = new Map<string, JsPdfFont>();
  let chunk = '';
  for (const it of items) {
    if (typeof it === 'string') {
      chunk += it;
    } else {
      const key = `${it.weight}|${it.italic}`;
      let font = fontCache.get(key);
      if (!font) {
        font = fontFor(doc, condensedFonts, it.weight, it.italic);
        fontCache.set(key, font);
      }
      chunk += `BT\n/${font.id} 1 Tf\n${it.mode} Tr\n${mat(it.m)} Tm\n${encodeText(doc, font, it.s)} Tj\nET\n`;
    }
    if (chunk.length >= CHUNK_CHARS) {
      internal.write(chunk.endsWith('\n') ? chunk.slice(0, -1) : chunk);
      chunk = '';
    }
  }
  if (chunk) internal.write(chunk.endsWith('\n') ? chunk.slice(0, -1) : chunk);
  doc.restoreGraphicsState();
}

function writeObjects(
  pdf: JsPdfInternal,
  b: VectorMapBody,
  imageObjects: Map<string, number>,
  patternObjects: Map<string, number>,
  gsEntries: string[],
): void {
  const out = pdf.write;
  // Images (cellules des motifs et replis raster).
  for (const img of b.images) imageObjects.set(img.name, putImage(pdf, img));

  // Motifs répétés : une image par cellule, dans l'espace du canevas (y vers le bas).
  for (const p of b.patterns) {
    const id = pdf.newObject();
    const tint = b.images.find((i) => i.name === p.image)?.color;
    const color = tint ? `${tint.map((c) => Math.round(c * 1000) / 1000).join(' ')} rg ` : '';
    const cell = `${color}q ${mat([p.cellW, 0, 0, -p.cellH, 0, p.cellH])} cm /${p.image} Do Q`;
    pdf.putStream({
      data: cell,
      filters: [],
      objectId: id,
      additionalKeyValues: [
        { key: 'Type', value: '/Pattern' },
        { key: 'PatternType', value: 1 },
        { key: 'PaintType', value: 1 },
        { key: 'TilingType', value: 1 },
        { key: 'BBox', value: `[0 0 ${p.cellW} ${p.cellH}]` },
        { key: 'XStep', value: p.cellW },
        { key: 'YStep', value: p.cellH },
        { key: 'Matrix', value: `[${mat(p.matrix)}]` },
        { key: 'Resources', value: `<< /XObject << /${p.image} ${imageObjects.get(p.image)} 0 R >> >>` },
      ],
    });
    out('endobj');
    patternObjects.set(p.name, id);
  }

  // Opacités.
  for (const a of b.alphas) {
    const id = pdf.newObject();
    out(`<< /Type /ExtGState /ca ${a.ca} /CA ${a.CA} >>`);
    out('endobj');
    gsEntries.push(`/${a.name} ${id} 0 R`);
  }

  // Masques d'effacement : groupe de luminance blanc (visible), formes effacées en noir.
  const bbox = `[0 0 ${b.widthPt} ${b.heightPt}]`;
  for (const m of b.masks) {
    const groupId = pdf.newObject();
    const data = flate(asciiBytes(`1 g\n0 0 ${b.widthPt} ${b.heightPt} re f\n${m.items.join('')}`));
    pdf.putStream({
      data,
      filters: [],
      alreadyAppliedFilters: ['/FlateDecode'],
      objectId: groupId,
      additionalKeyValues: [
        { key: 'Type', value: '/XObject' },
        { key: 'Subtype', value: '/Form' },
        { key: 'BBox', value: bbox },
        { key: 'Group', value: '<< /Type /Group /S /Transparency /CS /DeviceGray >>' },
        { key: 'Resources', value: '<< >>' },
      ],
    });
    out('endobj');
    const gsId = pdf.newObject();
    out(`<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G ${groupId} 0 R >> >>`);
    out('endobj');
    gsEntries.push(`/${m.name} ${gsId} 0 R`);
  }
}

/**
 * Image RVB et son masque d'opacité ; cellule de motif (teinte unie) en pochoir 1 bit, peint de
 * la couleur courante : bien plus rapide à afficher qu'une image à masque de transparence, et
 * net à l'impression (tuiles de l'annexe I à 600 DPI et plus).
 */
function putImage(pdf: JsPdfInternal, img: VecImage): number {
  if (img.color) return putStencil(pdf, img);
  const n = img.w * img.h;
  const rgb = new Uint8Array(n * 3);
  const alpha = new Uint8Array(n);
  let translucent = false;
  for (let i = 0; i < n; i++) {
    const a = img.rgba[i * 4 + 3];
    alpha[i] = a;
    if (a < 255) translucent = true;
    rgb[i * 3] = img.rgba[i * 4];
    rgb[i * 3 + 1] = img.rgba[i * 4 + 1];
    rgb[i * 3 + 2] = img.rgba[i * 4 + 2];
  }
  let smaskId = 0;
  if (translucent) {
    smaskId = pdf.newObject();
    pdf.putStream({
      data: flate(alpha),
      filters: [],
      alreadyAppliedFilters: ['/FlateDecode'],
      objectId: smaskId,
      additionalKeyValues: [
        { key: 'Type', value: '/XObject' },
        { key: 'Subtype', value: '/Image' },
        { key: 'Width', value: img.w },
        { key: 'Height', value: img.h },
        { key: 'ColorSpace', value: '/DeviceGray' },
        { key: 'BitsPerComponent', value: 8 },
      ],
    });
    pdf.write('endobj');
  }
  const id = pdf.newObject();
  const keys: Array<{ key: string; value: string | number }> = [
    { key: 'Type', value: '/XObject' },
    { key: 'Subtype', value: '/Image' },
    { key: 'Width', value: img.w },
    { key: 'Height', value: img.h },
    { key: 'ColorSpace', value: '/DeviceRGB' },
    { key: 'BitsPerComponent', value: 8 },
    { key: 'Interpolate', value: 'true' },
  ];
  if (smaskId) keys.push({ key: 'SMask', value: `${smaskId} 0 R` });
  pdf.putStream({ data: flate(rgb), filters: [], alreadyAppliedFilters: ['/FlateDecode'], objectId: id, additionalKeyValues: keys });
  pdf.write('endobj');
  return id;
}

function putStencil(pdf: JsPdfInternal, img: VecImage): number {
  const rowBytes = Math.ceil(img.w / 8);
  const bits = new Uint8Array(rowBytes * img.h).fill(0xff);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      // Pochoir : 0 = peint (Decode par défaut [0 1]).
      if (img.rgba[(y * img.w + x) * 4 + 3] >= 128) bits[y * rowBytes + (x >> 3)] &= ~(0x80 >> (x & 7));
    }
  }
  const id = pdf.newObject();
  pdf.putStream({
    data: flate(bits),
    filters: [],
    alreadyAppliedFilters: ['/FlateDecode'],
    objectId: id,
    additionalKeyValues: [
      { key: 'Type', value: '/XObject' },
      { key: 'Subtype', value: '/Image' },
      { key: 'Width', value: img.w },
      { key: 'Height', value: img.h },
      { key: 'ImageMask', value: 'true' },
      { key: 'BitsPerComponent', value: 1 },
    ],
  });
  pdf.write('endobj');
  return id;
}
