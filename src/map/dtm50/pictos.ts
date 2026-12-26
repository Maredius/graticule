/**
 * Motifs de remplissage et pictogrammes de la symbologie « simili DTM50 ».
 *
 * Motifs : tuiles de l'annexe I du catalogue DTM50 (DGIWG 252-2), extraites des agrandissements
 * « Tile 5x » à leur taille réelle (20 × 20 mm pour les forêts, 1 × 1 mm pour les vergers…),
 * stockées en masques alpha dans `public/dtm50/patterns/` et recolorées avec le jeton du
 * catalogue. Pictogrammes : redessinés en vecteur d'après les cotes de l'annexe H (ou de
 * l'annexe G pour les formes simples). Tout est tracé en millimètres papier puis rastérisé à
 * la résolution réelle du rendu (écran ou export PDF).
 */

import { DTM50, PX_PER_MM } from './palette.ts';

type Ctx = CanvasRenderingContext2D;

// ---------------------------------------------------------------------------------------------
// Motifs (annexe I)
// ---------------------------------------------------------------------------------------------

interface PatternDef {
  /** Fichier de la tuile (masque alpha) dans `public/dtm50/patterns/`. */
  file: string;
  w: number;
  h: number;
  color: string;
}

export const PATTERNS = {
  /** A00011 forêt de feuillus (AP-54). */
  deciduous: { file: 'A00011', w: 20, h: 20, color: DTM50.green362 },
  /** A00012 forêt de résineux (AP-60). */
  evergreen: { file: 'A00012', w: 20, h: 20, color: DTM50.green362 },
  /** A00013 forêt mixte (AP-63). */
  mixed: { file: 'A00013', w: 20, h: 20, color: DTM50.green362 },
  /** A00047 arbres épars (AP-44). */
  scattered: { file: 'A00047', w: 10, h: 10, color: DTM50.green362 },
  /** A00027 broussailles, fourrés (AP-68). */
  scrub: { file: 'A00027', w: 10, h: 10, color: DTM50.green362 },
  /** A00029 vignes (AP-77). */
  vineyard: { file: 'A00029', w: 1.35, h: 0.75, color: DTM50.green362 },
  /** A00028 vergers, plantations (AP-74). */
  orchard: { file: 'A00028', w: 1, h: 1, color: DTM50.green362 },
  /** A00050 canne à sucre. */
  cane: { file: 'A00050', w: 10, h: 10, color: DTM50.green362 },
  /** A00118 cultures (pointillé, sur trame A00060). */
  cropland: { file: 'A00118', w: 1, h: 1, color: DTM50.green362 },
  /** A00126 prairies (2 composants ; tuile de 2,5 × 3,6 mm relevée sur l'agrandissement). */
  grassland: { file: 'A00126', w: 2.5, h: 3.6, color: DTM50.green362 },
  /** A00019 rizières (AP-4). */
  rice: { file: 'A00019', w: 5, h: 5, color: DTM50.cyan },
  /** A00124 serres (LP-6, sur trame A00059). */
  greenhouse: { file: 'A00124', w: 1, h: 1, color: DTM50.green362 },
  /** A00018 marais (AP-12). */
  marsh: { file: 'A00018', w: 10, h: 10, color: DTM50.cyan },
  /** A00015 terrains inondables (AP-10). */
  inundation: { file: 'A00015', w: 2, h: 2, color: DTM50.cyan },
  /** A00017 glaciers, névés (AP-104). */
  glacier: { file: 'A00017', w: 10, h: 10, color: DTM50.cyan },
  /** A00020 drainage à sec, plans d'eau intermittents. */
  dryWater: { file: 'A00020', w: 10, h: 10, color: DTM50.cyan },
  /** A00044 marais salants. */
  salt: { file: 'A00044', w: 1.5, h: 1.5, color: DTM50.cyan },
  /** A00035 sable (AP-95). */
  sand: { file: 'A00035', w: 10, h: 10, color: DTM50.brown },
  /** A00036 graviers, moraine (AP-99). */
  gravel: { file: 'A00036', w: 10, h: 10, color: DTM50.brown },
} satisfies Record<string, PatternDef>;

export type PatternName = keyof typeof PATTERNS;

const tileImages = new Map<string, HTMLImageElement>();
let assetsLoading: Promise<void> | null = null;

/** Charge les tuiles de motifs (une seule fois). Résolue même si une tuile manque. */
export function loadDtm50Assets(): Promise<void> {
  if (assetsLoading) return assetsLoading;
  if (typeof Image === 'undefined') return (assetsLoading = Promise.resolve());
  const base = `${import.meta.env.BASE_URL}dtm50/patterns/`;
  assetsLoading = Promise.all(
    (Object.values(PATTERNS) as PatternDef[]).map(
      (def) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            tileImages.set(def.file, img);
            resolve();
          };
          img.onerror = () => {
            console.warn('[SIG-Graticule] Motif DTM50 introuvable :', def.file);
            resolve();
          };
          img.src = `${base}${def.file}.png`;
        }),
    ),
  ).then(() => {
    patternCache.clear();
  });
  return assetsLoading;
}

const patternCache = new Map<string, CanvasPattern | string>();
const TRANSPARENT = 'rgba(0,0,0,0)';

/**
 * Origine des motifs et pictogrammes rastérisés, pour l'export PDF vectoriel : le motif y est
 * redessiné à la résolution de sa tuile d'origine, le pictogramme retracé en vecteur.
 */
export interface PatternSource {
  /** Tuile d'origine (masque alpha) et couleur du catalogue. */
  img: HTMLImageElement;
  color: string;
  /** Taille exacte de la cellule du motif en pixels du canevas où il est employé. */
  cellW: number;
  cellH: number;
}
export interface PictoSource {
  /** Taille du pictogramme en mm et tracé, en mm depuis le coin haut gauche. */
  w: number;
  h: number;
  draw: (ctx: Ctx) => void;
}
const patternSources = new WeakMap<CanvasPattern, PatternSource>();
const pictoSources = new WeakMap<HTMLCanvasElement, PictoSource>();

/** Motif d'origine d'un remplissage produit par `getPattern`. */
export function patternSourceOf(pattern: CanvasPattern): PatternSource | undefined {
  return patternSources.get(pattern);
}

/** Tracé d'origine d'un canevas produit par `getPicto`. */
export function pictoSourceOf(canvas: unknown): PictoSource | undefined {
  return typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement ? pictoSources.get(canvas) : undefined;
}

/**
 * Motif prêt à servir de remplissage OpenLayers, rastérisé pour le rapport de pixels donné.
 * `k` met le motif à l'échelle des symboles (vue d'ensemble, effet loupe).
 */
export function getPattern(name: PatternName, pixelRatio: number, k = 1): CanvasPattern | string {
  const key = `${name}|${pixelRatio.toFixed(3)}|${k.toFixed(2)}`;
  const cached = patternCache.get(key);
  if (cached) return cached;
  const def: PatternDef = PATTERNS[name];
  const img = tileImages.get(def.file);
  if (!img) return TRANSPARENT;
  const scale = PX_PER_MM * pixelRatio * k;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(def.w * scale));
  canvas.height = Math.max(1, Math.round(def.h * scale));
  const ctx = canvas.getContext('2d');
  let result: CanvasPattern | string = TRANSPARENT;
  if (ctx) {
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = def.color;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const pattern = ctx.createPattern(canvas, 'repeat');
    if (pattern) {
      // Taille exacte de la cellule (le canevas, lui, est arrondi au pixel).
      patternSources.set(pattern, { img, color: def.color, cellW: def.w * scale, cellH: def.h * scale });
      result = pattern;
    }
  }
  patternCache.set(key, result);
  return result;
}

// ---------------------------------------------------------------------------------------------
// Pictogrammes (annexes G et H)
// ---------------------------------------------------------------------------------------------

interface PictoDef {
  w: number;
  h: number;
  /** Point d'ancrage (origine du composant dans le catalogue), en mm depuis le coin haut gauche. */
  anchor: [number, number];
  draw: (ctx: Ctx) => void;
}

const K = DTM50.black;
const C = DTM50.cyan;
const B072 = DTM50.blue072;
const WHITE = DTM50.paper;

/** Croissant (demi-couronne de 0,9 / 0,5 mm ouverte vers le haut) et hampe de 0,2 mm jusqu'à `foot`. */
function crescentStaff(ctx: Ctx, foot: number): void {
  ctx.fillStyle = K;
  ctx.beginPath();
  ctx.arc(0.45, 0, 0.45, 0, Math.PI);
  ctx.arc(0.45, 0, 0.25, Math.PI, 0, true);
  ctx.closePath();
  ctx.fill();
  ctx.fillRect(0.35, 0.4, 0.2, foot - 0.4);
}

/** Queue ondulée des sources (P00026, P00032), de 1,9 mm vers le bas depuis (x, y). */
function poolTail(ctx: Ctx, x: number, y: number): void {
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.bezierCurveTo(x + 0.05, y + 0.45, x - 0.35, y + 0.6, x - 0.2, y + 1);
  ctx.bezierCurveTo(x - 0.1, y + 1.3, x + 0.05, y + 1.45, x, y + 1.9);
  ctx.strokeStyle = C;
  ctx.lineWidth = 0.2;
  ctx.lineCap = 'round';
  ctx.stroke();
}

function circle(ctx: Ctx, x: number, y: number, r: number, fill?: string, stroke?: string, lw = 0.1): void {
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

function seg(ctx: Ctx, x1: number, y1: number, x2: number, y2: number, color: string, lw: number, cap: CanvasLineCap = 'butt'): void {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = cap;
  ctx.stroke();
}

function poly(ctx: Ctx, pts: number[][], color: string, lw: number, close = false): void {
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  if (close) ctx.closePath();
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineJoin = 'miter';
  ctx.stroke();
}

/**
 * Cercle de base et socle des symboles « tour » (cercle ouvert de 0,6 mm, trait 0,1 mm,
 * socle horizontal de `base` mm passant par son centre).
 */
function towerBase(ctx: Ctx, cx: number, cy: number, base: number): void {
  seg(ctx, cx - base / 2, cy, cx - 0.3, cy, K, 0.1);
  seg(ctx, cx + 0.3, cy, cx + base / 2, cy, K, 0.1);
  circle(ctx, cx, cy, 0.25, WHITE, K, 0.1);
}

/** Flèche d'obstacle vertical (P00008 / P00292) : pointe arrondie, flancs concaves (r 4 mm). */
function spire(ctx: Ctx, color: string, h: number): void {
  const w = 2.85;
  const m = w / 2;
  ctx.beginPath();
  ctx.moveTo(m - 0.25, 0.25);
  ctx.arc(m, 0.25, 0.25, Math.PI, 0);
  ctx.lineTo(m + 0.25, 0.68);
  ctx.quadraticCurveTo(m + 0.3, h - 0.45, w - 0.06, h - 0.12);
  ctx.arc(w - 0.13, h - 0.12, 0.07, 0, Math.PI / 2);
  ctx.quadraticCurveTo(m + 0.4, h - 0.75, m, h - 0.7);
  ctx.quadraticCurveTo(m - 0.4, h - 0.75, 0.13, h - 0.05);
  ctx.arc(0.13, h - 0.12, 0.07, Math.PI / 2, Math.PI);
  ctx.quadraticCurveTo(m - 0.3, h - 0.45, m - 0.25, 0.68);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}


/** Éolienne obstacle (P00300, P00301 si `multiple`), relevée sur l'annexe H. */
function voWindTurbine(ctx: Ctx, multiple: boolean): void {
  const hub: [number, number] = [1.34, 1.32];
  const base: [number, number] = [1.34, 3.92];
  if (multiple) {
    seg(ctx, 0.81, 1.92, 0.81, base[1], B072, 0.35);
    seg(ctx, 1.92, 2.37, 1.92, base[1], B072, 0.35);
    seg(ctx, 0.42, base[1], 2.32, base[1], B072, 0.15);
  } else {
    seg(ctx, 0.67, base[1], 2.04, base[1], B072, 0.15);
  }
  seg(ctx, hub[0], hub[1], hub[0], base[1] - 0.3, B072, 0.35);
  // Pales en feuille : bord droit côté horaire, bord bombé de l'autre.
  for (const tip of [
    [1.7, 0.0],
    [0.03, 1.77],
    [2.34, 2.29],
  ] as [number, number][]) {
    const dx = tip[0] - hub[0];
    const dy = tip[1] - hub[1];
    const len = Math.hypot(dx, dy);
    const nx = -dy / len;
    const ny = dx / len;
    ctx.beginPath();
    ctx.moveTo(hub[0], hub[1]);
    ctx.quadraticCurveTo(hub[0] + dx * 0.5 + nx * 0.42, hub[1] + dy * 0.5 + ny * 0.42, tip[0], tip[1]);
    ctx.quadraticCurveTo(hub[0] + dx * 0.55 - nx * 0.05, hub[1] + dy * 0.55 - ny * 0.05, hub[0], hub[1]);
    ctx.fillStyle = B072;
    ctx.fill();
  }
  circle(ctx, base[0], base[1], 0.25, WHITE, B072, 0.1);
}

export const PICTOS = {
  /** P00205 point coté (rond noir). */
  spot: { w: 0.5, h: 0.5, anchor: [0.25, 0.25], draw: (c) => circle(c, 0.25, 0.25, 0.25, K) },
  /** P00179 point géodésique : triangle de 1,5 mm, rond plein de 0,3 mm au centre. */
  geodetic: {
    w: 1.6,
    h: 1.45,
    anchor: [0.8, 0.95],
    draw: (c) => {
      poly(c, [[0.8, 0.07], [1.55, 1.37], [0.05, 1.37]], K, 0.12, true);
      circle(c, 0.8, 0.94, 0.15, K);
    },
  },
  /**
   * P00071 rocher (« rock formation ») : six traits de 0,6 mm à 60° autour d'un cercle ouvert de
   * 0,25 mm, trait de 0,25 mm, brun 1815.
   */
  rock: {
    w: 1.8,
    h: 1.8,
    anchor: [0.9, 0.9],
    draw: (c) => {
      const r = 0.125;
      circle(c, 0.9, 0.9, r, undefined, DTM50.brown, 0.1);
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3 + Math.PI / 2;
        seg(c, 0.9 + Math.cos(a) * (r + 0.05), 0.9 + Math.sin(a) * (r + 0.05), 0.9 + Math.cos(a) * (r + 0.65), 0.9 + Math.sin(a) * (r + 0.65), DTM50.brown, 0.25);
      }
    },
  },
  /** P00050 bâtiment : carré plein de 0,5 mm. */
  building: { w: 0.5, h: 0.5, anchor: [0.25, 0.25], draw: (c) => ((c.fillStyle = K), c.fillRect(0, 0, 0.5, 0.5)) },
  /** P00006 bâtiment : carré plein de 0,8 mm. */
  building08: { w: 0.8, h: 0.8, anchor: [0.4, 0.4], draw: (c) => ((c.fillStyle = K), c.fillRect(0, 0, 0.8, 0.8)) },
  /** P00075 bâtiment chrétien : croix sur carré plein de 0,5 mm (origine : centre du carré). */
  church: {
    w: 0.8,
    h: 1.6,
    anchor: [0.4, 1.35],
    draw: (c) => {
      c.fillStyle = K;
      c.fillRect(0.15, 1.1, 0.5, 0.5);
      c.fillRect(0.3, 0, 0.2, 1.1);
      c.fillRect(0, 0.25, 0.8, 0.2);
    },
  },
  /** P00013 croix sur bâtiment chrétien : 0,8 × 1,1 mm, traits de 0,2 mm (origine : pied de la hampe). */
  churchCross: {
    w: 0.8,
    h: 1.1,
    anchor: [0.4, 1.1],
    draw: (c) => {
      c.fillStyle = K;
      c.fillRect(0.3, 0, 0.2, 1.1);
      c.fillRect(0, 0.25, 0.8, 0.2);
    },
  },
  /**
   * P00014 croissant sur bâtiment musulman : demi-cercle de 0,9 mm (intérieur 0,5 mm) ouvert vers
   * le haut, centré sur la hampe, hampe de 0,65 mm ; 0,9 × 1,1 mm (origine : pied de la hampe).
   */
  mosqueCrescent: {
    w: 0.9,
    h: 1.1,
    anchor: [0.45, 1.1],
    draw: (c) => crescentStaff(c, 1.1),
  },
  /** P00076 bâtiment musulman : croissant P00014 sur carré plein de 0,5 mm (origine : centre du carré). */
  mosque: {
    w: 0.9,
    h: 1.6,
    anchor: [0.45, 1.35],
    draw: (c) => {
      crescentStaff(c, 1.1);
      c.fillRect(0.2, 1.1, 0.5, 0.5);
    },
  },
  /** P00017 « T » sur bâtiment juif : barre de 0,8 × 0,2 mm, hampe de 0,9 mm (origine : pied de la hampe). */
  synagogueT: {
    w: 0.8,
    h: 1.1,
    anchor: [0.4, 1.1],
    draw: (c) => {
      c.fillStyle = K;
      c.fillRect(0, 0, 0.8, 0.2);
      c.fillRect(0.3, 0.2, 0.2, 0.9);
    },
  },
  /** P00077 bâtiment juif : « T » P00017 sur carré plein de 0,5 mm (origine : centre du carré). */
  synagogue: {
    w: 0.8,
    h: 1.6,
    anchor: [0.4, 1.35],
    draw: (c) => {
      c.fillStyle = K;
      c.fillRect(0, 0, 0.8, 0.2);
      c.fillRect(0.3, 0.2, 0.2, 0.9);
      c.fillRect(0.15, 1.1, 0.5, 0.5);
    },
  },
  /** P00053 réservoir, silo : rond plein de 0,8 mm. */
  tank: { w: 0.8, h: 0.8, anchor: [0.4, 0.4], draw: (c) => circle(c, 0.4, 0.4, 0.4, K) },
  /** P00079 gare : carré ouvert de 1 mm, carré plein de 0,5 mm en bas. */
  station: {
    w: 1,
    h: 1,
    anchor: [0.5, 0.5],
    draw: (c) => {
      c.strokeStyle = K;
      c.lineWidth = 0.1;
      c.strokeRect(0.05, 0.05, 0.9, 0.9);
      c.fillStyle = K;
      c.fillRect(0.25, 0.45, 0.5, 0.5);
    },
  },
  /** P00141 tour : fût effilé (0,75 → 0,6 mm), carré ouvert au sommet, cercle de base. */
  tower: {
    w: 1,
    h: 2.75,
    anchor: [0.5, 2.45],
    draw: (c) => {
      c.strokeStyle = K;
      c.lineWidth = 0.15;
      c.strokeRect(0.2, 0.075, 0.6, 0.6);
      seg(c, 0.2, 0.75, 0.125, 2.3, K, 0.15);
      seg(c, 0.8, 0.75, 0.875, 2.3, K, 0.15);
      towerBase(c, 0.5, 2.45, 1);
    },
  },
  /** P00140 cheminée : fût plein effilé, fumée, cercle de base ; 1,189 × 2,65 mm (relevé sur la grille de l'annexe H). */
  smokestack: {
    w: 1.189,
    h: 2.65,
    anchor: [0.52, 2.35],
    draw: (c) => {
      c.beginPath();
      c.moveTo(0.21, 0.75);
      c.lineTo(0.83, 0.75);
      c.lineTo(0.88, 2.35);
      c.lineTo(0.16, 2.35);
      c.closePath();
      c.fillStyle = K;
      c.fill();
      c.strokeStyle = K;
      c.lineWidth = 0.12;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.beginPath();
      c.moveTo(0.14, 0.58);
      c.bezierCurveTo(0.03, 0.4, 0.2, 0.2, 0.42, 0.3);
      c.moveTo(0.35, 0.25);
      c.bezierCurveTo(0.42, 0, 0.85, 0.0, 1.05, 0.24);
      c.moveTo(0.5, 0.52);
      c.lineTo(0.74, 0.5);
      c.bezierCurveTo(0.8, 0.75, 1.1, 0.75, 1.13, 0.47);
      c.stroke();
      seg(c, 0.0, 2.35, 1.04, 2.35, K, 0.1);
      circle(c, 0.52, 2.35, 0.25, WHITE, K, 0.1);
    },
  },
  /** P00145 torchère : fût plein de 0,4 mm aux angles coupés, flamme, cercle de base ; 1 × 2,6 mm. */
  flarePipe: {
    w: 1,
    h: 2.6,
    anchor: [0.5, 2.3],
    draw: (c) => {
      c.beginPath();
      c.moveTo(0.4, 0.75);
      c.lineTo(0.6, 0.75);
      c.lineTo(0.7, 0.85);
      c.lineTo(0.7, 2.3);
      c.lineTo(0.3, 2.3);
      c.lineTo(0.3, 0.85);
      c.closePath();
      c.fillStyle = K;
      c.fill();
      c.beginPath();
      c.moveTo(0.74, 0.07);
      c.bezierCurveTo(0.45, 0.2, 0.42, 0.28, 0.29, 0.42);
      c.bezierCurveTo(0.15, 0.62, 0.42, 0.7, 0.55, 0.64);
      c.bezierCurveTo(0.85, 0.5, 0.75, 0.35, 0.71, 0.27);
      c.closePath();
      c.strokeStyle = K;
      c.lineWidth = 0.08;
      c.lineJoin = 'miter';
      c.stroke();
      towerBase(c, 0.5, 2.3, 1);
    },
  },
  /** P00142 château d'eau : comme la tour, sommet rond plein cyan cerclé de noir. */
  waterTower: {
    w: 1,
    h: 2.75,
    anchor: [0.5, 2.45],
    draw: (c) => {
      seg(c, 0.2, 0.85, 0.125, 2.3, K, 0.15);
      seg(c, 0.8, 0.85, 0.875, 2.3, K, 0.15);
      circle(c, 0.5, 0.5, 0.42, C, K, 0.15);
      towerBase(c, 0.5, 2.45, 1);
    },
  },
  /** P00155 pylône de télécommunication : treillis de 3,2 mm, cercle de base. */
  commTower: {
    w: 1.7,
    h: 3.425,
    anchor: [0.85, 3.125],
    draw: (c) => {
      const L = (y: number) => 0.85 - (0.8 * y) / 3.2;
      const R = (y: number) => 0.85 + (0.8 * y) / 3.2;
      poly(c, [[L(3.2), 3.2], [0.85, 0.05], [R(3.2), 3.2]], K, 0.15);
      poly(c, [[L(1.2), 1.2], [R(2.2), 2.2]], K, 0.15);
      poly(c, [[R(1.2), 1.2], [L(2.2), 2.2]], K, 0.15);
      poly(c, [[L(2.2), 2.2], [R(3.05), 3.05]], K, 0.15);
      poly(c, [[R(2.2), 2.2], [L(3.05), 3.05]], K, 0.15);
      circle(c, 0.85, 3.125, 0.25, WHITE, K, 0.1);
    },
  },
  /** P00008 obstacle vertical (bleu 072) : flèche de 3,7 mm, rond plein de 0,4 mm à la base. */
  obstruction: {
    w: 2.85,
    h: 3.7,
    anchor: [1.425, 3.5],
    draw: (c) => {
      spire(c, B072, 3.7);
      circle(c, 1.425, 3.5, 0.2, B072);
    },
  },
  /** P00292 obstacle vertical « pylône » (bleu 072) : flèche, cercle ouvert de 0,6 mm à la base. */
  pylonObstruction: {
    w: 2.85,
    h: 4,
    anchor: [1.425, 3.7],
    draw: (c) => {
      spire(c, B072, 3.75);
      circle(c, 1.425, 3.7, 0.25, WHITE, B072, 0.1);
    },
  },
  /** P00101 obstacles verticaux multiples (bleu 072) : deux flèches accolées, rond de 0,5 mm. */
  obstructionMultiple: {
    w: 4.16,
    h: 3.7,
    anchor: [2.08, 3.45],
    draw: (c) => {
      spire(c, B072, 3.7);
      c.save();
      c.translate(4.16 - 2.85, 0);
      spire(c, B072, 3.7);
      c.restore();
      circle(c, 2.08, 3.45, 0.25, B072);
    },
  },
  /** P00300 éolienne obstacle (bleu 072) : pales, mât de 0,35 mm, cercle ouvert de 0,6 mm. */
  windTurbineObstruction: {
    w: 2.372,
    h: 4.25,
    anchor: [1.34, 3.92],
    draw: (c) => voWindTurbine(c, false),
  },
  /** P00301 éoliennes obstacles multiples (bleu 072) : P00300 flanqué de deux mâts. */
  windTurbineObstructionMultiple: {
    w: 2.372,
    h: 4.25,
    anchor: [1.34, 3.92],
    draw: (c) => voWindTurbine(c, true),
  },
  /** P00020 pylône de ligne électrique (bleu 072). */
  pylon: {
    w: 1.06,
    h: 3,
    anchor: [0.53, 1.5],
    draw: (c) => {
      c.beginPath();
      c.moveTo(0.21, 0);
      c.lineTo(0.85, 0);
      c.lineTo(1.06, 0.29);
      c.lineTo(0.62, 0.29);
      c.lineTo(0.79, 3);
      c.lineTo(0.53, 2.62);
      c.lineTo(0.27, 3);
      c.lineTo(0.44, 0.29);
      c.lineTo(0, 0.29);
      c.closePath();
      c.fillStyle = B072;
      c.fill();
    },
  },
  /** P00143 éolienne : mât de 1,4 mm, trois pales de 1,05 mm à 120°, cercle de base. */
  windTurbine: {
    w: 1.9,
    h: 3,
    anchor: [0.95, 2.7],
    draw: (c) => {
      const hub: [number, number] = [0.95, 1.05];
      seg(c, hub[0], hub[1], hub[0], 2.45, K, 0.2);
      for (const deg of [-78, 42, 162]) {
        const a = (deg * Math.PI) / 180;
        c.save();
        c.translate(hub[0], hub[1]);
        c.rotate(a);
        c.beginPath();
        c.moveTo(0, 0);
        c.quadraticCurveTo(0.45, -0.25, 1.05, 0);
        c.quadraticCurveTo(0.45, 0.06, 0, 0);
        c.fillStyle = K;
        c.fill();
        c.restore();
      }
      towerBase(c, hub[0], 2.7, 1);
    },
  },
  /** P00144 moulin : corps joint au sommet (0,75 mm à la base), ailes de 1,3 mm en croix. */
  windmill: {
    w: 1.2,
    h: 2.4,
    anchor: [0.6, 2.1],
    draw: (c) => {
      const top: [number, number] = [0.6, 0.6];
      seg(c, 0.225, 2.05, top[0], top[1], K, 0.15);
      seg(c, 0.975, 2.05, top[0], top[1], K, 0.15);
      const a = (42 * Math.PI) / 180;
      const dx = 0.65 * Math.sin(a);
      const dy = 0.65 * Math.cos(a);
      seg(c, top[0] - dx, top[1] - dy, top[0] + dx, top[1] + dy, K, 0.15);
      seg(c, top[0] + dx, top[1] - dy, top[0] - dx, top[1] + dy, K, 0.15);
      towerBase(c, 0.6, 2.1, 1.2);
    },
  },
  /** P00135 phare : fût plein effilé, carré blanc de 0,3 mm, quatre rayons de 0,9 mm. */
  lighthouse: {
    w: 2.65,
    h: 3.1,
    anchor: [1.325, 2.8],
    draw: (c) => {
      const m = 1.325;
      c.beginPath();
      c.moveTo(m - 0.275, 0.4);
      c.lineTo(m + 0.275, 0.4);
      c.lineTo(m + 0.375, 2.6);
      c.lineTo(m - 0.375, 2.6);
      c.closePath();
      c.fillStyle = K;
      c.fill();
      c.fillStyle = WHITE;
      c.fillRect(m - 0.15, 0.5, 0.3, 0.3);
      for (const deg of [30, 150, 210, 330]) {
        const a = (-deg * Math.PI) / 180;
        const r0 = 0.45;
        seg(c, m + Math.cos(a) * r0 + (Math.cos(a) > 0 ? 0.1 : -0.1), 0.85 + Math.sin(a) * r0, m + Math.cos(a) * (r0 + 0.9) + (Math.cos(a) > 0 ? 0.1 : -0.1), 0.85 + Math.sin(a) * (r0 + 0.9), K, 0.2);
      }
      towerBase(c, m, 2.8, 1);
    },
  },
  /** P00025 balise d'aérodrome (bleu 072) : étoile, point blanc au centre. */
  aeroBeacon: {
    w: 1.8,
    h: 1.75,
    anchor: [0.9, 0.95],
    draw: (c) => {
      c.beginPath();
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 0.9 : 0.36;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const x = 0.9 + Math.cos(a) * r;
        const y = 0.95 + Math.sin(a) * r;
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      }
      c.closePath();
      c.fillStyle = B072;
      c.fill();
      circle(c, 0.9, 0.95, 0.12, WHITE);
    },
  },
  /** Feu, balise, amer (absent du catalogue DTM50 : symbole maison, triangle noir). */
  beacon: {
    w: 1.2,
    h: 1.1,
    anchor: [0.6, 0.55],
    draw: (c) => {
      c.beginPath();
      c.moveTo(0.6, 0.02);
      c.lineTo(1.18, 1.05);
      c.lineTo(0.02, 1.05);
      c.closePath();
      c.fillStyle = K;
      c.fill();
    },
  },
  /** P00284 abri : carré ouvert de 0,6 mm. */
  hut: {
    w: 0.7,
    h: 0.7,
    anchor: [0.35, 0.35],
    draw: (c) => {
      c.strokeStyle = K;
      c.lineWidth = 0.1;
      c.strokeRect(0.05, 0.05, 0.6, 0.6);
    },
  },
  /** P00040 puits de permanence inconnue (PO_1592) : cercle ouvert cyan de 1 mm, trait de 0,15 mm. */
  well: { w: 1, h: 1, anchor: [0.5, 0.5], draw: (c) => circle(c, 0.5, 0.5, 0.425, undefined, C, 0.15) },
  /** P00007 citerne : carré plein cyan de 0,8 mm. */
  cistern: { w: 0.8, h: 0.8, anchor: [0.4, 0.4], draw: (c) => ((c.fillStyle = C), c.fillRect(0, 0, 0.8, 0.8)) },
  /** P00026 source permanente (PO_7077) : rond plein cyan de 0,8 mm et queue ondulée (2,7 mm). */
  pool: {
    w: 1,
    h: 2.7,
    anchor: [0.5, 0.4],
    draw: (c) => {
      circle(c, 0.5, 0.4, 0.4, C);
      poolTail(c, 0.5, 0.75);
    },
  },
  /** P00032 source temporaire ou de permanence inconnue (PO_7080) : cercle ouvert de 1 mm (2,9 mm). */
  poolOpen: {
    w: 1,
    h: 2.9,
    anchor: [0.5, 0.5],
    draw: (c) => {
      circle(c, 0.5, 0.5, 0.425, undefined, C, 0.15);
      poolTail(c, 0.5, 0.95);
    },
  },
  /**
   * P00251 fontaine (PO_0976) : anneau cyan à fond blanc (§ 4.4.1) et point central. L'annexe H n'en
   * cote pas le dessin : proportions de l'image de l'annexe A, trait de 0,15 mm.
   */
  fountain: {
    w: 1.25,
    h: 1.25,
    anchor: [0.625, 0.625],
    draw: (c) => {
      circle(c, 0.625, 0.625, 0.55, WHITE, C, 0.15);
      circle(c, 0.625, 0.625, 0.15, C);
    },
  },
  /** P00261 petit plan d'eau (PO_1552) : cercle cyan de 1 mm, trait de 0,15 mm, fond cyan à 31 %. */
  pond: {
    w: 1,
    h: 1,
    anchor: [0.5, 0.5],
    draw: (c) => circle(c, 0.5, 0.5, 0.425, DTM50.cyan31, C, 0.15),
  },
  /** P00061 cascade (PO_1597) : trait cyan de 1,5 mm, épais de 0,2 mm. */
  waterfall: { w: 1.5, h: 0.2, anchor: [0.75, 0.1], draw: (c) => seg(c, 0, 0.1, 1.5, 0.1, C, 0.2) },
  /** P00028 perte : rond plein cyan de 1,5 mm, cercle blanc de 0,5 mm décalé de 0,35 mm. */
  sink: {
    w: 1.5,
    h: 1.5,
    anchor: [0.75, 0.75],
    draw: (c) => {
      circle(c, 0.75, 0.75, 0.75, C);
      circle(c, 1.1, 0.75, 0.25, WHITE);
    },
  },
  /** P00009 puits (autre que d'eau) : cercle ouvert de 1 mm. */
  nonWaterWell: {
    w: 1.15,
    h: 1.15,
    anchor: [0.575, 0.575],
    draw: (c) => circle(c, 0.575, 0.575, 0.5, undefined, K, 0.15),
  },
  /** P00012 hôpital : rond plein de 1,75 mm, croix blanche de 1,25 mm. */
  hospital: {
    w: 1.75,
    h: 1.75,
    anchor: [0.875, 0.875],
    draw: (c) => {
      circle(c, 0.875, 0.875, 0.875, K);
      c.fillStyle = WHITE;
      c.fillRect(0.75, 0.25, 0.25, 1.25);
      c.fillRect(0.25, 0.75, 1.25, 0.25);
    },
  },
  /** P00132 poste de contrôle, péage : cercle de 1,75 mm, deux traits espacés de 0,2 mm. */
  checkpoint: {
    w: 1.75,
    h: 1.75,
    anchor: [0.875, 0.875],
    draw: (c) => {
      circle(c, 0.875, 0.875, 0.8, undefined, K, 0.15);
      const half = Math.sqrt(0.8 ** 2 - 0.18 ** 2);
      seg(c, 0.875 - half, 0.875 - 0.175, 0.875 + half, 0.875 - 0.175, K, 0.15);
      seg(c, 0.875 - half, 0.875 + 0.175, 0.875 + half, 0.875 + 0.175, K, 0.15);
    },
  },
  /** Barrière (symbole maison). */
  gate: { w: 1.3, h: 0.3, anchor: [0.65, 0.15], draw: (c) => ((c.fillStyle = K), c.fillRect(0, 0, 1.3, 0.3)) },
  /** P00138 poste électrique : éclair, carré de 1 mm rempli de bleu 072 à 42 %. */
  substation: {
    w: 1,
    h: 2.55,
    anchor: [0.5, 1.27],
    draw: (c) => {
      poly(c, [[0.62, 0.05], [0.15, 0.78], [0.72, 0.78], [0.3, 1.5]], K, 0.15);
      c.fillStyle = DTM50.blue072_42;
      c.fillRect(0.075, 1.625, 0.85, 0.85);
      c.strokeStyle = K;
      c.lineWidth = 0.15;
      c.strokeRect(0.075, 1.625, 0.85, 0.85);
    },
  },
  /** P00001 mine, carrière : marteaux croisés (manches de 0,25 mm). */
  mine: {
    w: 1.9,
    h: 1.9,
    anchor: [0.95, 0.95],
    draw: (c) => {
      seg(c, 0.25, 1.65, 1.45, 0.45, K, 0.25);
      seg(c, 1.65, 1.65, 0.45, 0.45, K, 0.25);
      // Tête de marteau (rayon 0,65 mm) et fer de pic (rayons 1,0 et 0,75 mm).
      c.save();
      c.translate(0.45, 0.45);
      c.rotate(-Math.PI / 4);
      c.fillStyle = K;
      c.fillRect(-0.4, -0.18, 0.8, 0.36);
      c.restore();
      c.beginPath();
      c.arc(1.05, 0.85, 0.75, -Math.PI * 0.95, -Math.PI * 0.05);
      c.arc(1.05, 0.95, 0.55, -Math.PI * 0.1, -Math.PI * 0.9, true);
      c.closePath();
      c.fillStyle = K;
      c.fill();
    },
  },
  /** P00105 écluse, passerelle : « V » de 0,8 mm à 90°. */
  lock: {
    w: 1.2,
    h: 0.7,
    anchor: [0.6, 0.6],
    draw: (c) => poly(c, [[0.04, 0.05], [0.6, 0.6], [1.16, 0.05]], K, 0.15),
  },
  /** P00183 grotte : tige de 1,5 mm et embouchure à 90°. */
  cave: {
    w: 2.2,
    h: 1.34,
    anchor: [1.1, 0.67],
    draw: (c) => {
      seg(c, 0, 0.67, 1.6, 0.67, K, 0.2);
      poly(c, [[2.15, 0.1], [1.6, 0.67], [2.15, 1.24]], K, 0.2);
    },
  },
  /** P00029 col : deux croissants de 4,2 mm (arcs de 3,5 et 5 mm de rayon). */
  pass: {
    w: 2.82,
    h: 4.2,
    anchor: [1.41, 2.1],
    draw: (c) => {
      for (const side of [-1, 1]) {
        const x0 = side < 0 ? 0 : 2.82;
        const s1 = 0.71 * -side;
        const s2 = 0.47 * -side;
        c.beginPath();
        c.moveTo(x0, 0);
        c.quadraticCurveTo(x0 + 2 * s1, 2.1, x0, 4.2);
        c.quadraticCurveTo(x0 + 2 * s2, 2.1, x0, 0);
        c.fillStyle = K;
        c.fill();
      }
    },
  },
  /** P00136 monument : cercle de 1,5 mm, triangle plein de 1,2 mm. */
  monument: {
    w: 1.5,
    h: 1.5,
    anchor: [0.75, 0.75],
    draw: (c) => {
      circle(c, 0.75, 0.75, 0.7, undefined, K, 0.1);
      c.beginPath();
      c.moveTo(0.75, 0.15);
      c.lineTo(1.35, 1.19);
      c.lineTo(0.15, 1.19);
      c.closePath();
      c.fillStyle = K;
      c.fill();
    },
  },
  /** P00010 objet localisé : cercle ouvert de 1,25 mm (trait 0,15 mm), point plein de 0,3 mm. */
  located: {
    w: 1.25,
    h: 1.25,
    anchor: [0.625, 0.625],
    draw: (c) => {
      circle(c, 0.625, 0.625, 0.55, undefined, K, 0.15);
      circle(c, 0.625, 0.625, 0.15, K);
    },
  },
  /**
   * P00165 station-service : « Y » de 1,1 mm de large (branches à 60°, tige de 0,78 mm, traits de
   * 0,15 mm) sur un carré plein de 0,5 mm ; hauteur totale 2,1 mm, origine au centre du carré.
   */
  fuelStation: {
    w: 1.1,
    h: 2.1,
    anchor: [0.55, 1.85],
    draw: (c) => {
      // Triangle ouvert de 1,1 mm de large, pointe en bas à 1,6 - 0,78 = 0,82 mm du haut.
      const top = 0.075;
      const apex = 0.82;
      poly(c, [[0.075, top], [1.025, top], [0.55, apex]], K, 0.15, true);
      seg(c, 0.55, apex, 0.55, 1.6, K, 0.15);
      c.fillStyle = K;
      c.fillRect(0.3, 1.6, 0.5, 0.5);
    },
  },
  /** P00005 camping : tente, deux traits de 2 mm à 45° l'un de l'autre (0,15 mm), origine au centre. */
  tent: {
    w: 1.7,
    h: 2.0,
    anchor: [0.85, 1.0],
    draw: (c) => {
      const dx = 2 * Math.sin(Math.PI / 8);
      const dy = 2 * Math.cos(Math.PI / 8);
      poly(c, [[0.85 - dx, 0.07 + dy], [0.85, 0.07], [0.85 + dx, 0.07 + dy]], K, 0.15, false);
    },
  },
  /**
   * P00108 bâtiment fortifié : carré ouvert de 0,8 mm (trait 0,1 mm), un trait de 0,5 mm en
   * diagonale vers l'extérieur à chaque coin (135° avec les côtés) ; 1,5 × 1,5 mm.
   */
  fortified: {
    w: 1.6,
    h: 1.6,
    anchor: [0.8, 0.8],
    draw: (c) => {
      poly(c, [[0.4, 0.4], [1.2, 0.4], [1.2, 1.2], [0.4, 1.2]], K, 0.1, true);
      const d = 0.5 / Math.SQRT2;
      seg(c, 0.4, 0.4, 0.4 - d, 0.4 - d, K, 0.1);
      seg(c, 1.2, 0.4, 1.2 + d, 0.4 - d, K, 0.1);
      seg(c, 1.2, 1.2, 1.2 + d, 1.2 + d, K, 0.1);
      seg(c, 0.4, 1.2, 0.4 - d, 1.2 + d, K, 0.1);
    },
  },
  /**
   * P00271 tombeau (religion non précisée) : socle de 2 mm et arche, moitié haute d'une ellipse
   * de 1,0 × 1,1 mm, traits de 0,25 mm ; 2 × 1,5 mm, origine au centre.
   */
  tomb: {
    w: 2.0,
    h: 1.5,
    anchor: [1.0, 0.75],
    draw: (c) => {
      const lw = 0.25;
      c.fillStyle = K;
      c.fillRect(0, 1.5 - lw, 2.0, lw);
      // Arche : demi-ellipse (axe au centre du trait) prolongée par deux pieds jusqu'au socle.
      const rx = (1.0 - lw) / 2;
      const ry = (1.1 - lw) / 2;
      const cy = lw / 2 + ry;
      c.beginPath();
      c.moveTo(1.0 - rx, 1.5 - lw);
      c.lineTo(1.0 - rx, cy);
      c.ellipse(1.0, cy, rx, ry, 0, Math.PI, 0);
      c.lineTo(1.0 + rx, 1.5 - lw);
      c.strokeStyle = K;
      c.lineWidth = lw;
      c.stroke();
    },
  },
  /** P00254 cimetière musulman : croissant de 1,3 mm ouvert vers le haut sur une hampe, 1,3 × 2 mm, traits de 0,25 mm. */
  cemeteryCrescent: {
    w: 1.3,
    h: 2,
    anchor: [0.65, 1],
    draw: (c) => {
      c.fillStyle = K;
      c.beginPath();
      c.arc(0.65, 0, 0.65, 0, Math.PI);
      c.arc(0.65, 0, 0.4, Math.PI, 0, true);
      c.closePath();
      c.fill();
      c.fillRect(0.525, 0.6, 0.25, 1.4);
    },
  },
  /** P00255 cimetière juif : « T » de 1,4 × 2 mm, traits de 0,25 mm. */
  cemeteryT: {
    w: 1.4,
    h: 2,
    anchor: [0.7, 1],
    draw: (c) => {
      c.fillStyle = K;
      c.fillRect(0, 0, 1.4, 0.25);
      c.fillRect(0.575, 0.25, 0.25, 1.75);
    },
  },
  /** P00103 duc-d'albe, pieu : cercle ouvert de 0,8 mm, trait de 0,15 mm. */
  dolphin: { w: 0.8, h: 0.8, anchor: [0.4, 0.4], draw: (c) => circle(c, 0.4, 0.4, 0.325, undefined, K, 0.15) },
  /** P00163 plate-forme en mer : carré ouvert de 1,2 mm (trait 0,1 mm), point central de 0,2 mm. */
  offshore: {
    w: 1.2,
    h: 1.2,
    anchor: [0.6, 0.6],
    draw: (c) => {
      c.strokeStyle = K;
      c.lineWidth = 0.1;
      c.strokeRect(0.05, 0.05, 1.1, 1.1);
      circle(c, 0.6, 0.6, 0.1, K);
    },
  },
  /** P00095 roche dangereuse : trois traits de 1,5 mm à 60°, trait de 0,1 mm (noir). */
  hazardousRock: {
    w: 1.6,
    h: 1.5,
    anchor: [0.8, 0.75],
    draw: (c) => {
      for (const deg of [0, 60, 120]) {
        const dx = 0.75 * Math.cos((deg * Math.PI) / 180);
        const dy = 0.75 * Math.sin((deg * Math.PI) / 180);
        seg(c, 0.8 - dx, 0.75 - dy, 0.8 + dx, 0.75 + dy, K, 0.1);
      }
    },
  },
  /**
   * P00206 épave : coque triangulaire, mât de 1 mm perpendiculaire au pont, cercle ouvert de 0,2 mm
   * (origine) ; 3,408 × 1,912 mm, traits de 0,2 mm.
   */
  wreck: {
    w: 3.408,
    h: 1.912,
    anchor: [1.308, 1.612],
    draw: (c) => {
      const base = 1.712;
      c.fillStyle = K;
      c.beginPath();
      c.moveTo(0, base - 1.25);
      c.lineTo(3.408, base);
      c.lineTo(3.408 - 2.6, base);
      c.closePath();
      c.fill();
      c.fillRect(3.408 - 3.15, base - 0.2, 1.1, 0.2);
      // Mât : à 20° de la verticale, d'une longueur de 1 mm au-dessus du pont.
      const a = (20 * Math.PI) / 180;
      const foot: [number, number] = [1.45, base - 1.25 + 1.45 * Math.tan(a)];
      seg(c, foot[0], foot[1], foot[0] + Math.sin(a), foot[1] - Math.cos(a), K, 0.2);
      circle(c, 1.308, 1.612, 0.3, K);
      circle(c, 1.308, 1.612, 0.1, WHITE);
    },
  },
  /**
   * P00266 mouillage : ancre cyan de 2,05 × 2,8 mm. L'annexe H ne la cote pas : proportions
   * relevées sur l'échantillon de l'annexe A et la légende type du catalogue d'annotation.
   */
  anchorage: {
    w: 2.06,
    h: 2.8,
    anchor: [1.03, 1.4],
    draw: (c) => {
      const m = 1.03;
      circle(c, m, 0.34, 0.34, C);
      circle(c, m, 0.34, 0.14, WHITE);
      seg(c, m, 0.66, m, 2.7, C, 0.2);
      seg(c, m - 0.5, 1.1, m + 0.5, 1.1, C, 0.2);
      c.beginPath();
      c.arc(m, 1.72, 0.97, (28 * Math.PI) / 180, (152 * Math.PI) / 180);
      c.strokeStyle = C;
      c.lineWidth = 0.2;
      c.stroke();
      for (const d of [-1, 1]) {
        c.beginPath();
        c.moveTo(m + d * 1.03, 2.08);
        c.lineTo(m + d * 0.92, 2.6);
        c.lineTo(m + d * 0.56, 2.24);
        c.closePath();
        c.fillStyle = C;
        c.fill();
      }
    },
  },
  /** P00253 croix de cimetière : 1,1 × 2 mm, traits de 0,25 mm. */
  cemeteryCross: {
    w: 1.1,
    h: 2,
    anchor: [0.55, 1],
    draw: (c) => {
      c.fillStyle = K;
      c.fillRect(0.425, 0, 0.25, 2);
      c.fillRect(0, 0.5, 1.1, 0.25);
    },
  },
} satisfies Record<string, PictoDef>;

export type PictoName = keyof typeof PICTOS;

const pictoCache = new Map<string, { canvas: HTMLCanvasElement; anchor: [number, number] }>();

/**
 * Pictogramme rastérisé : canevas en pixels physiques (à afficher avec `scale = 1 / pixelRatio`)
 * et point d'ancrage en fractions de la taille.
 */
export function getPicto(name: PictoName, pixelRatio: number, k = 1): { canvas: HTMLCanvasElement; anchor: [number, number] } {
  return rasterize(name, PICTOS[name], pixelRatio, k);
}

/** Pictogramme `def` en canevas, à la résolution du rendu ; `id` l'identifie dans le cache. */
function rasterize(id: string, def: PictoDef, pixelRatio: number, k: number): { canvas: HTMLCanvasElement; anchor: [number, number] } {
  const key = `${id}|${pixelRatio.toFixed(3)}|${k.toFixed(2)}`;
  const cached = pictoCache.get(key);
  if (cached) return cached;
  const scale = PX_PER_MM * pixelRatio * k;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.ceil(def.w * scale));
  canvas.height = Math.max(2, Math.ceil(def.h * scale));
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.scale(canvas.width / def.w, canvas.height / def.h);
    def.draw(ctx);
  }
  pictoSources.set(canvas, { w: def.w, h: def.h, draw: def.draw });
  const entry = { canvas, anchor: [def.anchor[0] / def.w, def.anchor[1] / def.h] as [number, number] };
  pictoCache.set(key, entry);
  return entry;
}

export type RouteMarkerKind = 'motorway' | 'national' | 'local';

/**
 * Cartouche de numéro de route, fond papier et trait noir de 0,1 mm : rectangle de 4,5 × 2,25 mm
 * pour l'autoroute (P00158), le même aux angles arrondis à 0,7 mm pour la nationale (P00268),
 * cercle de 3,8 mm pour la départementale (P00160). Le symbole s'élargit dans l'axe horizontal
 * si le numéro, large de `textMm`, n'y tient pas (LPO_011).
 */
export function routeMarkerShape(kind: RouteMarkerKind, textMm: number): PictoDef {
  const lw = 0.1;
  const paint = (c: Ctx) => {
    c.fillStyle = WHITE;
    c.fill();
    c.strokeStyle = K;
    c.lineWidth = lw;
    c.lineJoin = 'miter';
    c.stroke();
  };
  if (kind === 'local') {
    const h = 3.8;
    const ry = (h - lw) / 2;
    // Corde de l'ellipse à la hauteur des chiffres (1,5 mm de haut), avec 0,15 mm de marge.
    const chord = Math.sqrt(1 - (0.75 / ry) ** 2);
    const w = Math.max(h, Math.ceil((((textMm + 0.3) / chord + lw) * 10)) / 10);
    return {
      w,
      h,
      anchor: [w / 2, h / 2],
      draw: (c) => {
        c.beginPath();
        c.ellipse(w / 2, h / 2, (w - lw) / 2, ry, 0, 0, Math.PI * 2);
        c.closePath();
        paint(c);
      },
    };
  }
  const h = 2.25;
  const w = Math.max(4.5, Math.ceil((textMm + 0.8) * 10) / 10);
  const r = kind === 'national' ? 0.7 : 0;
  return {
    w,
    h,
    anchor: [w / 2, h / 2],
    draw: (c) => {
      const [x0, y0, x1, y1] = [lw / 2, lw / 2, w - lw / 2, h - lw / 2];
      c.beginPath();
      if (r) {
        c.moveTo(x0 + r, y0);
        c.arc(x1 - r, y0 + r, r, -Math.PI / 2, 0);
        c.arc(x1 - r, y1 - r, r, 0, Math.PI / 2);
        c.arc(x0 + r, y1 - r, r, Math.PI / 2, Math.PI);
        c.arc(x0 + r, y0 + r, r, Math.PI, Math.PI * 1.5);
      } else {
        c.rect(x0, y0, x1 - x0, y1 - y0);
      }
      c.closePath();
      paint(c);
    },
  };
}

/** Cartouche de numéro de route prêt à dessiner (voir `routeMarkerShape`). */
export function getRouteMarker(kind: RouteMarkerKind, textMm: number, pixelRatio: number, k = 1) {
  const def = routeMarkerShape(kind, textMm);
  return rasterize(`route-${kind}-${def.w}`, def, pixelRatio, k);
}
