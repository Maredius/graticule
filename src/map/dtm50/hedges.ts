/**
 * Haies du simili DTM50 : BD HAIE de l'IGN, lue sur le service WFS de la Géoplateforme
 * (`HAIES.BOCAGES:haie`, lignes) et représentée selon le catalogue DTM50 (DGIWG 252-2).
 *
 * Hedgerow (EA020), PO_0146 : ligne vert 362 de 0,15 mm (L00361) ; le composant P00235 (trait
 * vert 362 de 0,35 mm, épaisseur 0,45 mm) est centré perpendiculairement à la ligne, une
 * première fois à 1,0 mm de son origine, puis tous les 2,0 mm.
 *
 * Règles du catalogue :
 * - SPO_052 : pas de haie dans une zone bâtie. La couche des haies est dessinée sous la zone
 *   bâtie du Plan IGN, qui la recouvre ; elle l'est aussi sous les forêts et l'eau.
 * - Une haie trop courte pour porter un seul composant P00235 (moins de 2 mm sur la carte,
 *   100 m au 1:50 000) n'est pas représentée.
 */

import type Feature from 'ol/Feature.js';
import type Geometry from 'ol/geom/Geometry.js';
import type LineString from 'ol/geom/LineString.js';
import type MultiLineString from 'ol/geom/MultiLineString.js';
import type Style from 'ol/style/Style.js';
import type { StyleFunction } from 'ol/style/Style.js';
import type VectorSource from 'ol/source/Vector.js';
import { DTM50, mm } from './palette.ts';
import { dtm50RenderContext, line, marks, type Dtm50StyleOptions } from './style.ts';
import { createWfsCellSource, type WfsLoadStats } from './wfs.ts';

/** Couche WFS de la BD HAIE (Géoplateforme). */
export const HEDGES_TYPENAME = 'HAIES.BOCAGES:haie';

/** Crédit de la source. */
export const HEDGES_ATTRIBUTION = '© IGN — BD HAIE';

/** Échelle au-delà de laquelle les haies ne sont ni chargées ni dessinées. */
export const HEDGES_MAX_SCALE = 110_000;

/** Longueur minimale d'une haie représentée, sur la carte (un pas du composant P00235). */
const MIN_LENGTH_MM = 2.0;

/** Source des haies, chargée par dalles de 4 km dans la projection de la vue (voir `wfs.ts`). */
export function createHedgeSource(onProgress?: (stats: WfsLoadStats) => void): VectorSource<Feature<Geometry>> {
  return createWfsCellSource({
    typeName: HEDGES_TYPENAME,
    propertyNames: ['geometrie'],
    attributions: HEDGES_ATTRIBUTION,
    label: 'Haies',
    onProgress,
    accept: (f) => {
      const type = f.getGeometry()?.getType();
      return type === 'LineString' || type === 'MultiLineString';
    },
  });
}

function lengthOf(geometry: Geometry | undefined): number {
  if (!geometry) return 0;
  const type = geometry.getType();
  if (type === 'LineString') return (geometry as LineString).getLength();
  if (type === 'MultiLineString') return (geometry as MultiLineString).getLineStrings().reduce((a, l) => a + l.getLength(), 0);
  return 0;
}

/** Fonction de style de la couche des haies. */
export function createHedgeStyleFunction(
  options: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
): StyleFunction {
  let cacheKey = '';
  let styles: Style[] = [];
  return (feature, resolution) => {
    const ctx = dtm50RenderContext(options, resolution);
    if (ctx.s > HEDGES_MAX_SCALE) return undefined;
    if (lengthOf(feature.getGeometry() as Geometry | undefined) < mm(MIN_LENGTH_MM) * ctx.k * resolution) return undefined;
    const key = `${ctx.k}|${ctx.pr}|${ctx.s}`;
    if (key !== cacheKey) {
      cacheKey = key;
      // PO_0146 : L00361, puis P00235 centré perpendiculairement (1,0 mm, puis tous les 2,0 mm).
      styles = [
        line(ctx, DTM50.green362, 0.15, 1),
        marks(ctx, { kind: 'tick', color: DTM50.green362, spacing: 2.0, offset: 1.0, length: 0.35, lw: 0.45 }, 2),
      ];
    }
    return styles;
  };
}
