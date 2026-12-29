import type { FeatureLike } from 'ol/Feature.js';
import type OlVectorTile from 'ol/VectorTile.js';
import RenderFeature from 'ol/render/Feature.js';
import { equivalent, get as getProjection, getTransform, type ProjectionLike } from 'ol/proj.js';
import type Projection from 'ol/proj/Projection.js';
import type { TransformFunction } from 'ol/proj.js';

/**
 * Reprojection des tuiles vectorielles, une fois par tuile.
 *
 * La carte et l'export ne sont pas en Web Mercator mais dans la projection transverse de
 * Mercator de la feuille. OpenLayers reprojette alors chaque objet d'une tuile pour chaque
 * couche qui la dessine, et à chaque reconstruction de la tuile (changement de résolution) :
 * le fond DTM50 lit les mêmes tuiles dans une dizaine de couches (ordre du catalogue), d'où
 * l'essentiel du temps de rendu passé dans proj4. Ici, les objets sont reprojetés une seule
 * fois, au chargement, et la tuile est déclarée dans cette projection : OpenLayers les dessine
 * alors sans les copier. Si la vue change ensuite de projection (autre feuille), OpenLayers
 * reprojette ces tuiles comme avant, depuis la projection déclarée : le dessin reste juste.
 */
export type TargetProjection = () => ProjectionLike | null | undefined;

export function reprojectTileFeatures(
  vt: OlVectorTile<FeatureLike>,
  features: FeatureLike[],
  sourceProjection: Projection,
  target: TargetProjection | undefined,
): FeatureLike[] {
  const wanted = target?.();
  const to = wanted ? getProjection(wanted) : null;
  if (!to || equivalent(sourceProjection, to)) return features;
  const exact = getTransform(sourceProjection, to);
  if (!exact) return features;
  const transform = gridTransform(features, exact) ?? exact;
  const out = features.map((f) => {
    if (!(f instanceof RenderFeature)) return f;
    // Copie : les traitements faits au chargement ont pu garder l'emprise ou des points
    // calculés en Web Mercator sur l'objet d'origine.
    const copy = f.clone();
    copy.applyTransform(transform);
    return copy;
  });
  vt.projection = to;
  return out;
}

/** Projection des objets d'une tuile chargée (celle de la source si non reprojetée). */
export function tileFeatureProjection(tile: OlVectorTile<FeatureLike>, fallback: ProjectionLike): ProjectionLike {
  return tile.projection ?? fallback;
}

/** Nœuds par côté de la grille de reprojection d'une tuile. */
const GRID_NODES = 33;
/**
 * Écart toléré avec proj4 : 5 mm, plus un millionième du côté de la tuile (4 cm pour une tuile
 * de niveau 10, soit 0,0005 pixel à l'écran). Écarts mesurés sur toute la France : 1 mm au
 * niveau 12 et en deçà au-delà (tuiles de l'export), 4,5 mm au niveau 11, 1,8 cm au niveau 10.
 */
const GRID_TOLERANCE_M = 0.005;
const GRID_TOLERANCE_REL = 1e-6;

/**
 * Reprojection d'une tuile par interpolation dans une grille de 33 × 33 points reprojetés
 * exactement (proj4), au lieu de reprojeter chaque sommet : la projection est très régulière à
 * l'échelle d'une tuile, et proj4 (Mercator transverse étendue) coûtait l'essentiel du
 * chargement des tuiles. La grille est contrôlée là où l'interpolation s'écarte le plus (milieux
 * des côtés et centres des cellules, sur les bords et les diagonales) : au-delà de la tolérance
 * (tuile très étendue, bord de fuseau), `null` et la reprojection exacte est gardée.
 */
function gridTransform(features: FeatureLike[], exact: TransformFunction): TransformFunction | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let count = 0;
  for (const f of features) {
    if (!(f instanceof RenderFeature)) continue;
    const flat = f.getFlatCoordinates();
    const stride = f.getStride();
    for (let i = 0; i < flat.length; i += stride) {
      const x = flat[i];
      const y = flat[i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    count += flat.length / stride;
  }
  // Peu de sommets : la grille coûterait plus qu'elle ne fait gagner.
  if (count < 2 * GRID_NODES * GRID_NODES || !(x1 > x0) || !(y1 > y0)) return null;
  const n = GRID_NODES - 1;
  const dx = (x1 - x0) / n;
  const dy = (y1 - y0) / n;
  const nodes = new Array<number>(GRID_NODES * GRID_NODES * 2);
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const k = (j * GRID_NODES + i) * 2;
      nodes[k] = x0 + i * dx;
      nodes[k + 1] = y0 + j * dy;
    }
  }
  exact(nodes, nodes, 2);
  if (nodes.some((v) => !Number.isFinite(v))) return null;
  const at = (x: number, y: number, out: number[], o: number) => {
    const u = Math.min(n - 1e-9, Math.max(0, (x - x0) / dx));
    const v = Math.min(n - 1e-9, Math.max(0, (y - y0) / dy));
    const i = Math.floor(u);
    const j = Math.floor(v);
    const fu = u - i;
    const fv = v - j;
    const a = (j * GRID_NODES + i) * 2;
    const b = a + 2;
    const c = a + GRID_NODES * 2;
    const d = c + 2;
    const w00 = (1 - fu) * (1 - fv);
    const w10 = fu * (1 - fv);
    const w01 = (1 - fu) * fv;
    const w11 = fu * fv;
    out[o] = nodes[a] * w00 + nodes[b] * w10 + nodes[c] * w01 + nodes[d] * w11;
    out[o + 1] = nodes[a + 1] * w00 + nodes[b + 1] * w10 + nodes[c + 1] * w01 + nodes[d + 1] * w11;
  };
  const probes: number[] = [];
  const cell = (i: number, j: number) => {
    const x = x0 + i * dx;
    const y = y0 + j * dy;
    probes.push(x + dx / 2, y, x, y + dy / 2, x + dx / 2, y + dy / 2);
  };
  for (let t = 0; t < n; t++) {
    cell(t, t);
    cell(t, n - 1 - t);
    cell(t, 0);
    cell(t, n - 1);
    cell(0, t);
    cell(n - 1, t);
  }
  const want = exact(probes.slice(), undefined, 2);
  const got = new Array<number>(probes.length);
  for (let k = 0; k < probes.length; k += 2) at(probes[k], probes[k + 1], got, k);
  const tolerance = GRID_TOLERANCE_M + GRID_TOLERANCE_REL * Math.max(x1 - x0, y1 - y0);
  for (let k = 0; k < probes.length; k++) {
    if (!(Math.abs(got[k] - want[k]) <= tolerance)) return null;
  }
  return (input: number[], output?: number[], dimension?: number, stride?: number) => {
    const dim = stride ?? dimension ?? 2;
    const out = output ?? new Array<number>(input.length);
    for (let i = 0; i < input.length; i += dim) {
      at(input[i], input[i + 1], out, i);
      if (out !== input) for (let k = 2; k < dim; k++) out[i + k] = input[i + k];
    }
    return out;
  };
}
