/**
 * Motifs de remplissage et pictogrammes de la symbologie « simili DTM50 », dessinés en Canvas.
 *
 * Le catalogue DTM50 (DGIWG 252-2, annexes E à I) décrit chaque composant par sa couleur et ses
 * dimensions mais n'en fournit pas de fichier réutilisable : les dessins ci-dessous sont des
 * reprises simplifiées, aux dimensions du catalogue quand il les donne. Ils sont tracés en
 * millimètres papier, puis rastérisés à la résolution réelle du rendu (écran ou export PDF)
 * pour rester nets.
 */

import { DTM50, PX_PER_MM } from './palette.ts';

type Ctx = CanvasRenderingContext2D;

/** Dessin d'un motif : `w` × `h` mm, contexte déjà mis à l'échelle en millimètres. */
interface PatternDef {
  w: number;
  h: number;
  draw: (ctx: Ctx) => void;
}

function circle(ctx: Ctx, x: number, y: number, r: number, fill?: string, stroke?: string, lw = 0.15): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.stroke();
  }
}

function seg(ctx: Ctx, x1: number, y1: number, x2: number, y2: number, color: string, lw: number): void {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.stroke();
}

function triangle(ctx: Ctx, cx: number, cy: number, size: number, fill?: string, stroke?: string, lw = 0.15): void {
  const h = size * 0.87;
  ctx.beginPath();
  ctx.moveTo(cx, cy - h / 2);
  ctx.lineTo(cx + size / 2, cy + h / 2);
  ctx.lineTo(cx - size / 2, cy + h / 2);
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.stroke();
  }
}

const G = DTM50.green362;
const C = DTM50.cyan;
const B = DTM50.brown;
const K = DTM50.black;

export const PATTERNS = {
  /** A00011 arbres feuillus. */
  deciduous: {
    w: 3.2,
    h: 3.2,
    draw: (c) => {
      circle(c, 0.8, 0.8, 0.42, undefined, G);
      circle(c, 2.4, 2.4, 0.42, undefined, G);
    },
  },
  /** A00012 arbres résineux. */
  evergreen: {
    w: 3.2,
    h: 3.2,
    draw: (c) => {
      triangle(c, 0.8, 0.8, 0.85, undefined, G);
      triangle(c, 2.4, 2.4, 0.85, undefined, G);
    },
  },
  /** A00011 + A00013 forêt mixte. */
  mixed: {
    w: 3.2,
    h: 3.2,
    draw: (c) => {
      circle(c, 0.8, 0.8, 0.42, undefined, G);
      triangle(c, 2.4, 2.4, 0.85, undefined, G);
    },
  },
  /** A00047 arbres épars. */
  scattered: {
    w: 4.6,
    h: 4.6,
    draw: (c) => {
      circle(c, 1.15, 1.15, 0.42, undefined, G);
      circle(c, 3.45, 3.45, 0.42, undefined, G);
    },
  },
  /** A00027 broussailles. */
  scrub: {
    w: 3,
    h: 3,
    draw: (c) => {
      for (const [x, y] of [
        [0.75, 0.75],
        [2.25, 2.25],
      ]) {
        circle(c, x, y, 0.18, G);
        seg(c, x - 0.35, y + 0.35, x + 0.35, y + 0.35, G, 0.12);
      }
    },
  },
  /** A00029 vignes. */
  vineyard: {
    w: 1.8,
    h: 1.8,
    draw: (c) => {
      circle(c, 0.45, 0.45, 0.26, undefined, G, 0.13);
      circle(c, 1.35, 1.35, 0.26, undefined, G, 0.13);
    },
  },
  /** A00028 vergers, plantations. */
  orchard: {
    w: 2.8,
    h: 2.8,
    draw: (c) => {
      circle(c, 1.4, 1.4, 0.5, undefined, G);
      circle(c, 1.4, 1.4, 0.12, G);
    },
  },
  /** A00050 canne à sucre, bananeraie. */
  cane: {
    w: 2.2,
    h: 2.2,
    draw: (c) => {
      seg(c, 0.55, 0.2, 0.55, 0.9, G, 0.13);
      seg(c, 1.65, 1.3, 1.65, 2.0, G, 0.13);
    },
  },
  /** A00018 marais. */
  marsh: {
    w: 3,
    h: 2,
    draw: (c) => {
      seg(c, 0.2, 0.5, 1.3, 0.5, C, 0.15);
      seg(c, 1.7, 1.5, 2.8, 1.5, C, 0.15);
    },
  },
  /** A00044 marais salants. */
  salt: {
    w: 2.4,
    h: 2.4,
    draw: (c) => {
      seg(c, 0, 1.2, 2.4, 1.2, C, 0.1);
      seg(c, 1.2, 0, 1.2, 2.4, C, 0.1);
    },
  },
  /** A00035 sable. */
  sand: {
    w: 1.6,
    h: 1.6,
    draw: (c) => {
      circle(c, 0.4, 0.4, 0.12, B);
      circle(c, 1.2, 1.2, 0.12, B);
    },
  },
  /** A00036 graviers, moraine. */
  gravel: {
    w: 2.2,
    h: 2.2,
    draw: (c) => {
      circle(c, 0.55, 0.55, 0.24, undefined, B, 0.12);
      circle(c, 1.65, 1.65, 0.24, undefined, B, 0.12);
    },
  },
  /** Rochers : hachures brunes (dessin maison, la formation rocheuse DTM50 étant un tracé). */
  rock: {
    w: 1.5,
    h: 1.5,
    draw: (c) => {
      seg(c, -0.2, 1.7, 1.7, -0.2, B, 0.13);
    },
  },
  /** A00015 terrains inondables. */
  inundation: {
    w: 3,
    h: 1.5,
    draw: (c) => {
      seg(c, 0.2, 0.4, 1.2, 0.4, C, 0.13);
      seg(c, 1.7, 1.15, 2.7, 1.15, C, 0.13);
    },
  },
  /** A00017 glaciers, névés. */
  glacier: {
    w: 3,
    h: 1.6,
    draw: (c) => {
      c.fillStyle = DTM50.cyan07;
      c.fillRect(0, 0, 3, 1.6);
      seg(c, 0.3, 0.4, 1.3, 0.4, C, 0.1);
      seg(c, 1.8, 1.2, 2.8, 1.2, C, 0.1);
    },
  },
  /** A00020 plans d'eau intermittents. */
  dryWater: {
    w: 1.8,
    h: 1.8,
    draw: (c) => {
      circle(c, 0.45, 0.45, 0.14, C);
      circle(c, 1.35, 1.35, 0.14, C);
    },
  },
  /** A00118 cultures (pointillé), sur trame A00060. */
  cropland: {
    w: 2,
    h: 2,
    draw: (c) => {
      c.fillStyle = DTM50.brown07;
      c.fillRect(0, 0, 2, 2);
      circle(c, 0.5, 0.5, 0.13, G);
      circle(c, 1.5, 1.5, 0.13, G);
    },
  },
  /** A00124 serres (hachures), sur trame A00059. */
  greenhouse: {
    w: 1.2,
    h: 1.2,
    draw: (c) => {
      c.fillStyle = DTM50.green42;
      c.fillRect(0, 0, 1.2, 1.2);
      seg(c, -0.1, 1.3, 1.3, -0.1, G, 0.12);
    },
  },
  /** Cimetières : croix (P00253 réparti en motif). */
  cemetery: {
    w: 2.6,
    h: 2.6,
    draw: (c) => {
      seg(c, 1.3, 0.8, 1.3, 1.9, K, 0.12);
      seg(c, 0.95, 1.12, 1.65, 1.12, K, 0.12);
    },
  },
  /** A00048 + P00047 estran. */
  foreshore: {
    w: 1.5,
    h: 1.5,
    draw: (c) => {
      c.fillStyle = DTM50.black12;
      c.fillRect(0, 0, 1.5, 1.5);
      circle(c, 0.4, 0.4, 0.12, K);
    },
  },
} satisfies Record<string, PatternDef>;

export type PatternName = keyof typeof PATTERNS;

const patternCache = new Map<string, CanvasPattern | string>();

/**
 * Motif prêt à servir de remplissage OpenLayers, rastérisé pour le rapport de pixels donné.
 * `k` réduit la taille du motif aux petites échelles.
 */
export function getPattern(name: PatternName, pixelRatio: number, k = 1): CanvasPattern | string {
  const key = `${name}|${pixelRatio.toFixed(3)}|${k.toFixed(2)}`;
  const cached = patternCache.get(key);
  if (cached) return cached;
  const def: PatternDef = PATTERNS[name];
  const scale = PX_PER_MM * pixelRatio * k;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(def.w * scale));
  canvas.height = Math.max(1, Math.round(def.h * scale));
  const ctx = canvas.getContext('2d');
  let result: CanvasPattern | string = 'rgba(0,0,0,0)';
  if (ctx) {
    ctx.scale(canvas.width / def.w, canvas.height / def.h);
    def.draw(ctx);
    result = ctx.createPattern(canvas, 'repeat') ?? result;
  }
  patternCache.set(key, result);
  return result;
}

/** Pictogramme : `size` mm de côté, origine au coin haut gauche, contexte en millimètres. */
interface PictoDef {
  size: number;
  draw: (ctx: Ctx, s: number) => void;
}

function house(ctx: Ctx, s: number, color: string): void {
  const m = s / 2;
  ctx.beginPath();
  ctx.moveTo(m, 0.1);
  ctx.lineTo(s - 0.1, m);
  ctx.lineTo(s - 0.1, s - 0.1);
  ctx.lineTo(0.1, s - 0.1);
  ctx.lineTo(0.1, m);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

export const PICTOS = {
  /** P00205 point coté. */
  spot: { size: 0.6, draw: (c, s) => circle(c, s / 2, s / 2, 0.25, K) },
  /** P00179 point géodésique. */
  geodetic: {
    size: 1.9,
    draw: (c, s) => {
      triangle(c, s / 2, s / 2 + 0.1, 1.6, undefined, K, 0.15);
      circle(c, s / 2, s / 2 + 0.2, 0.15, K);
    },
  },
  /** P00050 bâtiment (carré de 0,5 mm). */
  building: { size: 0.5, draw: (c, s) => ((c.fillStyle = K), c.fillRect(0, 0, s, s)) },
  /** P00006 bâtiment remarquable (carré de 0,8 mm). */
  building08: { size: 0.8, draw: (c, s) => ((c.fillStyle = K), c.fillRect(0, 0, s, s)) },
  /** P00053 réservoir, silo (rond de 0,8 mm). */
  tank: { size: 0.8, draw: (c, s) => circle(c, s / 2, s / 2, 0.4, K) },
  /** P00079 gare. */
  station: { size: 1, draw: (c, s) => ((c.fillStyle = K), c.fillRect(0, 0, s, s)) },
  /** P00141 tour. */
  tower: {
    size: 1.6,
    draw: (c, s) => {
      circle(c, s / 2, s / 2, 0.6, DTM50.paper, K, 0.15);
      circle(c, s / 2, s / 2, 0.18, K);
    },
  },
  /** P00155 tour de télécommunication. */
  commTower: {
    size: 2.2,
    draw: (c, s) => {
      const m = s / 2;
      circle(c, m, m + 0.5, 0.45, DTM50.paper, K, 0.15);
      circle(c, m, m + 0.5, 0.15, K);
      seg(c, m - 0.55, m - 0.35, m - 0.15, m - 0.75, K, 0.13);
      seg(c, m + 0.55, m - 0.35, m + 0.15, m - 0.75, K, 0.13);
    },
  },
  /** P00008 obstacle vertical (cheminée, torchère, obstacle SIA). */
  obstruction: {
    size: 2,
    draw: (c, s) => {
      c.beginPath();
      c.moveTo(s / 2 - 0.6, s - 0.15);
      c.lineTo(s / 2, 0.15);
      c.lineTo(s / 2 + 0.6, s - 0.15);
      c.strokeStyle = K;
      c.lineWidth = 0.2;
      c.stroke();
      circle(c, s / 2, s - 0.35, 0.2, K);
    },
  },
  /** P00143 éolienne. */
  windTurbine: {
    size: 2.2,
    draw: (c, s) => {
      const m = s / 2;
      for (let i = 0; i < 3; i++) {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / 3;
        seg(c, m, m, m + Math.cos(a) * 0.95, m + Math.sin(a) * 0.95, K, 0.18);
      }
      circle(c, m, m, 0.2, K);
    },
  },
  /** P00144 moulin. */
  windmill: {
    size: 1.8,
    draw: (c, s) => {
      seg(c, 0.2, 0.2, s - 0.2, s - 0.2, K, 0.18);
      seg(c, s - 0.2, 0.2, 0.2, s - 0.2, K, 0.18);
      circle(c, s / 2, s / 2, 0.22, K);
    },
  },
  /** P00142 château d'eau. */
  waterTower: {
    size: 1.6,
    draw: (c, s) => {
      circle(c, s / 2, s / 2, 0.6, C, K, 0.15);
    },
  },
  /** P00135 phare. */
  lighthouse: {
    size: 2,
    draw: (c, s) => {
      const m = s / 2;
      c.beginPath();
      for (let i = 0; i < 12; i++) {
        const r = i % 2 === 0 ? 0.95 : 0.35;
        const a = -Math.PI / 2 + (i * Math.PI) / 6;
        const x = m + Math.cos(a) * r;
        const y = m + Math.sin(a) * r;
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      }
      c.closePath();
      c.fillStyle = K;
      c.fill();
    },
  },
  /** Feu, balise, amer (symbole maison : absent du catalogue DTM50). */
  beacon: { size: 1.2, draw: (c, s) => triangle(c, s / 2, s / 2, 1.1, K) },
  /** P00284 abri, refuge. */
  hut: { size: 1.3, draw: (c, s) => house(c, s, K) },
  /** P00292 pylône (bleu). */
  pylon: {
    size: 0.9,
    draw: (c, s) => {
      c.strokeStyle = DTM50.blue072;
      c.lineWidth = 0.15;
      c.strokeRect(0.1, 0.1, s - 0.2, s - 0.2);
    },
  },
  /** P00041 puits (rond cyan de 0,8 mm). */
  well: { size: 0.8, draw: (c, s) => circle(c, s / 2, s / 2, 0.4, C) },
  /** P00007 citerne (carré cyan de 0,8 mm). */
  cistern: { size: 0.8, draw: (c, s) => ((c.fillStyle = C), c.fillRect(0, 0, s, s)) },
  /** Source (symbole maison : absente du catalogue DTM50). */
  spring: {
    size: 1.6,
    draw: (c, s) => {
      circle(c, 0.6, s / 2, 0.42, undefined, C, 0.18);
      seg(c, 1.02, s / 2, s - 0.05, s / 2, C, 0.18);
    },
  },
  /** P00026 point d'eau. */
  pool: { size: 1.2, draw: (c, s) => circle(c, s / 2, s / 2, 0.45, DTM50.cyan31, C, 0.18) },
  /** P00251 fontaine. */
  fountain: {
    size: 1.2,
    draw: (c, s) => {
      circle(c, s / 2, s / 2, 0.45, undefined, C, 0.15);
      circle(c, s / 2, s / 2, 0.15, C);
    },
  },
  /** Cascade : deux traits cyan. */
  waterfall: {
    size: 1.2,
    draw: (c) => {
      seg(c, 0.2, 0.35, 1.0, 0.35, C, 0.2);
      seg(c, 0.2, 0.85, 1.0, 0.85, C, 0.2);
    },
  },
  /** P00028 perte. */
  sink: {
    size: 1.2,
    draw: (c, s) => {
      circle(c, s / 2, s / 2, 0.45, undefined, C, 0.15);
      c.beginPath();
      c.arc(s / 2, s / 2, 0.45, 0, Math.PI);
      c.fillStyle = C;
      c.fill();
    },
  },
  /** P00009 puits de gaz ou de pétrole. */
  nonWaterWell: {
    size: 1.2,
    draw: (c, s) => {
      circle(c, s / 2, s / 2, 0.45, undefined, K, 0.15);
      circle(c, s / 2, s / 2, 0.15, K);
    },
  },
  /** Aérodrome (bleu 072). */
  aerodrome: {
    size: 2.6,
    draw: (c, s) => {
      const m = s / 2;
      circle(c, m, m, 0.8, undefined, DTM50.blue072, 0.2);
      seg(c, 0.1, m, s - 0.1, m, DTM50.blue072, 0.2);
    },
  },
  /** P00011 hôpital. */
  hospital: {
    size: 1.4,
    draw: (c, s) => {
      c.fillStyle = K;
      c.fillRect(s / 2 - 0.2, 0.1, 0.4, s - 0.2);
      c.fillRect(0.1, s / 2 - 0.2, s - 0.2, 0.4);
    },
  },
  /** P00132 poste de contrôle, péage. */
  checkpoint: {
    size: 1.2,
    draw: (c, s) => {
      c.strokeStyle = K;
      c.lineWidth = 0.15;
      c.strokeRect(0.1, 0.1, s - 0.2, s - 0.2);
      c.beginPath();
      c.moveTo(0.1, s - 0.1);
      c.lineTo(s - 0.1, 0.1);
      c.lineTo(s - 0.1, s - 0.1);
      c.closePath();
      c.fillStyle = K;
      c.fill();
    },
  },
  /** Barrière (trait noir). */
  gate: { size: 1.3, draw: (c, s) => ((c.fillStyle = K), c.fillRect(0, s / 2 - 0.15, s, 0.3)) },
  /** P00138 poste électrique. */
  substation: {
    size: 1.3,
    draw: (c, s) => {
      c.strokeStyle = K;
      c.lineWidth = 0.15;
      c.strokeRect(0.1, 0.1, s - 0.2, s - 0.2);
      c.beginPath();
      c.moveTo(0.75, 0.3);
      c.lineTo(0.45, 0.7);
      c.lineTo(0.85, 0.7);
      c.lineTo(0.55, 1.05);
      c.stroke();
    },
  },
  /** P00001 mine, carrière. */
  mine: {
    size: 1.8,
    draw: (c, s) => {
      seg(c, 0.3, 0.3, s - 0.3, s - 0.3, K, 0.2);
      seg(c, s - 0.3, 0.3, 0.3, s - 0.3, K, 0.2);
      seg(c, 0.1, 0.55, 0.55, 0.1, K, 0.2);
      seg(c, s - 0.1, 0.55, s - 0.55, 0.1, K, 0.2);
    },
  },
  /** P00105 écluse (« V »). */
  lock: {
    size: 1.2,
    draw: (c, s) => {
      c.beginPath();
      c.moveTo(0.15, 0.2);
      c.lineTo(s / 2, s - 0.2);
      c.lineTo(s - 0.15, 0.2);
      c.strokeStyle = K;
      c.lineWidth = 0.15;
      c.stroke();
    },
  },
  /** P00183 grotte. */
  cave: {
    size: 1.4,
    draw: (c, s) => {
      c.beginPath();
      c.arc(s / 2, s - 0.2, 0.55, Math.PI, 0);
      c.strokeStyle = K;
      c.lineWidth = 0.2;
      c.stroke();
    },
  },
  /** P00029 col. */
  pass: {
    size: 1.6,
    draw: (c, s) => {
      c.strokeStyle = K;
      c.lineWidth = 0.18;
      c.beginPath();
      c.arc(-0.1, s / 2, 0.75, -Math.PI / 3, Math.PI / 3);
      c.stroke();
      c.beginPath();
      c.arc(s + 0.1, s / 2, 0.75, (2 * Math.PI) / 3, (4 * Math.PI) / 3);
      c.stroke();
    },
  },
} satisfies Record<string, PictoDef>;

export type PictoName = keyof typeof PICTOS;

const pictoCache = new Map<string, HTMLCanvasElement>();

/** Pictogramme rastérisé : canevas en pixels physiques (à afficher avec `scale = 1 / pixelRatio`). */
export function getPictoCanvas(name: PictoName, pixelRatio: number, k = 1): HTMLCanvasElement {
  const key = `${name}|${pixelRatio.toFixed(3)}|${k.toFixed(2)}`;
  const cached = pictoCache.get(key);
  if (cached) return cached;
  const def: PictoDef = PICTOS[name];
  const scale = PX_PER_MM * pixelRatio * k;
  const canvas = document.createElement('canvas');
  const px = Math.max(2, Math.ceil(def.size * scale));
  canvas.width = px;
  canvas.height = px;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.scale(px / def.size, px / def.size);
    def.draw(ctx, def.size);
  }
  pictoCache.set(key, canvas);
  return canvas;
}
