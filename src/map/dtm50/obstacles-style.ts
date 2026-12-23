/**
 * Style des obstacles verticaux du SIA (catalogue DTM50, § 2.2.2).
 *
 * - Symbole : éolienne obstacle (P00300) ou obstacle vertical (P00008).
 * - Regroupement (§ 2.2.2.2) : des obstacles dont les symboles se toucheraient ou seraient à
 *   moins de 5 mm l'un de l'autre sont remplacés par un symbole multiple (P00301 pour des
 *   éoliennes, P00101 sinon), placé sur l'obstacle le plus haut (altitude du sommet).
 * - Écriture (§ 2.2.2.1, annexe D, caractéristiques 15, 46 et 95 : bleu 072, 6 pt) : nom,
 *   altitude du sommet et hauteur sur le sol entre parenthèses, en mètres. Des obstacles de
 *   même nature à moins de 10 mm partagent une écriture au pluriel, sur le plus haut.
 */

import type Feature from 'ol/Feature.js';
import type Point from 'ol/geom/Point.js';
import Fill from 'ol/style/Fill.js';
import Icon from 'ol/style/Icon.js';
import Stroke from 'ol/style/Stroke.js';
import Style, { type StyleFunction } from 'ol/style/Style.js';
import Text from 'ol/style/Text.js';
import { DTM50, mm, pt } from './palette.ts';
import { getPicto, type PictoName } from './pictos.ts';
import { dtm50RenderContext, type Dtm50StyleOptions } from './style.ts';
import { OBSTACLE_NAMES, type ObstacleKind, type SiaObstacle } from './obstacles.ts';

const FONT_FAMILY = '"Graticule Condensed", "Roboto Condensed", "Arial Narrow", sans-serif';

/** Échelle au-delà de laquelle les obstacles ne sont plus représentés. */
const VO_MAX_SCALE = 250_000;
/** Échelle au-delà de laquelle ils ne sont plus écrits. */
const VO_LABEL_MAX_SCALE = 110_000;
/** Largeur du symbole d'obstacle (annexe H). */
const VO_SYMBOL_WIDTH_MM = 2.85;
/** Écart minimal entre deux symboles d'obstacle (§ 2.2.2.2). */
const VO_MIN_GAP_MM = 5;
/** Distance de partage d'une écriture (§ 2.2.2.1). */
const VO_LABEL_GROUP_MM = 10;


interface Group {
  /** Obstacle portant le symbole (le plus haut). */
  top: SiaObstacle;
  count: number;
  kinds: Set<ObstacleKind>;
  x: number;
  y: number;
  /** Écriture : nom (éventuellement au pluriel) ou `null` si portée par un autre groupe. */
  label: string | null;
}

function obstacleOf(feature: Feature<Point>): SiaObstacle {
  return feature.get('obstacle') as SiaObstacle;
}

/**
 * Regroupe les obstacles (triés par altitude du sommet décroissante) dont les centres sont à
 * moins de `distance` (unités de la carte) d'un obstacle déjà retenu.
 */
function groupObstacles(features: Feature<Point>[], distance: number): Map<Feature<Point>, Group | null> {
  const sorted = [...features].sort((a, b) => obstacleOf(b).zvh - obstacleOf(a).zvh);
  const cells = new Map<string, Group[]>();
  const result = new Map<Feature<Point>, Group | null>();
  const cell = (v: number) => Math.floor(v / distance);
  for (const f of sorted) {
    const [x, y] = f.getGeometry()!.getCoordinates();
    const o = obstacleOf(f);
    let owner: Group | null = null;
    for (let dx = -1; dx <= 1 && !owner; dx++) {
      for (let dy = -1; dy <= 1 && !owner; dy++) {
        for (const g of cells.get(`${cell(x) + dx}|${cell(y) + dy}`) ?? []) {
          if (Math.hypot(g.x - x, g.y - y) < distance) {
            owner = g;
            break;
          }
        }
      }
    }
    if (owner) {
      owner.count += 1;
      owner.kinds.add(o.kind);
      result.set(f, null);
      continue;
    }
    const g: Group = { top: o, count: 1, kinds: new Set([o.kind]), x, y, label: '' };
    const key = `${cell(x)}|${cell(y)}`;
    const list = cells.get(key);
    if (list) list.push(g);
    else cells.set(key, [g]);
    result.set(f, g);
  }
  return result;
}

/** Écritures partagées : une par ensemble de groupes de même nature à moins de `distance`. */
function assignLabels(groups: Group[], distance: number): void {
  const sorted = [...groups].sort((a, b) => b.top.zvh - a.top.zvh);
  const writers: { g: Group; kind: string; members: number; rank: number }[] = [];
  // Grille de pas `distance` : seules les cases voisines peuvent contenir un porteur assez
  // proche. Parmi eux, le premier retenu (le plus haut), comme une recherche linéaire.
  const cells = new Map<string, typeof writers>();
  const cell = (v: number) => Math.floor(v / distance);
  for (const g of sorted) {
    const kind = g.kinds.size === 1 ? [...g.kinds][0] : 'mixte';
    const cx = cell(g.x);
    const cy = cell(g.y);
    let near: (typeof writers)[number] | null = null;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const w of cells.get(`${cx + dx}|${cy + dy}`) ?? []) {
          if (near && w.rank > near.rank) continue;
          if (w.kind === kind && Math.hypot(w.g.x - g.x, w.g.y - g.y) < distance) near = w;
        }
      }
    }
    if (near) {
      near.members += g.count;
      g.label = null;
    } else {
      const w = { g, kind, members: g.count, rank: writers.length };
      writers.push(w);
      const key = `${cx}|${cy}`;
      const list = cells.get(key);
      if (list) list.push(w);
      else cells.set(key, [w]);
    }
  }
  for (const w of writers) {
    if (w.kind === 'mixte') w.g.label = '';
    else {
      const [one, many] = OBSTACLE_NAMES[w.kind as ObstacleKind];
      w.g.label = w.members > 1 ? many : one;
    }
  }
}

function symbolFor(g: Group): PictoName {
  const onlyWind = g.kinds.size === 1 && g.kinds.has('eolienne');
  if (g.count > 1) return onlyWind ? 'windTurbineObstructionMultiple' : 'obstructionMultiple';
  // Le symbole « pylône » (P00292) est réservé aux pylônes des lignes électriques (§ 2.2.3) :
  // les pylônes du SIA (pylônes de télécommunication pour la plupart) prennent P00008.
  return onlyWind ? 'windTurbineObstruction' : 'obstruction';
}

/** Fonction de style de la couche des obstacles du SIA. */
export function createObstacleStyleFunction(
  options: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
  allFeatures: () => Feature<Point>[],
): StyleFunction {
  let groupsKey = '';
  let groups = new Map<Feature<Point>, Group | null>();
  const styles = new Map<string, Style>();
  return (feature, resolution) => {
    const ctx = dtm50RenderContext(options, resolution);
    if (ctx.s > VO_MAX_SCALE) return undefined;
    const features = allFeatures();
    const key = `${resolution}|${ctx.k}|${ctx.pr}|${features.length}`;
    if (key !== groupsKey) {
      groupsKey = key;
      const symbolPx = mm(VO_SYMBOL_WIDTH_MM + VO_MIN_GAP_MM) * ctx.k;
      groups = groupObstacles(features, symbolPx * resolution);
      assignLabels(
        [...groups.values()].filter((g): g is Group => g !== null),
        mm(VO_LABEL_GROUP_MM) * ctx.k * resolution,
      );
      styles.clear();
    }
    const g = groups.get(feature as Feature<Point>);
    if (!g) return undefined;
    const name = symbolFor(g);
    const withLabel = g.label !== null && ctx.s <= VO_LABEL_MAX_SCALE;
    // Nature (texte 15), altitude du sommet en gras (texte 46), hauteur entre parenthèses (texte 95).
    const zvh = String(Math.round(g.top.zvh));
    const hgt = `(${Math.round(g.top.hgt)})`;
    const regular = `400 ${(pt(6) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`;
    const text = withLabel
      ? [...(g.label ? [g.label, regular, '\n', ''] : []), zvh, regular.replace('400', '700'), '\n', '', hgt, regular]
      : null;
    const styleKey = `${name}|${text?.join('|') ?? ''}`;
    let style = styles.get(styleKey);
    if (!style) {
      const { canvas, anchor } = getPicto(name, ctx.pr, ctx.k);
      style = new Style({
        image: new Icon({ img: canvas, scale: 1 / ctx.pr, anchor, declutterMode: 'obstacle' }),
        text: text
          ? new Text({
              text,
              font: regular,
              fill: new Fill({ color: DTM50.blue072 }),
              stroke: new Stroke({ color: DTM50.paper, width: mm(0.4) * ctx.k }),
              textAlign: 'left',
              textBaseline: 'middle',
              offsetX: mm(1.6) * ctx.k,
              offsetY: -mm(1.9) * ctx.k,
            })
          : undefined,
      });
      styles.set(styleKey, style);
    }
    return style;
  };
}
