import type { ScreenBox } from './paper-math.ts';

/**
 * Dessine l'aperçu de la feuille complète autour du cadre utile (`box`) : masque semi-opaque
 * extérieur, marges blanches portant l'habillage, réticule de la loupe 1:1 et hirondelles de coupe.
 */
export function drawSheetMaskAndFrame(
  ctx: CanvasRenderingContext2D,
  viewportW: number,
  viewportH: number,
  box: ScreenBox,
  options: {
    marginPx: number;
    /** Marges asymétriques de la feuille militaire ; à défaut, `marginPx` sur les 4 côtés. */
    marginsPx?: { top: number; right: number; bottom: number; left: number };
    extentLocked: boolean;
    loupeScreenBox: ScreenBox | null;
  },
): void {
  const m = Math.max(2, options.marginPx);
  const mg = options.marginsPx ?? { top: m, right: m, bottom: m, left: m };
  const paperLeft = box.left - Math.max(2, mg.left);
  const paperTop = box.top - Math.max(2, mg.top);
  const paperW = box.width + Math.max(2, mg.left) + Math.max(2, mg.right);
  const paperH = box.height + Math.max(2, mg.top) + Math.max(2, mg.bottom);
  const paperRight = paperLeft + paperW;
  const paperBottom = paperTop + paperH;

  // 1. Masque sombre extérieur à la feuille complète
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, viewportW, viewportH);
  ctx.rect(paperLeft, paperTop, paperW, paperH);
  ctx.fillStyle = options.extentLocked
    ? 'rgba(14, 18, 36, 0.58)'
    : 'rgba(18, 22, 38, 0.52)';
  ctx.fill('evenodd');

  // 2. Marges blanches de la feuille (WYSIWYG fidèle avec la feuille PDF)
  ctx.beginPath();
  ctx.rect(paperLeft, paperTop, paperW, paperH);
  ctx.rect(box.left, box.top, box.width, box.height);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.fill('evenodd');

  // Ombre légère / contour externe de la feuille de papier
  ctx.strokeStyle = options.extentLocked ? '#b42318' : 'rgba(22, 22, 22, 0.45)';
  ctx.lineWidth = options.extentLocked ? 1.6 : 1;
  if (options.extentLocked) {
    ctx.setLineDash([6, 4]);
  }
  ctx.strokeRect(paperLeft, paperTop, paperW, paperH);
  ctx.setLineDash([]);
  ctx.restore();

  // 3. Réticule discret de la zone 5x5 cm observée par la loupe 1:1 (clippé au cadre utile)
  if (options.loupeScreenBox && options.loupeScreenBox.width >= 4) {
    const lb = options.loupeScreenBox;
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.left, box.top, box.width, box.height);
    ctx.clip();

    ctx.strokeStyle = 'rgba(27, 73, 101, 0.65)';
    ctx.lineWidth = 1.15;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(lb.left, lb.top, lb.width, lb.height);
    ctx.setLineDash([]);

    const cLen = Math.min(6, lb.width * 0.25);
    if (cLen >= 2.5) {
      ctx.strokeStyle = '#1b4965';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(lb.left, lb.top + cLen);
      ctx.lineTo(lb.left, lb.top);
      ctx.lineTo(lb.left + cLen, lb.top);
      ctx.moveTo(lb.right - cLen, lb.top);
      ctx.lineTo(lb.right, lb.top);
      ctx.lineTo(lb.right, lb.top + cLen);
      ctx.moveTo(lb.right, lb.bottom - cLen);
      ctx.lineTo(lb.right, lb.bottom);
      ctx.lineTo(lb.right - cLen, lb.bottom);
      ctx.moveTo(lb.left + cLen, lb.bottom);
      ctx.lineTo(lb.left, lb.bottom);
      ctx.lineTo(lb.left, lb.bottom - cLen);
      ctx.stroke();
    }

    if (lb.width >= 30 && lb.height >= 24) {
      ctx.font = '700 8.5px Inter, sans-serif';
      const tagW = 20;
      const tagH = 11;
      const tx = lb.right - tagW;
      const ty = lb.bottom - tagH;
      ctx.fillStyle = 'rgba(27, 73, 101, 0.78)';
      ctx.fillRect(tx, ty, tagW, tagH);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('1:1', tx + tagW / 2, ty + tagH / 2 + 0.5);
    }

    ctx.restore();
  }

  // 4. Hirondelles de coupe (le filet du cadre utile est dessiné par l'habillage militaire)
  ctx.save();
  const cm = Math.max(1.5, m * 0.2);
  const cl = Math.max(3, m * 0.34);
  ctx.strokeStyle = 'rgba(110, 110, 125, 0.85)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  // HG
  ctx.moveTo(paperLeft + cm, paperTop + cm);
  ctx.lineTo(paperLeft + cm + cl, paperTop + cm);
  ctx.moveTo(paperLeft + cm, paperTop + cm);
  ctx.lineTo(paperLeft + cm, paperTop + cm + cl);
  // HD
  ctx.moveTo(paperRight - cm - cl, paperTop + cm);
  ctx.lineTo(paperRight - cm, paperTop + cm);
  ctx.moveTo(paperRight - cm, paperTop + cm);
  ctx.lineTo(paperRight - cm, paperTop + cm + cl);
  // BD
  ctx.moveTo(paperRight - cm - cl, paperBottom - cm);
  ctx.lineTo(paperRight - cm, paperBottom - cm);
  ctx.moveTo(paperRight - cm, paperBottom - cm - cl);
  ctx.lineTo(paperRight - cm, paperBottom - cm);
  // BG
  ctx.moveTo(paperLeft + cm, paperBottom - cm);
  ctx.lineTo(paperLeft + cm + cl, paperBottom - cm);
  ctx.moveTo(paperLeft + cm, paperBottom - cm - cl);
  ctx.lineTo(paperLeft + cm, paperBottom - cm);
  ctx.stroke();

  ctx.restore();
}
