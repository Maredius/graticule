/**
 * Incorporation du fond vectoriel (voir `vector-recorder.ts`) dans le PDF de jsPDF.
 *
 * Le fond devient un objet de formulaire PDF (« Form XObject ») qui a ses propres ressources :
 * polices de l'habillage (déjà incorporées par jsPDF), motifs répétés, images, opacités et
 * masques d'effacement. jsPDF ne sait pas écrire ces objets lui-même ; ils sont ajoutés à la
 * sortie du document par ses points d'extension (`putResources`, `putXobjectDict`).
 */

import type { jsPDF } from 'jspdf';
import { zlibSync } from 'fflate';
import type { VecImage, VectorMapBody } from './pdf-types.ts';

const FORM_NAME = 'GrtMap';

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

/**
 * Place le fond vectoriel dans la page courante (sous le quadrillage et l'habillage), découpé au
 * cadre utile. Le contenu est composé à la fin, une fois les polices enregistrées : appeler
 * `finalize` avant `doc.output`.
 */
export function placeVectorMap(
  doc: jsPDF,
  body: VectorMapBody,
  clipMm: { x: number; y: number; w: number; h: number },
): { finalize: (condensedFonts: boolean) => void } {
  doc.saveGraphicsState();
  doc.rect(clipMm.x, clipMm.y, clipMm.w, clipMm.h, null);
  doc.clip();
  doc.discardPath();
  const internal = doc.internal as unknown as JsPdfInternal;
  internal.write(`/${FORM_NAME} Do`);
  doc.restoreGraphicsState();

  let stream = '';
  const fonts = new Set<JsPdfFont>();

  const finalize = (condensedFonts: boolean) => {
    const parts: string[] = [];
    const fontCache = new Map<string, JsPdfFont>();
    for (const it of body.items) {
      if (typeof it === 'string') {
        parts.push(it);
        continue;
      }
      const key = `${it.weight}|${it.italic}`;
      let font = fontCache.get(key);
      if (!font) {
        font = fontFor(doc, condensedFonts, it.weight, it.italic);
        fontCache.set(key, font);
      }
      fonts.add(font);
      parts.push(`BT\n/${font.id} 1 Tf\n${it.mode} Tr\n${mat(it.m)} Tm\n${encodeText(doc, font, it.s)} Tj\nET\n`);
    }
    stream = flate(asciiBytes(parts.join('')));
  };

  internal.events.subscribe('putResources', () => {
    writeObjects(internal, body, stream, fonts);
  });
  internal.events.subscribe('putXobjectDict', () => {
    if (formObject > 0) internal.write(`/${FORM_NAME} ${formObject} 0 R`);
  });

  let formObject = 0;
  const writeObjects = (pdf: JsPdfInternal, b: VectorMapBody, content: string, usedFonts: Set<JsPdfFont>) => {
    if (formObject > 0) return;
    const out = pdf.write;
    // Images (cellules des motifs et replis raster).
    const imageObjects = new Map<string, number>();
    for (const img of b.images) imageObjects.set(img.name, putImage(pdf, img));
    const xobjects = (names: Iterable<string>) =>
      [...names].map((n) => `/${n} ${imageObjects.get(n)} 0 R`).join(' ');

    // Motifs répétés : une image par cellule, dans l'espace du canevas (y vers le bas).
    const patternObjects = new Map<string, number>();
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
          { key: 'Resources', value: `<< /XObject << ${xobjects([p.image])} >> >>` },
        ],
      });
      out('endobj');
      patternObjects.set(p.name, id);
    }

    // Opacités.
    const gsEntries: string[] = [];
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

    // Formulaire du fond.
    const fontDict = [...usedFonts].map((f) => `/${f.id} ${f.objectNumber} 0 R`).join(' ');
    const patternDict = [...patternObjects].map(([n, id]) => `/${n} ${id} 0 R`).join(' ');
    const resources =
      `<< /ProcSet [/PDF /Text /ImageB /ImageC] /Font << ${fontDict} >> /XObject << ${xobjects(imageObjects.keys())} >>` +
      ` /Pattern << ${patternDict} >> /ExtGState << ${gsEntries.join(' ')} >> >>`;
    formObject = pdf.newObject();
    pdf.putStream({
      data: content,
      filters: [],
      alreadyAppliedFilters: ['/FlateDecode'],
      objectId: formObject,
      additionalKeyValues: [
        { key: 'Type', value: '/XObject' },
        { key: 'Subtype', value: '/Form' },
        { key: 'BBox', value: bbox },
        { key: 'Resources', value: resources },
      ],
    });
    out('endobj');
  };

  return { finalize };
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
