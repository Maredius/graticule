/**
 * Lignes électriques aériennes de distribution (HTA, 15 à 33 kV) du simili DTM50.
 *
 * Le Plan IGN (BD TOPO) ne porte que les lignes de transport (63 kV et plus), dessinées avec
 * le symbole PO_2801 (pylône tous les 20 mm, voir `style.ts`). Les lignes de distribution
 * viennent de l'open data des gestionnaires de réseau (Agence ORE, à défaut Enedis : « réseau
 * aérien moyenne tension HTA », Licence Ouverte), mises en tuiles PMTiles par le workflow
 * « Build agri tiles » (`tiles/hta.pmtiles`). Sans ce fichier, elles ne sont pas dessinées.
 *
 * Non Obstruction Communication Power Distribution Cable (AT005), PO_7033 : trait Blue072 de
 * 0,25 mm (L00445) ; cercle ouvert Blue072 de 0,8 mm (P00287, trait 0,25 mm) centré sur la
 * ligne, à 3,5 mm de son origine puis tous les 7,0 mm.
 *
 * Écart : SPO_052 (pas de ligne de distribution dans une zone bâtie) n'est pas appliqué ; le
 * jeu ne contient que les lignes aériennes, presque absentes des bourgs où le réseau est
 * souterrain.
 */

import type Style from 'ol/style/Style.js';
import type { StyleFunction } from 'ol/style/Style.js';
import { DTM50, mm } from './palette.ts';
import { dtm50RenderContext, line, marks, type Dtm50StyleOptions } from './style.ts';
import { featureLength } from './measure.ts';

/** Échelle au-delà de laquelle les lignes HTA ne sont ni chargées ni dessinées. */
export const POWER_DISTRIBUTION_MAX_SCALE = 110_000;

/** Longueur minimale d'un tronçon représenté, sur la carte (mm). */
const MIN_LENGTH_MM = 0.5;

/** Fonction de style de la couche des lignes HTA. */
export function createPowerDistributionStyleFunction(
  options: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
): StyleFunction {
  let cacheKey = '';
  let styles: Style[] = [];
  return (feature, resolution) => {
    const ctx = dtm50RenderContext(options, resolution);
    if (ctx.s > POWER_DISTRIBUTION_MAX_SCALE) return undefined;
    if (featureLength(feature) < mm(MIN_LENGTH_MM) * ctx.k * resolution) return undefined;
    const key = `${ctx.k}|${ctx.pr}|${ctx.s}`;
    if (key !== cacheKey) {
      cacheKey = key;
      styles = [
        line(ctx, DTM50.blue072, 0.25, 1),
        marks(ctx, { kind: 'ring', color: DTM50.blue072, spacing: 7.0, offset: 3.5, length: 0.8, lw: 0.25 }, 2),
      ];
    }
    return styles;
  };
}
