/** Conversions de couleurs et tracés Canvas partagés (carroyage, habillage, PDF). */

export function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = hex.trim();
  if (/^#([A-Fa-f0-9]{3}){1,2}$/.test(clean)) {
    let chars = clean.slice(1).split('');
    if (chars.length === 3) {
      chars = [chars[0], chars[0], chars[1], chars[1], chars[2], chars[2]];
    }
    const num = parseInt(chars.join(''), 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }
  return [27, 73, 101];
}

export function hexToRgba(hex: string, opacityPercent: number): string {
  const clamped = Math.max(0, Math.min(100, opacityPercent));
  const [r, g, b] = hexToRgbTuple(hex);
  return `rgba(${r}, ${g}, ${b}, ${(clamped / 100).toFixed(3)})`;
}

/**
 * Trace un rectangle arrondi dans le contexte Canvas 2D courant (mutualisé grille & habillage).
 */
export function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, rad);
  } else {
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }
}
