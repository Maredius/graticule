import type Feature from 'ol/Feature.js';
import type { Geometry } from 'ol/geom.js';
import Style from 'ol/style/Style.js';
import Stroke from 'ol/style/Stroke.js';
import Fill from 'ol/style/Fill.js';
import CircleStyle from 'ol/style/Circle.js';
import Text from 'ol/style/Text.js';
import type { FeatureStyleProps, LabelAnchor } from '../types.ts';

export const DEFAULT_STYLE_PROPS: FeatureStyleProps = {
  name: '',
  visible: true,
  zIndex: 1,
  rotation: 0,
  isFreeLabel: false,
  color: '#1b4965',
  opacity: 100,
  weight: 2.5,
  dash: 'solid',
  fillColor: '#1b4965',
  fillOpacity: 20,
  pointRadius: 7,
  labelText: '',
  labelFont: 'Inter',
  labelSize: 14,
  labelBold: false,
  labelItalic: false,
  labelColor: '#161616',
  labelHaloColor: '#ffffff',
  labelHaloWidth: 0,
  labelAnchor: 'center',
  labelOffsetX: 0,
  labelOffsetY: 0,
  labelBg: true,
  labelBgColor: '#ffffff',
  labelBgOpacity: 90,
  labelPadding: 4,
  labelStroke: true,
  labelStrokeColor: '#1b4965',
  labelStrokeWidth: 1,
  labelStrokeOpacity: 40,
};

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
 * Calcule la luminance relative WCAG 2.1 d'une couleur hexadécimale (0 = noir, 1 = blanc)
 * et retourne un fond de pastille garantissant un contraste >= 3:1 en thème clair comme en thème sombre.
 */
export function getContrastSafeSwatchBg(hexColor: string, isDarkTheme: boolean): string {
  const [r8, g8, b8] = hexToRgbTuple(hexColor);
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * toLinear(r8) + 0.7152 * toLinear(g8) + 0.0722 * toLinear(b8);

  if (!isDarkTheme && lum > 0.65) {
    return '#24242c';
  }
  if (isDarkTheme && lum < 0.18) {
    return '#f0f0f8';
  }
  return 'var(--bg-subtle)';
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

const VALID_ANCHORS: ReadonlySet<string> = new Set(['center', 'top', 'bottom', 'left', 'right']);

export function extractStyleProps(feature: Feature<Geometry>): FeatureStyleProps {
  const p = feature.getProperties();
  const rawAnchor = typeof p.labelAnchor === 'string' && VALID_ANCHORS.has(p.labelAnchor)
    ? (p.labelAnchor as LabelAnchor)
    : DEFAULT_STYLE_PROPS.labelAnchor;

  return {
    name: typeof p.name === 'string' ? p.name : DEFAULT_STYLE_PROPS.name,
    visible: p.visible !== undefined ? Boolean(p.visible) : true,
    zIndex: p.zIndex !== undefined && Number.isFinite(Number(p.zIndex)) ? Number(p.zIndex) : DEFAULT_STYLE_PROPS.zIndex,
    rotation: p.rotation !== undefined && Number.isFinite(Number(p.rotation)) ? Number(p.rotation) : 0,
    isFreeLabel: Boolean(p.isFreeLabel),
    color: p.color ?? DEFAULT_STYLE_PROPS.color,
    opacity: p.opacity !== undefined ? Number(p.opacity) : DEFAULT_STYLE_PROPS.opacity,
    weight: p.weight !== undefined ? Number(p.weight) : DEFAULT_STYLE_PROPS.weight,
    dash: p.dash ?? DEFAULT_STYLE_PROPS.dash,
    fillColor: p.fillColor ?? DEFAULT_STYLE_PROPS.fillColor,
    fillOpacity: p.fillOpacity !== undefined ? Number(p.fillOpacity) : DEFAULT_STYLE_PROPS.fillOpacity,
    pointRadius: p.pointRadius !== undefined ? Number(p.pointRadius) : DEFAULT_STYLE_PROPS.pointRadius,
    labelText: p.labelText ?? DEFAULT_STYLE_PROPS.labelText,
    labelFont: p.labelFont ?? DEFAULT_STYLE_PROPS.labelFont,
    labelSize: p.labelSize !== undefined ? Number(p.labelSize) : DEFAULT_STYLE_PROPS.labelSize,
    labelBold: Boolean(p.labelBold ?? DEFAULT_STYLE_PROPS.labelBold),
    labelItalic: Boolean(p.labelItalic ?? DEFAULT_STYLE_PROPS.labelItalic),
    labelColor: p.labelColor ?? DEFAULT_STYLE_PROPS.labelColor,
    labelHaloColor: p.labelHaloColor ?? DEFAULT_STYLE_PROPS.labelHaloColor,
    labelHaloWidth: p.labelHaloWidth !== undefined ? Number(p.labelHaloWidth) : DEFAULT_STYLE_PROPS.labelHaloWidth,
    labelAnchor: rawAnchor,
    labelOffsetX: p.labelOffsetX !== undefined && Number.isFinite(Number(p.labelOffsetX)) ? Number(p.labelOffsetX) : 0,
    labelOffsetY: p.labelOffsetY !== undefined && Number.isFinite(Number(p.labelOffsetY)) ? Number(p.labelOffsetY) : 0,
    labelBg: p.labelBg !== undefined ? Boolean(p.labelBg) : DEFAULT_STYLE_PROPS.labelBg,
    labelBgColor: p.labelBgColor ?? DEFAULT_STYLE_PROPS.labelBgColor,
    labelBgOpacity: p.labelBgOpacity !== undefined ? Number(p.labelBgOpacity) : DEFAULT_STYLE_PROPS.labelBgOpacity,
    labelPadding: p.labelPadding !== undefined ? Number(p.labelPadding) : DEFAULT_STYLE_PROPS.labelPadding,
    labelStroke: p.labelStroke !== undefined ? Boolean(p.labelStroke) : DEFAULT_STYLE_PROPS.labelStroke,
    labelStrokeColor: p.labelStrokeColor ?? DEFAULT_STYLE_PROPS.labelStrokeColor,
    labelStrokeWidth: p.labelStrokeWidth !== undefined ? Number(p.labelStrokeWidth) : DEFAULT_STYLE_PROPS.labelStrokeWidth,
    labelStrokeOpacity: p.labelStrokeOpacity !== undefined ? Number(p.labelStrokeOpacity) : DEFAULT_STYLE_PROPS.labelStrokeOpacity,
  };
}

export function getDashPattern(dash: string, weight: number): number[] | undefined {
  const w = Math.max(1, weight);
  if (dash === 'dash') return [w * 4, w * 2.5];
  if (dash === 'dot') return [w * 1.2, w * 2.2];
  return undefined;
}

export function computeLabelPlacementOffsets(
  props: FeatureStyleProps,
  isPoint: boolean,
  scaleFactor = 1,
): {
  offsetX: number;
  offsetY: number;
  textAlign: CanvasTextAlign;
} {
  const rawPad = Math.max(0, props.labelPadding);
  const pointBaseV = isPoint && !props.isFreeLabel
    ? props.pointRadius + props.labelSize * 0.8 + rawPad + 6
    : props.labelSize * 0.85 + rawPad + 6;
  const pointBaseH = isPoint && !props.isFreeLabel
    ? props.pointRadius + rawPad + 8
    : rawPad + 10;

  let baseX = 0;
  let baseY = 0;
  let textAlign: CanvasTextAlign = 'center';

  switch (props.labelAnchor) {
    case 'top':
      baseY = -pointBaseV;
      textAlign = 'center';
      break;
    case 'bottom':
      baseY = pointBaseV;
      textAlign = 'center';
      break;
    case 'left':
      baseX = -pointBaseH;
      textAlign = 'right';
      break;
    case 'right':
      baseX = pointBaseH;
      textAlign = 'left';
      break;
    case 'center':
    default:
      if (isPoint && !props.isFreeLabel) {
        baseY = -pointBaseV;
      }
      textAlign = 'center';
      break;
  }

  return {
    offsetX: (baseX + props.labelOffsetX) * scaleFactor,
    offsetY: (baseY + props.labelOffsetY) * scaleFactor,
    textAlign,
  };
}

function buildTextStyle(
  props: FeatureStyleProps,
  isPoint: boolean,
  scaleFactor = 1,
): Text | undefined {
  const effectiveText = props.isFreeLabel
    ? (props.labelText.trim() || props.name.trim() || 'Étiquette')
    : props.labelText;

  if (!effectiveText || !effectiveText.trim()) return undefined;

  const fontWeight = props.labelBold ? '700 ' : '400 ';
  const fontStyle = props.labelItalic ? 'italic ' : '';
  const fontFamily = props.labelFont === 'Inter'
    ? 'Inter, system-ui, -apple-system, sans-serif'
    : `"${props.labelFont}", sans-serif`;

  const rawPad = Math.max(0, props.labelPadding);
  const pad = rawPad * scaleFactor;
  const padX = (rawPad + 2) * scaleFactor;
  const fontSizePx = Math.round(props.labelSize * scaleFactor * 100) / 100;

  const bgFill = props.labelBg
    ? new Fill({ color: hexToRgba(props.labelBgColor, props.labelBgOpacity) })
    : undefined;
  const bgStroke = props.labelStroke && props.labelStrokeWidth > 0
    ? new Stroke({
        color: hexToRgba(props.labelStrokeColor, props.labelStrokeOpacity),
        width: props.labelStrokeWidth * scaleFactor,
      })
    : undefined;

  const haloStroke = props.labelHaloWidth > 0
    ? new Stroke({
        color: props.labelHaloColor,
        width: props.labelHaloWidth * scaleFactor,
        lineJoin: 'round',
        lineCap: 'round',
      })
    : undefined;

  const { offsetX, offsetY, textAlign } = computeLabelPlacementOffsets(props, isPoint, scaleFactor);
  const rotationRad =
    props.isFreeLabel || isPoint ? (props.rotation * Math.PI) / 180 : 0;

  return new Text({
    text: effectiveText,
    font: `${fontStyle}${fontWeight}${fontSizePx}px ${fontFamily}`,
    fill: new Fill({ color: props.labelColor }),
    stroke: haloStroke,
    backgroundFill: bgFill,
    backgroundStroke: bgStroke,
    padding: props.labelBg || props.labelStroke ? [pad, padX, pad, padX] : [0, 0, 0, 0],
    offsetX,
    offsetY,
    rotation: rotationRad,
    overflow: true,
    textAlign,
    textBaseline: 'middle',
  });
}

export function getFeatureStyle(
  feature: Feature<Geometry>,
  scaleFactor = 1,
): Style | Style[] {
  const props = extractStyleProps(feature);
  if (!props.visible) {
    return [];
  }

  const baseZ = Math.round(props.zIndex * 10);

  // Étiquette libre autonome : aucun marqueur géométrique visible, uniquement le texte (+ cible invisible au clic)
  if (props.isFreeLabel) {
    return new Style({
      zIndex: baseZ,
      image: new CircleStyle({
        radius: 10 * scaleFactor,
        fill: new Fill({ color: 'rgba(0, 0, 0, 0.004)' }),
      }),
      text: buildTextStyle(props, true, scaleFactor),
    });
  }

  const geomType = feature.getGeometry()?.getType();
  const isPoint = geomType === 'Point';
  const strokeRgba = hexToRgba(props.color, props.opacity);
  const fillRgba = hexToRgba(props.fillColor, props.fillOpacity);
  const scaledWeight = props.weight * scaleFactor;
  const lineDash = getDashPattern(props.dash, scaledWeight);

  return new Style({
    zIndex: baseZ,
    stroke: props.weight > 0
      ? new Stroke({
          color: strokeRgba,
          width: scaledWeight,
          lineDash,
        })
      : undefined,
    fill: new Fill({
      color: fillRgba,
    }),
    image: new CircleStyle({
      radius: Math.max(2, props.pointRadius) * scaleFactor,
      fill: new Fill({ color: hexToRgba(props.fillColor, props.fillOpacity) }),
      stroke: props.weight > 0
        ? new Stroke({ color: strokeRgba, width: scaledWeight })
        : undefined,
    }),
    text: buildTextStyle(props, isPoint, scaleFactor),
  });
}

// Les entités sélectionnées conservent leur style d'origine : ce sont les poignées
// (sommets, translation, rotation) du gizmo qui signalent la sélection.
export function getSelectedFeatureStyle(
  feature: Feature<Geometry>,
  scaleFactor = 1,
): Style | Style[] {
  return getFeatureStyle(feature, scaleFactor);
}
