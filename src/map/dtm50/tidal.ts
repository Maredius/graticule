/**
 * Eau de marée du Plan IGN, préparée au chargement des tuiles (Web Mercator, avant reprojection).
 *
 * - Chenal : le Plan IGN type en estran toute la surface découverte *ou non* d'un estuaire ; le
 *   chenal qui reste en eau à marée basse n'y est qu'un morceau à part, séparé des vasières par
 *   la laisse des plus basses mers. Il devient de l'eau de marée seule (Tidal Water, PO_1711).
 * - Pourtour de l'estran (Foreshore, PO_1764) : les points suivent la laisse de basse mer, sauf à
 *   moins de 0,5 mm du trait de côte (SPO_047).
 * - Cours d'eau : le Plan IGN prolonge leur axe dans l'estran et la mer. Une rivière large est
 *   une surface (BH140, PO_7110) ; son axe n'est pas dessiné dans l'eau.
 * - Rochers : un bloc rocheux isolé dans la mer ou sur l'estran est une roche dangereuse
 *   (Hazardous Rock BD130, PO_1696), pas un rocher à terre (PO_1750). Deux symboles qui se
 *   toucheraient n'en font qu'un (SPO_063), celui du récif nommé de la BD TOPO s'il y en a un.
 */

import RenderFeature from 'ol/render/Feature.js';
import type { FeatureLike } from 'ol/Feature.js';
import { inflateEnds } from 'ol/geom/flat/orient.js';
import { linearRingssContainsXY } from 'ol/geom/flat/contains.js';

/** Distance au trait de côte sous laquelle les points de l'estran sont supprimés : 0,5 mm au 1:50 000. */
export const FORESHORE_DOT_GAP_M = 25;

/** Attribut posé sur un bloc rocheux isolé situé dans l'eau de marée. */
export const SEA_ROCK = 'dtm50_sea_rock';

/** Écart sous lequel deux roches se toucheraient : largeur du symbole P00095, 1,6 mm au 1:50 000. */
const SEA_ROCK_GAP_M = 80;

/** Part du contour sur la laisse de haute mer au-delà de laquelle un morceau touche la côte. */
const SHORE_SHARE = 0.02;

interface Part {
  flat: number[];
  ends: number[];
  extent: number[];
  marine: boolean;
}

/** Mètres au sol par unité Web Mercator à l'ordonnée `y`. */
function groundPerUnit(y: number): number {
  return 1 / Math.cosh(y / 6_378_137);
}

function extentOf(flat: number[]): number[] {
  const e = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < flat.length; i += 2) {
    e[0] = Math.min(e[0], flat[i]);
    e[1] = Math.min(e[1], flat[i + 1]);
    e[2] = Math.max(e[2], flat[i]);
    e[3] = Math.max(e[3], flat[i + 1]);
  }
  return e;
}

function lineParts(rf: RenderFeature): number[][] {
  const flat = rf.getFlatCoordinates();
  const ends = rf.getType() === 'MultiLineString' ? (rf.getEnds() as number[]) : [flat.length];
  const out: number[][] = [];
  let start = 0;
  for (const end of ends) {
    if (end - start >= 4) out.push(flat.slice(start, end));
    start = end;
  }
  return out;
}

/** Morceaux (contour et trous) d'une surface de tuile, qui peut en réunir plusieurs. */
function polygonParts(rf: RenderFeature, marine: boolean): Part[] {
  const flat = rf.getFlatCoordinates();
  const out: Part[] = [];
  let start = 0;
  for (const ends of inflateEnds(flat, rf.getEnds() as number[])) {
    if (!ends.length) continue;
    const end = ends[ends.length - 1];
    const own = flat.slice(start, end);
    out.push({ flat: own, ends: ends.map((e) => e - start), extent: extentOf(own.slice(0, ends[0] - start)), marine });
    start = end;
  }
  return out;
}

function multiLine(parts: number[][], props: Record<string, unknown>, id: number | string | undefined): RenderFeature {
  const flat: number[] = [];
  const ends: number[] = [];
  for (const p of parts) {
    for (const v of p) flat.push(v);
    ends.push(flat.length);
  }
  return new RenderFeature(parts.length === 1 ? 'LineString' : 'MultiLineString', flat, ends, 2, props, id);
}

function surface(parts: Part[], props: Record<string, unknown>, id: number | string | undefined): RenderFeature {
  const flat: number[] = [];
  const ends: number[] = [];
  for (const p of parts) {
    const base = flat.length;
    for (const v of p.flat) flat.push(v);
    for (const e of p.ends) ends.push(base + e);
  }
  return new RenderFeature('Polygon', flat, ends, 2, props, id);
}

const pointKey = (x: number, y: number) => `${x},${y}`;

function pointKeys(lines: number[][]): Set<string> {
  const out = new Set<string>();
  for (const l of lines) for (let i = 0; i < l.length; i += 2) out.add(pointKey(l[i], l[i + 1]));
  return out;
}

/**
 * Morceaux d'estran qui sont en fait le chenal. De part et d'autre de la laisse de basse mer il y
 * a l'estran et l'eau : un morceau qui touche la côte est de l'estran, son voisin par la laisse
 * est le chenal, un banc isolé dans le chenal ou dans la mer est de nouveau de l'estran.
 * Un morceau qu'aucun voisin ne situe reste de l'estran, comme dans la donnée.
 */
function findChannels(parts: Part[], high: Set<string>, low: Set<string>): Set<Part> {
  const byPoint = new Map<string, number[]>();
  const wet: (boolean | undefined)[] = parts.map((p) => (p.marine ? true : undefined));
  parts.forEach((p, n) => {
    let onShore = 0;
    for (let i = 0; i < p.flat.length; i += 2) {
      const k = pointKey(p.flat[i], p.flat[i + 1]);
      if (i < p.ends[0] && high.has(k)) onShore++;
      if (!low.has(k)) continue;
      const list = byPoint.get(k);
      if (!list) byPoint.set(k, [n]);
      else if (!list.includes(n)) list.push(n);
    }
    if (!p.marine && onShore > SHORE_SHARE * (p.ends[0] / 2)) wet[n] = false;
  });
  // Voisins : au moins deux sommets communs sur la laisse (un seul n'est qu'un point de contact).
  const shared = new Map<string, number>();
  for (const list of byPoint.values()) {
    for (const a of list) for (const b of list) if (a !== b) shared.set(`${a}/${b}`, (shared.get(`${a}/${b}`) ?? 0) + 1);
  }
  const neighbours = parts.map((): number[] => []);
  for (const [k, n] of shared) {
    if (n < 2) continue;
    const [a, b] = k.split('/').map(Number);
    neighbours[a].push(b);
  }
  const queue = parts.map((_, n) => n).filter((n) => wet[n] !== undefined);
  for (let q = 0; q < queue.length; q++) {
    for (const n of neighbours[queue[q]]) {
      if (wet[n] !== undefined) continue;
      wet[n] = !wet[queue[q]];
      queue.push(n);
    }
  }
  return new Set(parts.filter((p, n) => !p.marine && wet[n] === true));
}

function segmentDistance2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return (ax + t * dx - px) ** 2 + (ay + t * dy - py) ** 2;
}

/** Point `t` (0 à 1) du segment `i` de la ligne. */
const along = (l: number[], i: number, t: number): [number, number] => [l[i] + (l[i + 2] - l[i]) * t, l[i + 1] + (l[i + 3] - l[i + 1]) * t];

/**
 * Parties d'une ligne où `drop` est faux. Chaque segment est examiné par pas de `step` au plus ;
 * la limite est ensuite cherchée par dichotomie. `null` si rien n'est à retirer.
 */
function keepOutside(l: number[], step: number, drop: (x: number, y: number) => boolean): number[][] | null {
  const kept: number[][] = [];
  let run: number[] = [];
  let changed = false;
  let inside = drop(l[0], l[1]);
  if (inside) changed = true;
  else run.push(l[0], l[1]);
  for (let i = 0; i + 3 < l.length; i += 2) {
    const n = Math.max(1, Math.ceil(Math.hypot(l[i + 2] - l[i], l[i + 3] - l[i + 1]) / step));
    for (let k = 1; k <= n; k++) {
      const now = drop(...along(l, i, k / n));
      if (now !== inside) {
        changed = true;
        let a = (k - 1) / n;
        let b = k / n;
        for (let it = 0; it < 12; it++) {
          const mid = (a + b) / 2;
          if (drop(...along(l, i, mid)) === inside) a = mid;
          else b = mid;
        }
        const cut = along(l, i, (a + b) / 2);
        run.push(...cut);
        if (now) {
          if (run.length >= 4) kept.push(run);
          run = [];
        }
        inside = now;
      }
    }
    if (!inside) run.push(l[i + 2], l[i + 3]);
  }
  if (run.length >= 4) kept.push(run);
  // Miettes d'un bout de ligne posé sur le contour : un bout rond les rendrait visibles.
  return changed ? kept.filter((k) => Math.hypot(extentOf(k)[2] - extentOf(k)[0], extentOf(k)[3] - extentOf(k)[1]) > step / 5) : null;
}

const RIVER = /^COURS_D_EAU/;

/**
 * Remplace, dans `features`, l'estran, sa laisse de basse mer, les cours d'eau et les rochers
 * (voir plus haut). `reefs` : récifs de la BD TOPO, déjà dessinés en roche.
 */
export function prepareTidalWater(features: FeatureLike[], reefs: number[][] = []): void {
  const parts: Part[] = [];
  const partsOf = new Map<RenderFeature, Part[]>();
  const high: number[][] = [];
  const low: number[][] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    const symbo = rf.get('symbo');
    if (layer === 'hydro_surf' && rf.getType() === 'Polygon' && (symbo === 'ZONE_D_ESTRAN' || symbo === 'ZONE_MARINE')) {
      const own = polygonParts(rf, symbo === 'ZONE_MARINE');
      partsOf.set(rf, own);
      parts.push(...own);
    } else if (layer === 'hydro_laisse') {
      if (symbo === 'LAISSE_HAUTES_MERS') high.push(...lineParts(rf));
      else if (symbo === 'LAISSE_BASSES_MERS') low.push(...lineParts(rf));
    }
  }
  if (!parts.length) return;

  const channels = low.length ? findChannels(parts, pointKeys(high), pointKeys(low)) : new Set<Part>();
  const unit = groundPerUnit((parts[0].extent[1] + parts[0].extent[3]) / 2);
  const gap = FORESHORE_DOT_GAP_M / unit;
  const highParts = high.map((flat) => ({ flat, extent: extentOf(flat) }));
  const nearShore = (x: number, y: number) =>
    highParts.some(({ flat, extent: e }) => {
      if (x < e[0] - gap || x > e[2] + gap || y < e[1] - gap || y > e[3] + gap) return false;
      for (let i = 0; i + 3 < flat.length; i += 2) {
        if (segmentDistance2(x, y, flat[i], flat[i + 1], flat[i + 2], flat[i + 3]) <= gap * gap) return true;
      }
      return false;
    });
  const inTide = (x: number, y: number) =>
    parts.some(({ flat, ends, extent: e }) => x >= e[0] && x <= e[2] && y >= e[1] && y <= e[3] && linearRingssContainsXY(flat, 0, [ends], 2, x, y));

  const rocks = [...reefs];
  const rockGap = SEA_ROCK_GAP_M / unit;
  const out: FeatureLike[] = [];
  for (const f of features) {
    const rf = f as RenderFeature;
    const layer = rf.get('layer');
    const symbo = String(rf.get('symbo') ?? '');
    const own = partsOf.get(rf);
    if (own && channels.size) {
      const wet = own.filter((p) => channels.has(p));
      if (wet.length) {
        const dry = own.filter((p) => !channels.has(p));
        if (dry.length) out.push(surface(dry, rf.getProperties(), rf.getId()));
        out.push(surface(wet, { ...rf.getProperties(), symbo: 'ZONE_MARINE' }, undefined));
        continue;
      }
    }
    const type = rf.getType();
    if (layer === 'oro_ponc' && symbo === 'BLOC_ROCHEUX_ISOLE' && type === 'Point') {
      const [x, y] = rf.getFlatCoordinates();
      if (inTide(x, y)) {
        if (rocks.some((r) => Math.hypot(r[0] - x, r[1] - y) < rockGap)) continue;
        rocks.push([x, y]);
        rf.getProperties()[SEA_ROCK] = true;
      }
    }
    const isLine = type === 'LineString' || type === 'MultiLineString';
    const isLowWater = layer === 'hydro_laisse' && symbo === 'LAISSE_BASSES_MERS';
    const isRiver = (layer === 'hydro_reseau' || layer === 'hydro_reseau_sup') && RIVER.test(symbo);
    if (isLine && (isLowWater || isRiver)) {
      const lines = lineParts(rf);
      const cut = lines.map((l) => keepOutside(l, gap, isRiver ? inTide : nearShore));
      if (cut.some((c) => c !== null)) {
        const kept = cut.flatMap((c, i) => c ?? [lines[i]]);
        if (kept.length) out.push(multiLine(kept, rf.getProperties(), rf.getId()));
        continue;
      }
    }
    out.push(f);
  }
  features.length = 0;
  for (const f of out) features.push(f);
}
