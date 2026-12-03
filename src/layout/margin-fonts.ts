/**
 * Police de l'habillage militaire : la norme DTM50 (DGIWG 252-3, § 2.1.2) impose une linéale
 * étroite (Zurich Condensed). Graticule utilise Roboto Condensed (licence SIL OFL 1.1),
 * réduite aux caractères latins utiles, servie depuis `public/fonts/`.
 *
 * La même police est chargée dans le document (aperçu Canvas et mesure des textes) et
 * incorporée au PDF, si bien que les largeurs calculées pour la mise en page sont exactes.
 */

export const MARGIN_FONT_FAMILY = 'Graticule Condensed';

export type MarginFontStyle = 'normal' | 'medium' | 'bold' | 'italic' | 'bolditalic' | 'lightitalic';

const FILES: Record<MarginFontStyle, string> = {
  normal: 'RobotoCondensed-Regular.ttf',
  medium: 'RobotoCondensed-Medium.ttf',
  lightitalic: 'RobotoCondensed-LightItalic.ttf',
  bold: 'RobotoCondensed-Bold.ttf',
  italic: 'RobotoCondensed-Italic.ttf',
  bolditalic: 'RobotoCondensed-BoldItalic.ttf',
};

function fontUrl(style: MarginFontStyle): string {
  return `${import.meta.env.BASE_URL}fonts/${FILES[style]}`;
}

let loaded = false;
let loading: Promise<boolean> | null = null;

/** Vrai quand la police est utilisable pour l'aperçu et la mesure des textes. */
export function marginFontsReady(): boolean {
  return loaded;
}

/** Charge la police dans le document (une seule fois). Résolue à `false` en cas d'échec. */
export function loadMarginFonts(): Promise<boolean> {
  if (loading) return loading;
  if (typeof document === 'undefined' || typeof FontFace === 'undefined') {
    loading = Promise.resolve(false);
    return loading;
  }
  const faces = (Object.keys(FILES) as MarginFontStyle[]).map(
    (style) =>
      new FontFace(MARGIN_FONT_FAMILY, `url(${fontUrl(style)})`, {
        weight: style.startsWith('bold') ? '700' : style === 'medium' ? '500' : style === 'lightitalic' ? '300' : '400',
        style: style.endsWith('italic') ? 'italic' : 'normal',
      }),
  );
  loading = Promise.all(faces.map((f) => f.load()))
    .then((ok) => {
      ok.forEach((f) => document.fonts.add(f));
      loaded = true;
      return true;
    })
    .catch((err) => {
      console.warn('[SIG-Graticule] Police de l’habillage indisponible, repli sur Helvetica :', err);
      return false;
    });
  return loading;
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Fichiers TTF en base 64, à incorporer au PDF (`null` si indisponibles). */
export async function marginFontsForPdf(): Promise<Record<MarginFontStyle, string> | null> {
  try {
    const entries = await Promise.all(
      (Object.keys(FILES) as MarginFontStyle[]).map(async (style) => {
        const res = await fetch(fontUrl(style));
        if (!res.ok) throw new Error(`${res.status}`);
        return [style, toBase64(await res.arrayBuffer())] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<MarginFontStyle, string>;
  } catch (err) {
    console.warn('[SIG-Graticule] Police de l’habillage non incorporée au PDF :', err);
    return null;
  }
}
