/**
 * Objectifs routiers et ferroviaires (AC DTM50 § 3.9) : pour chaque grand axe qui sort de la
 * feuille, la localité de destination la plus proche au-delà du cadre et la distance pour
 * l'atteindre en suivant le réseau.
 *
 * - Axes retenus (§ 3.9.4.1, zones développées) : voies ferrées exploitées, autoroutes, routes
 *   à chaussées séparées ou à plusieurs voies, routes principales et régionales (numérotées).
 * - Réseau : tronçons des tuiles du Plan IGN raccordés par leurs extrémités ; le parcours part
 *   du point de sortie et ne revient pas dans la feuille.
 * - Destination (§ 3.9.2, 3.9.4.3) : commune d'au moins `MIN_POPULATION` habitants dont le
 *   centre est à moins de `REACH_M` du réseau parcouru ; la plus proche en distance parcourue.
 *   Pas d'objectif si la localité atteinte est à cheval sur le cadre (§ 3.9.4.4).
 * - Au plus 6 objectifs par bord (§ 3.9.4.6), les voies ferrées d'abord ; deux axes voisins
 *   menant au même lieu n'ont qu'un objectif (§ 3.9.5.2), avec une flèche par axe.
 */

export type NetworkKind = 'rail' | 'road';

export interface NetworkLine {
  kind: NetworkKind;
  /** Importance : 0 voie ferrée ou autoroute, 1 route à chaussées séparées, 2 principale, 3 régionale. */
  rank: number;
  line: Array<[number, number]>;
}

export interface Place {
  name: string;
  lon: number;
  lat: number;
  population: number;
}

export type Edge = 'N' | 'S' | 'E' | 'W';

export interface Objective {
  kind: NetworkKind;
  edge: Edge;
  /** Point de sortie sur le cadre (lon, lat). */
  lon: number;
  lat: number;
  /** Direction de l'axe au-delà du cadre (lon, lat), point situé ~300 m plus loin. */
  toward: [number, number];
  name: string;
  km: number;
  /**
   * Autres axes voisins menant au même lieu (§ 3.9.5.2) : une flèche chacun, une seule
   * écriture pour tous.
   */
  also?: Array<{ lon: number; lat: number; toward: [number, number] }>;
}

export interface SheetBox {
  west: number;
  east: number;
  south: number;
  north: number;
}

const MIN_POPULATION = 500;
const REACH_M = 1500;
const MAX_TRACE_M = 40_000;
const MAX_PER_EDGE = 6;
/** Deux sorties plus proches que ceci (m) sur un même bord sont un seul axe (chaussées, voies). */
const SAME_AXIS_M = 600;
/**
 * Deux axes distincts vers le même lieu, sortant à moins de ceci (m) l'un de l'autre sur un même
 * bord avec des distances voisines (écart relatif ≤ `COMMON_KM_RATIO`), ont un objectif commun.
 */
const COMMON_M = 3000;
const COMMON_KM_RATIO = 0.25;

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

function distM(a: [number, number], b: [number, number]): number {
  const kx = Math.cos(rad((a[1] + b[1]) / 2));
  const dx = rad(b[0] - a[0]) * kx;
  const dy = rad(b[1] - a[1]);
  return Math.hypot(dx, dy) * R;
}

const SNAP_M = 8;

/** Clé d'un sommet arrondi à ~5 m (rang du tronçon qui y passe). */
const keyOf = (p: [number, number]) => `${Math.round(p[0] * 2e4)},${Math.round(p[1] * 2e4)}`;

interface Graph {
  pts: Array<[number, number]>;
  adj: Array<Array<{ to: number; w: number }>>;
}

function buildGraph(lines: NetworkLine[]): Graph {
  const index = new Map<string, number[]>();
  const pts: Array<[number, number]> = [];
  const adj: Graph['adj'] = [];
  // Sommets fusionnés à moins de SNAP_M : les tuiles recoupent les tronçons à leurs bords et
  // quantifient leurs coordonnées chacune de son côté.
  const cellOf = (p: [number, number]) => [Math.floor(p[0] * 2e4), Math.floor(p[1] * 2e4)];
  const node = (p: [number, number]) => {
    const [cx, cy] = cellOf(p);
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iy = cy - 1; iy <= cy + 1; iy++) {
        for (const j of index.get(`${ix},${iy}`) ?? []) if (distM(pts[j], p) <= SNAP_M) return j;
      }
    }
    const i = pts.length;
    const k = `${cx},${cy}`;
    const list = index.get(k);
    if (list) list.push(i);
    else index.set(k, [i]);
    pts.push(p);
    adj.push([]);
    return i;
  };
  for (const l of lines) {
    for (let k = 1; k < l.line.length; k++) {
      const a = node(l.line[k - 1]);
      const b = node(l.line[k]);
      if (a === b) continue;
      const w = distM(pts[a], pts[b]);
      adj[a].push({ to: b, w });
      adj[b].push({ to: a, w });
    }
  }
  return { pts, adj };
}

const inside = (p: [number, number], s: SheetBox) => p[0] > s.west && p[0] < s.east && p[1] > s.south && p[1] < s.north;

/** Point où le segment a (dans la feuille) → b (dehors) coupe le cadre, et le bord franchi. */
function exitPoint(a: [number, number], b: [number, number], s: SheetBox): { p: [number, number]; edge: Edge } | null {
  let best: { t: number; edge: Edge } | null = null;
  const test = (t: number, edge: Edge) => {
    if (t >= 0 && t <= 1 && (!best || t < best.t)) best = { t, edge };
  };
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  if (dx > 0) test((s.east - a[0]) / dx, 'E');
  if (dx < 0) test((s.west - a[0]) / dx, 'W');
  if (dy > 0) test((s.north - a[1]) / dy, 'N');
  if (dy < 0) test((s.south - a[1]) / dy, 'S');
  if (!best) return null;
  const { t, edge } = best as { t: number; edge: Edge };
  return { p: [a[0] + dx * t, a[1] + dy * t], edge };
}

/** Distances parcourues (m) depuis `start` sans rentrer dans la feuille (Dijkstra borné). */
function trace(g: Graph, start: number, startDist: number, s: SheetBox): Map<number, number> {
  const dist = new Map<number, number>([[start, startDist]]);
  // Tas binaire (distance, sommet)
  const heap: Array<[number, number]> = [[startDist, start]];
  const push = (it: [number, number]) => {
    heap.push(it);
    let i = heap.length - 1;
    while (i > 0) {
      const pa = (i - 1) >> 1;
      if (heap[pa][0] <= heap[i][0]) break;
      [heap[pa], heap[i]] = [heap[i], heap[pa]];
      i = pa;
    }
  };
  const pop = (): [number, number] => {
    const top = heap[0];
    const last = heap.pop() as [number, number];
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  while (heap.length) {
    const [d, u] = pop();
    if (d > (dist.get(u) ?? Infinity) || d > MAX_TRACE_M) continue;
    for (const { to, w } of g.adj[u]) {
      if (inside(g.pts[to], s)) continue;
      const nd = d + w;
      if (nd < (dist.get(to) ?? Infinity)) {
        dist.set(to, nd);
        push([nd, to]);
      }
    }
  }
  return dist;
}

/** Distance (m) d'un point au cadre de la feuille, 0 s'il est dedans. */
function distToSheet(p: [number, number], s: SheetBox): number {
  const q: [number, number] = [Math.min(Math.max(p[0], s.west), s.east), Math.min(Math.max(p[1], s.south), s.north)];
  return inside(p, s) ? 0 : distM(p, q);
}

export function computeObjectives(lines: NetworkLine[], places: Place[], s: SheetBox): Objective[] {
  const towns = places.filter((c) => c.population >= MIN_POPULATION);
  const out: Array<Objective & { rank: number }> = [];
  for (const kind of ['rail', 'road'] as NetworkKind[]) {
    const subset = lines.filter((l) => l.kind === kind);
    if (!subset.length) continue;
    const g = buildGraph(subset);
    const rankAt = new Map<string, number>();
    for (const l of subset) for (const p of l.line) rankAt.set(keyOf(p), Math.min(rankAt.get(keyOf(p)) ?? 9, l.rank));
    const exits: Array<{ p: [number, number]; edge: Edge; outNode: number; rank: number; w0: number }> = [];
    for (let a = 0; a < g.pts.length; a++) {
      if (!inside(g.pts[a], s)) continue;
      for (const { to } of g.adj[a]) {
        if (inside(g.pts[to], s)) continue;
        const x = exitPoint(g.pts[a], g.pts[to], s);
        if (!x) continue;
        exits.push({ ...x, outNode: to, rank: rankAt.get(keyOf(g.pts[to])) ?? 9, w0: distM(x.p, g.pts[to]) });
      }
    }
    // Sommets du réseau à portée de chaque localité extérieure (grille de ~2 km)
    const CELL = 0.02;
    const grid = new Map<string, number[]>();
    g.pts.forEach((pt, i) => {
      const k = `${Math.floor(pt[0] / CELL)},${Math.floor(pt[1] / CELL)}`;
      const list = grid.get(k);
      if (list) list.push(i);
      else grid.set(k, [i]);
    });
    const targets: Array<{ c: Place; near: Array<[number, number]> }> = [];
    for (const c of towns) {
      const cp: [number, number] = [c.lon, c.lat];
      // Localité à cheval sur le cadre ou dans la feuille : pas une destination au-delà
      if (distToSheet(cp, s) < 1000) continue;
      const near: Array<[number, number]> = [];
      const gx = Math.floor(c.lon / CELL);
      const gy = Math.floor(c.lat / CELL);
      for (let ix = gx - 1; ix <= gx + 1; ix++) {
        for (let iy = gy - 1; iy <= gy + 1; iy++) {
          for (const n of grid.get(`${ix},${iy}`) ?? []) {
            const dn = distM(g.pts[n], cp);
            if (dn <= REACH_M) near.push([n, dn]);
          }
        }
      }
      if (near.length) targets.push({ c, near });
    }
    for (const e of exits) {
      const reached = trace(g, e.outNode, e.w0, s);
      let best: { name: string; km: number; c: Place } | null = null;
      for (const { c, near } of targets) {
        let d = Infinity;
        for (const [n, dn] of near) {
          const dr = reached.get(n);
          if (dr !== undefined) d = Math.min(d, dr + dn);
        }
        if (d < Infinity && (!best || d < best.km * 1000)) best = { name: c.name, km: d / 1000, c };
      }
      if (!best) continue;
      // Localité traversée au point de sortie (à cheval sur le cadre) : pas d'objectif (§ 3.9.4.4)
      const straddling = towns.some((c) => distToSheet([c.lon, c.lat], s) < 1000 && distM([c.lon, c.lat], e.p) < 1200);
      if (straddling) continue;
      const nxt = g.pts[e.outNode];
      out.push({ kind, edge: e.edge, lon: e.p[0], lat: e.p[1], toward: nxt, name: best.name, km: best.km, rank: kind === 'rail' ? -1 : e.rank });
    }
  }
  // Un seul objectif par axe (chaussées séparées, voies parallèles) et par destination voisine
  out.sort((a, b) => a.rank - b.rank || a.km - b.km);
  const kept: Array<Objective & { rank: number }> = [];
  for (const o of out) {
    // Chaussées séparées d'un même axe : même rang, même destination, sorties à moins de 1,8 km
    const dup = kept.some(
      (k) =>
        k.edge === o.edge &&
        distM([k.lon, k.lat], [o.lon, o.lat]) < (k.name === o.name && k.rank === o.rank ? 3 * SAME_AXIS_M : SAME_AXIS_M),
    );
    if (dup) continue;
    // Objectif commun (§ 3.9.5.2) : flèche en plus sur l'objectif déjà retenu
    const common = kept.find(
      (k) =>
        k.edge === o.edge &&
        k.name === o.name &&
        distM([k.lon, k.lat], [o.lon, o.lat]) < COMMON_M &&
        Math.abs(k.km - o.km) <= COMMON_KM_RATIO * Math.min(k.km, o.km),
    );
    if (common) {
      (common.also ??= []).push({ lon: o.lon, lat: o.lat, toward: o.toward });
      common.km = Math.min(common.km, o.km);
      continue;
    }
    if (kept.filter((k) => k.edge === o.edge).length >= MAX_PER_EDGE) continue;
    kept.push(o);
  }
  return kept.map(({ rank, ...o }) => (void rank, o));
}

/** Distance au format de l'AC § 3.9.5 : « 12 km. », « 8.3 km. », « 0.3 km. ». */
export function formatObjectiveKm(km: number): string {
  return km >= 10 ? `${Math.round(km)} km.` : `${(Math.round(km * 10) / 10).toFixed(1)} km.`;
}
