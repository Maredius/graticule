/**
 * Objets maritimes du Shom, absents du Plan IGN et de la BD TOPO.
 *
 * Servis avec le site dans `tiles/maritime.pmtiles`, fabriqué par `scripts/maritime-tiles.py`, qui
 * applique les règles de sélection et de généralisation du catalogue. Sans ce fichier, la carte
 * sort sans eux (pas de repli).
 *
 * - Épaves non toujours submergées (Wreck BD180, PO_1703) : symbole P00206, sans écriture.
 * - Mouillages (Anchorage BB010) : ancre P00266 (PO_1853), et contour L00386 à partir de
 *   62 500 m² (PO_1852) ; nom en cyan (caractéristique 14).
 * - Stations de signaux (Maritime Signal Station BB155, PO_1868) : carré P00006 et nature.
 * - Ducs-d'albe (Dolphin BB080, PO_1876) et pieux (Structural Pile BD100, PO_7124) : cercle P00103.
 * - Plates-formes en mer (Offshore Construction BD115, PO_7102) : symbole P00163.
 * - Cultures marines (Mariculture Site BH050, PO_1689, PO_1692) et chantiers navals (Shipyard
 *   BB241, PO_1887, PO_1890) : contour L00210 ou carré P00006.
 * - Docks flottants (Floating Dry Dock BB199, PO_7043) : contour L00009.
 *
 * Les sémaphores, les récifs et les formes de radoub viennent de la BD TOPO (voir `bdtopo.ts`).
 */

import Fill from 'ol/style/Fill.js';
import Stroke from 'ol/style/Stroke.js';
import Style, { type StyleFunction } from 'ol/style/Style.js';
import Text from 'ol/style/Text.js';
import { DTM50, mm, pt } from './palette.ts';
import { PICTOS, type PictoName } from './pictos.ts';
import { FONT_FAMILY, LABEL_Z, areaLabel, dtm50RenderContext, outline, picto, type Dtm50StyleOptions } from './style.ts';

/** Échelle au-delà de laquelle ces objets ne sont ni chargés ni dessinés. */
export const MARITIME_MAX_SCALE = 110_000;

/** Échelle au-delà de laquelle seuls les symboles des dangers et des mouillages restent. */
const DETAIL_MAX_SCALE = 60_000;

/** Attribut posé par le script : représentation de l'objet. */
export const MARITIME_KIND = 'dtm50_maritime';

/** Objets en point : symbole, et couleur de l'écriture. */
export const MARITIME_POINTS: Record<string, { picto: PictoName; color: string; overview?: boolean }> = {
  wreck: { picto: 'wreck', color: DTM50.black, overview: true },
  anchorage: { picto: 'anchorage', color: DTM50.cyan, overview: true },
  station: { picto: 'building08', color: DTM50.black },
  dolphin: { picto: 'dolphin', color: DTM50.black },
  pile: { picto: 'dolphin', color: DTM50.black },
  platform: { picto: 'offshore', color: DTM50.black, overview: true },
  shipyard: { picto: 'building08', color: DTM50.black },
  mariculture: { picto: 'building08', color: DTM50.black },
};

/** Emprises : contour (épaisseur et tireté en mm). */
export const MARITIME_AREAS: Record<string, { color: string; width: number; dash?: number[] }> = {
  // L00386, absent de l'annexe F : tireté relevé sur l'échantillon de l'annexe A (SO_0378).
  anchorageArea: { color: DTM50.cyan, width: 0.1, dash: [1.0, 0.5] },
  maricultureArea: { color: DTM50.black, width: 0.1, dash: [1.0, 0.5] },
  shipyardArea: { color: DTM50.black, width: 0.1, dash: [1.0, 0.5] },
  floatingDock: { color: DTM50.black, width: 0.2 },
};

/** Fonction de style de la couche des objets maritimes. */
export function createMaritimeStyleFunction(
  options: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
): StyleFunction {
  let cacheKey = '';
  const cache = new Map<string, Style[]>();
  const build = (ctx: ReturnType<typeof dtm50RenderContext>, kind: string, text: string): Style[] => {
    const detail = ctx.s <= DETAIL_MAX_SCALE;
    const area = MARITIME_AREAS[kind];
    if (area) return detail ? [new Style({ zIndex: 1, stroke: outline(ctx, area.color, area.width, area.dash) })] : [];
    if (kind === 'label') return detail && text ? [areaLabel(ctx, text)] : [];
    const def = MARITIME_POINTS[kind];
    if (!def || (!detail && !def.overview)) return [];
    const out = [picto(ctx, def.picto, 2)];
    if (detail && text) {
      // LPO_036 : écriture à 0,5 mm du symbole, au nord-est, bas du texte à mi-hauteur.
      const { w, anchor } = PICTOS[def.picto];
      out.push(
        new Style({
          zIndex: LABEL_Z.other,
          text: new Text({
            text,
            font: `400 ${(pt(6) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`,
            fill: new Fill({ color: def.color }),
            stroke: new Stroke({ color: DTM50.paper, width: mm(0.4) * ctx.k }),
            textAlign: 'left',
            textBaseline: 'bottom',
            offsetX: mm(w - anchor[0] + 0.5) * ctx.k,
          }),
        }),
      );
    }
    return out;
  };
  return (feature, resolution) => {
    const ctx = dtm50RenderContext(options, resolution);
    if (ctx.s > MARITIME_MAX_SCALE) return undefined;
    const key = `${ctx.k}|${ctx.pr}|${ctx.s}`;
    if (key !== cacheKey) {
      cacheKey = key;
      cache.clear();
    }
    const kind = String(feature.get(MARITIME_KIND) ?? '');
    const text = String(feature.get('texte') ?? '');
    const styleKey = `${kind}|${text}`;
    let styles = cache.get(styleKey);
    if (!styles) {
      styles = build(ctx, kind, text);
      cache.set(styleKey, styles);
    }
    return styles.length ? styles : undefined;
  };
}
