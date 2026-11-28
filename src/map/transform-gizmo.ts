import type OlMap from 'ol/Map.js';
import type MapBrowserEvent from 'ol/MapBrowserEvent.js';
import PointerInteraction from 'ol/interaction/Pointer.js';
import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import Feature from 'ol/Feature.js';
import type { Geometry } from 'ol/geom.js';
import Point from 'ol/geom/Point.js';
import LineString from 'ol/geom/LineString.js';
import Polygon from 'ol/geom/Polygon.js';
import Circle from 'ol/geom/Circle.js';
import { fromCircle } from 'ol/geom/Polygon.js';
import Style from 'ol/style/Style.js';
import Stroke from 'ol/style/Stroke.js';
import Fill from 'ol/style/Fill.js';
import CircleStyle from 'ol/style/Circle.js';
import Text from 'ol/style/Text.js';

import {
  getFeatureCentroid,
  normalizeAngleDegrees,
} from './geometry-utils.ts';

interface VertexHandleInfo {
  feature: Feature<Geometry>;
  ringIndex: number;
  vertexIndex: number;
  kind: 'vertex' | 'circle-radius';
  coord: [number, number];
}

interface MidpointHandleInfo {
  feature: Feature<Geometry>;
  ringIndex: number;
  insertAtIndex: number;
  coord: [number, number];
}

export interface TransformGizmoCallbacks {
  getSelectedFeatures: () => Feature<Geometry>[];
  getAllVisibleFeatures: () => Feature<Geometry>[];
  isTransformAllowed: () => boolean;
  isSnapEnabled: () => boolean;
  isFeatureHitAtPixel: (pixel: number[], target: Feature<Geometry>) => boolean;
  onSetNativeSnapSuspended: (suspended: boolean) => void;
  onSuppressSingleClick: () => void;
  onLiveTransform: (
    mode: 'translate' | 'rotate' | 'vertex' | 'circle-radius',
    angleDeg: number | null,
    pixel: number[],
  ) => void;
  onTransformEnd: () => void;
}

const SNAP_TOLERANCE_PX = 12;

export class TransformGizmoManager {
  private map: OlMap;
  private callbacks: TransformGizmoCallbacks;
  private gizmoSource: VectorSource<Feature<Geometry>>;
  public readonly gizmoLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  public readonly interaction: PointerInteraction;

  private currentCentroid: [number, number] | null = null;
  private currentRotHandle: [number, number] | null = null;
  private vertexHandles: VertexHandleInfo[] = [];
  private midpointHandles: MidpointHandleInfo[] = [];
  private snappedIndicator: [number, number] | null = null;
  private fixedBaseRadiusPx = 0;
  private groupRotationDeg = 0;
  private activeFeature: Feature<Geometry> | null = null;

  private dragMode: 'translate' | 'rotate' | 'vertex' | 'circle-radius' | 'alt-delete' | null = null;
  private activeRingIdx = 0;
  private activeVertexIdx = 0;
  private geomBeforeDrag: Geometry | null = null;
  private downPixel: [number, number] = [0, 0];
  private lastCoord: [number, number] = [0, 0];
  private pivotCentroid: [number, number] = [0, 0];
  private prevPointerAngleDeg = 0;
  private hasDragged = false;
  private didMutateOnDown = false;

  constructor(map: OlMap, callbacks: TransformGizmoCallbacks) {
    this.map = map;
    this.callbacks = callbacks;

    this.gizmoSource = new VectorSource<Feature<Geometry>>({ wrapX: false });
    this.gizmoLayer = new VectorLayer({
      source: this.gizmoSource,
      zIndex: 1_000_000,
      updateWhileAnimating: true,
      updateWhileInteracting: true,
      style: (feat) => this.styleGizmoPart(feat as Feature<Geometry>),
    });

    this.interaction = new PointerInteraction({
      handleDownEvent: (evt) => this.onDown(evt),
      handleDragEvent: (evt) => this.onDrag(evt),
      handleMoveEvent: (evt) => this.onMove(evt),
      handleUpEvent: (evt) => this.onUp(evt),
    });

    const bindResolutionRefresh = () => {
      this.map.getView().on('change:resolution', () => {
        this.refresh();
      });
    };
    bindResolutionRefresh();
    // Ré-accroche l'écouteur après une éventuelle reprojection de la vue (ex. fuseau UTM).
    this.map.on('change:view', bindResolutionRefresh);
  }

  public get isDragging(): boolean {
    return this.dragMode !== null;
  }

  /** Réinitialise l'orientation de la poignée de rotation lors d'un changement de sélection. */
  public resetGroupRotation(): void {
    this.groupRotationDeg = 0;
    this.fixedBaseRadiusPx = 0;
  }

  public getHandles(): {
    centroid: [number, number] | null;
    rotationHandle: [number, number] | null;
    vertices: Array<[number, number]>;
    midpoints: Array<[number, number]>;
  } {
    return {
      centroid: this.currentCentroid,
      rotationHandle: this.currentRotHandle,
      vertices: this.vertexHandles.map((v) => v.coord),
      midpoints: this.midpointHandles.map((m) => m.coord),
    };
  }

  public refresh(): void {
    this.gizmoSource.clear(true);
    this.currentCentroid = null;
    this.currentRotHandle = null;
    this.vertexHandles = [];
    this.midpointHandles = [];

    const feats = this.callbacks
      .getSelectedFeatures()
      .filter((f) => f.get('visible') !== false && f.getGeometry());
    if (feats.length === 0 || !this.callbacks.isTransformAllowed()) {
      return;
    }

    const isSingle = feats.length === 1;
    const singleFeat = isSingle ? feats[0] : null;
    const singleGeom = singleFeat?.getGeometry() ?? null;
    const isPointLike = isSingle && singleGeom instanceof Point;

    const res = this.map.getView().getResolution() ?? 1;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const feat of feats) {
      const ext = feat.getGeometry()!.getExtent();
      minX = Math.min(minX, ext[0]);
      minY = Math.min(minY, ext[1]);
      maxX = Math.max(maxX, ext[2]);
      maxY = Math.max(maxY, ext[3]);
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;

    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const centroid = this.computeGroupCentroid(feats, minX, minY, maxX, maxY);
    if (!centroid) return;

    const symbolHalfPx = isPointLike && singleFeat
      ? this.getPointSymbolHalfPx(singleFeat)
      : 0;

    let stemRadiusMap: number;
    if (this.dragMode === 'rotate' && this.fixedBaseRadiusPx > 0) {
      stemRadiusMap = this.fixedBaseRadiusPx * res;
    } else {
      let baseRadiusPx: number;
      if (isPointLike) {
        // La poignée reste au-dessus du pictogramme, reliée par une courte tige.
        baseRadiusPx = symbolHalfPx + 30;
      } else if (isSingle) {
        baseRadiusPx = Math.max(spanX, spanY) / 2 / res + 34;
      } else {
        // Groupe : la poignée doit sortir de l'emprise globale, quel que soit l'angle.
        const maxCornerDistMap = Math.max(
          Math.hypot(minX - centroid[0], minY - centroid[1]),
          Math.hypot(maxX - centroid[0], minY - centroid[1]),
          Math.hypot(maxX - centroid[0], maxY - centroid[1]),
          Math.hypot(minX - centroid[0], maxY - centroid[1]),
        );
        baseRadiusPx = maxCornerDistMap / res + 34;
      }
      stemRadiusMap = baseRadiusPx * res;
      this.fixedBaseRadiusPx = baseRadiusPx;
    }

    const rotDeg = singleFeat
      ? Number(singleFeat.get('rotation') ?? 0)
      : this.groupRotationDeg;
    const rotRad = (rotDeg * Math.PI) / 180;
    const ux = Math.sin(rotRad);
    const uy = Math.cos(rotRad);

    const rotHandleCoord: [number, number] = [
      centroid[0] + stemRadiusMap * ux,
      centroid[1] + stemRadiusMap * uy,
    ];

    this.currentCentroid = centroid;
    this.currentRotHandle = rotHandleCoord;

    const parts: Feature<Geometry>[] = [];

    // 1. Cadre englobant pointillé discret (emprise globale du groupe)
    if (spanX > 0 || spanY > 0) {
      const pad = 6 * res;
      const bx0 = minX - pad;
      const by0 = minY - pad;
      const bx1 = maxX + pad;
      const by1 = maxY + pad;
      const boxFeat = new Feature<Geometry>({
        geometry: new Polygon([
          [
            [bx0, by0],
            [bx1, by0],
            [bx1, by1],
            [bx0, by1],
            [bx0, by0],
          ],
        ]),
      });
      boxFeat.set('gizmoRole', 'bbox');
      parts.push(boxFeat);
    }

    // 2. Sommets et poignées médianes de toutes les entités sélectionnées
    for (const feat of feats) {
      const geom = feat.getGeometry();
      if (!geom) continue;

      if (geom instanceof LineString) {
        const coords = geom.getCoordinates();
        for (let i = 0; i < coords.length; i++) {
          const c: [number, number] = [coords[i][0], coords[i][1]];
          this.vertexHandles.push({
            feature: feat,
            ringIndex: 0,
            vertexIndex: i,
            kind: 'vertex',
            coord: c,
          });
          const vf = new Feature<Geometry>({ geometry: new Point(c) });
          vf.set('gizmoRole', 'vertex');
          parts.push(vf);
        }
        for (let i = 0; i < coords.length - 1; i++) {
          const mid: [number, number] = [
            (coords[i][0] + coords[i + 1][0]) / 2,
            (coords[i][1] + coords[i + 1][1]) / 2,
          ];
          this.midpointHandles.push({
            feature: feat,
            ringIndex: 0,
            insertAtIndex: i + 1,
            coord: mid,
          });
          const mf = new Feature<Geometry>({ geometry: new Point(mid) });
          mf.set('gizmoRole', 'midpoint');
          parts.push(mf);
        }
      } else if (geom instanceof Polygon) {
        const rings = geom.getCoordinates();
        for (let r = 0; r < rings.length; r++) {
          const ring = rings[r];
          if (!ring || ring.length < 4) continue;
          const uniqueCount = ring.length - 1;
          for (let i = 0; i < uniqueCount; i++) {
            const c: [number, number] = [ring[i][0], ring[i][1]];
            this.vertexHandles.push({
              feature: feat,
              ringIndex: r,
              vertexIndex: i,
              kind: 'vertex',
              coord: c,
            });
            const vf = new Feature<Geometry>({ geometry: new Point(c) });
            vf.set('gizmoRole', 'vertex');
            parts.push(vf);
          }
          for (let i = 0; i < uniqueCount; i++) {
            const next = ring[i + 1];
            const mid: [number, number] = [
              (ring[i][0] + next[0]) / 2,
              (ring[i][1] + next[1]) / 2,
            ];
            this.midpointHandles.push({
              feature: feat,
              ringIndex: r,
              insertAtIndex: i + 1,
              coord: mid,
            });
            const mf = new Feature<Geometry>({ geometry: new Point(mid) });
            mf.set('gizmoRole', 'midpoint');
            parts.push(mf);
          }
        }
      } else if (geom instanceof Circle) {
        const c = geom.getCenter();
        const radCoord: [number, number] = [c[0] + geom.getRadius(), c[1]];
        this.vertexHandles.push({
          feature: feat,
          ringIndex: 0,
          vertexIndex: 0,
          kind: 'circle-radius',
          coord: radCoord,
        });
        const rf = new Feature<Geometry>({ geometry: new Point(radCoord) });
        rf.set('gizmoRole', 'vertex');
        parts.push(rf);
      }
    }

    // 3. Tige de rappel : elle démarre au bord du symbole pour un point isolé.
    const stemStart: [number, number] = isPointLike
      ? [
          centroid[0] + (symbolHalfPx + 6) * res * ux,
          centroid[1] + (symbolHalfPx + 6) * res * uy,
        ]
      : centroid;
    const stemFeat = new Feature<Geometry>({
      geometry: new LineString([stemStart, rotHandleCoord]),
    });
    stemFeat.set('gizmoRole', 'stem');
    parts.push(stemFeat);

    // 4. Poignée centrale de translation : masquée pour un point isolé afin de
    // laisser son pictogramme entièrement visible (le glisser du symbole suffit).
    if (!isPointLike) {
      const centerFeat = new Feature<Geometry>({
        geometry: new Point(centroid),
      });
      centerFeat.set('gizmoRole', 'center');
      parts.push(centerFeat);
    }

    // 5. Poignée dédiée de rotation (↻)
    const rotFeat = new Feature<Geometry>({
      geometry: new Point(rotHandleCoord),
    });
    rotFeat.set('gizmoRole', 'rotate');
    parts.push(rotFeat);

    // 6. Anneau visuel d'aimantation active si un sommet est aimanté
    if (this.snappedIndicator) {
      const snapFeat = new Feature<Geometry>({
        geometry: new Point(this.snappedIndicator),
      });
      snapFeat.set('gizmoRole', 'snap-indicator');
      parts.push(snapFeat);
    }

    this.gizmoSource.addFeatures(parts);
  }

  private computeGroupCentroid(
    feats: Feature<Geometry>[],
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ): [number, number] | null {
    if (feats.length === 1) {
      return getFeatureCentroid(feats[0]);
    }
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    for (const feat of feats) {
      const c = getFeatureCentroid(feat);
      if (!c) continue;
      sumX += c[0];
      sumY += c[1];
      count += 1;
    }
    if (count > 0) return [sumX / count, sumY / count];
    return [(minX + maxX) / 2, (minY + maxY) / 2];
  }

  private getPointSymbolHalfPx(feat: Feature<Geometry>): number {
    if (feat.get('isFreeLabel')) {
      const labelSize = Number(feat.get('labelSize') ?? 16);
      return Math.max(14, labelSize) * 0.75 + 6;
    }
    return Math.max(2, Number(feat.get('pointRadius') ?? 7));
  }

  private styleGizmoPart(feat: Feature<Geometry>): Style {
    const role = feat.get('gizmoRole');

    if (role === 'bbox') {
      return new Style({
        zIndex: 1,
        stroke: new Stroke({
          color: 'rgba(27, 73, 101, 0.42)',
          width: 1.1,
          lineDash: [5, 4],
        }),
      });
    }

    if (role === 'stem') {
      return new Style({
        zIndex: 2,
        stroke: new Stroke({
          color: '#1b4965',
          width: 1.1,
          lineDash: [3, 3],
        }),
      });
    }

    if (role === 'center') {
      return new Style({
        zIndex: 8,
        image: new CircleStyle({
          radius: 6.5,
          fill: new Fill({ color: '#1b4965' }),
          stroke: new Stroke({ color: '#ffffff', width: 2 }),
        }),
      });
    }

    if (role === 'midpoint') {
      return new Style({
        zIndex: 9,
        image: new CircleStyle({
          radius: 4.5,
          fill: new Fill({ color: '#ffffff' }),
          stroke: new Stroke({ color: '#161616', width: 1.2 }),
        }),
        text: new Text({
          text: '+',
          font: '700 8px Inter, Arial, sans-serif',
          fill: new Fill({ color: '#161616' }),
          textAlign: 'center',
          textBaseline: 'middle',
          offsetY: 0.4,
        }),
      });
    }

    if (role === 'vertex') {
      return new Style({
        zIndex: 10,
        image: new CircleStyle({
          radius: 5.5,
          fill: new Fill({ color: '#ffffff' }),
          stroke: new Stroke({ color: '#161616', width: 2.1 }),
        }),
      });
    }

    if (role === 'snap-indicator') {
      return new Style({
        zIndex: 20,
        image: new CircleStyle({
          radius: 9,
          fill: new Fill({ color: 'rgba(27, 73, 101, 0.16)' }),
          stroke: new Stroke({ color: '#1b4965', width: 2.2 }),
        }),
      });
    }

    // role === 'rotate'
    return new Style({
      zIndex: 12,
      image: new CircleStyle({
        radius: 10,
        fill: new Fill({ color: '#ffffff' }),
        stroke: new Stroke({ color: '#1b4965', width: 2 }),
      }),
      text: new Text({
        text: '↻',
        font: '700 12px Inter, sans-serif',
        fill: new Fill({ color: '#1b4965' }),
        textAlign: 'center',
        textBaseline: 'middle',
        offsetY: 0.5,
      }),
    });
  }

  private pixelDistToCoord(pixel: number[], coord: [number, number] | null): number {
    if (!coord) return Infinity;
    const targetPx = this.map.getPixelFromCoordinate(coord);
    if (!targetPx) return Infinity;
    return Math.hypot(pixel[0] - targetPx[0], pixel[1] - targetPx[1]);
  }

  private findHitVertex(pixel: number[], tolPx = 11): VertexHandleInfo | null {
    let best: VertexHandleInfo | null = null;
    let bestDist = tolPx;
    for (const v of this.vertexHandles) {
      const d = this.pixelDistToCoord(pixel, v.coord);
      if (d <= bestDist) {
        bestDist = d;
        best = v;
      }
    }
    return best;
  }

  private findHitMidpoint(pixel: number[], tolPx = 11): MidpointHandleInfo | null {
    let best: MidpointHandleInfo | null = null;
    let bestDist = tolPx;
    for (const m of this.midpointHandles) {
      const d = this.pixelDistToCoord(pixel, m.coord);
      if (d <= bestDist) {
        bestDist = d;
        best = m;
      }
    }
    return best;
  }

  private onMove(evt: MapBrowserEvent): void {
    if (this.dragMode) return;
    const mapEl = this.map.getTargetElement();
    if (!mapEl || !this.callbacks.isTransformAllowed()) return;

    const feats = this.callbacks
      .getSelectedFeatures()
      .filter((f) => f.get('visible') !== false);
    if (feats.length === 0) {
      mapEl.dataset.cursor = 'select';
      return;
    }

    if (this.pixelDistToCoord(evt.pixel, this.currentRotHandle) <= 13) {
      mapEl.dataset.cursor = 'rotate';
      return;
    }

    if (this.findHitVertex(evt.pixel, 11)) {
      mapEl.dataset.cursor = 'vertex';
      return;
    }

    if (this.findHitMidpoint(evt.pixel, 11)) {
      mapEl.dataset.cursor = 'midpoint';
      return;
    }

    if (
      this.pixelDistToCoord(evt.pixel, this.currentCentroid) <= 12 ||
      feats.some((f) => this.callbacks.isFeatureHitAtPixel(evt.pixel, f))
    ) {
      mapEl.dataset.cursor = 'move';
      return;
    }

    mapEl.dataset.cursor = 'select';
  }

  private onDown(evt: MapBrowserEvent): boolean {
    if (!this.callbacks.isTransformAllowed()) return false;
    if (evt.originalEvent instanceof MouseEvent && evt.originalEvent.button !== 0) {
      return false;
    }

    const feats = this.callbacks
      .getSelectedFeatures()
      .filter((f) => f.get('visible') !== false && f.getGeometry());
    const centroid = this.currentCentroid;
    if (feats.length === 0 || !centroid) return false;

    const mapEl = this.map.getTargetElement();
    this.didMutateOnDown = false;
    this.snappedIndicator = null;
    this.activeFeature = null;

    // 1. Poignée dédiée de rotation (↻) : pivote une entité ou tout le groupe
    if (this.pixelDistToCoord(evt.pixel, this.currentRotHandle) <= 13) {
      this.dragMode = 'rotate';
      this.downPixel = [evt.pixel[0], evt.pixel[1]];
      this.pivotCentroid = [centroid[0], centroid[1]];
      const dx = evt.coordinate[0] - centroid[0];
      const dy = evt.coordinate[1] - centroid[1];
      this.prevPointerAngleDeg = (Math.atan2(dx, dy) * 180) / Math.PI;
      this.hasDragged = false;
      if (mapEl) mapEl.dataset.cursor = 'rotate-active';
      this.callbacks.onSetNativeSnapSuspended(true);
      return true;
    }

    // 2. Sommet (ou poignée de rayon d'un cercle) de l'entité concernée
    const hitVertex = this.findHitVertex(evt.pixel, 11);
    if (hitVertex) {
      const targetGeom = hitVertex.feature.getGeometry();
      if (!targetGeom) return false;
      this.activeFeature = hitVertex.feature;

      if (hitVertex.kind === 'circle-radius') {
        this.dragMode = 'circle-radius';
        this.downPixel = [evt.pixel[0], evt.pixel[1]];
        this.hasDragged = false;
        this.callbacks.onSetNativeSnapSuspended(true);
        if (mapEl) mapEl.dataset.cursor = 'vertex';
        return true;
      }

      const altPressed =
        evt.originalEvent instanceof MouseEvent && evt.originalEvent.altKey;
      if (altPressed) {
        evt.stopPropagation();
        evt.originalEvent.stopPropagation();
        evt.originalEvent.preventDefault();
        this.callbacks.onSuppressSingleClick();
        if (this.deleteVertexIfPossible(targetGeom, hitVertex)) {
          this.didMutateOnDown = true;
          this.refresh();
          this.callbacks.onLiveTransform('vertex', null, evt.pixel);
        }
        this.dragMode = 'alt-delete';
        this.hasDragged = false;
        return true;
      }

      this.geomBeforeDrag = targetGeom.clone();
      this.dragMode = 'vertex';
      this.activeRingIdx = hitVertex.ringIndex;
      this.activeVertexIdx = hitVertex.vertexIndex;
      this.downPixel = [evt.pixel[0], evt.pixel[1]];
      this.hasDragged = false;
      this.callbacks.onSetNativeSnapSuspended(true);
      if (mapEl) mapEl.dataset.cursor = 'vertex';
      return true;
    }

    // 3. Poignée médiane « + » : insertion immédiate d'un nouveau sommet + déplacement dans la foulée
    const hitMidpoint = this.findHitMidpoint(evt.pixel, 11);
    if (hitMidpoint) {
      const targetGeom = hitMidpoint.feature.getGeometry();
      if (targetGeom) {
        const cloneBeforeInsert = targetGeom.clone();
        if (this.insertVertexAtMidpoint(targetGeom, hitMidpoint)) {
          this.activeFeature = hitMidpoint.feature;
          this.geomBeforeDrag = cloneBeforeInsert;
          this.didMutateOnDown = true;
          this.dragMode = 'vertex';
          this.activeRingIdx = hitMidpoint.ringIndex;
          this.activeVertexIdx = hitMidpoint.insertAtIndex;
          this.downPixel = [evt.pixel[0], evt.pixel[1]];
          this.hasDragged = false;
          this.callbacks.onSetNativeSnapSuspended(true);
          this.callbacks.onSuppressSingleClick();
          this.refresh();
          this.callbacks.onLiveTransform('vertex', null, evt.pixel);
          if (mapEl) mapEl.dataset.cursor = 'vertex';
          return true;
        }
      }
    }

    // 4. Poignée centrale ou corps d'une entité sélectionnée -> translation du groupe
    if (
      this.pixelDistToCoord(evt.pixel, this.currentCentroid) <= 12 ||
      feats.some((f) => this.callbacks.isFeatureHitAtPixel(evt.pixel, f))
    ) {
      this.dragMode = 'translate';
      this.downPixel = [evt.pixel[0], evt.pixel[1]];
      this.lastCoord = [evt.coordinate[0], evt.coordinate[1]];
      this.hasDragged = false;
      this.callbacks.onSetNativeSnapSuspended(true);
      if (mapEl) mapEl.dataset.cursor = 'move';
      return true;
    }

    return false;
  }

  private insertVertexAtMidpoint(geom: Geometry, mid: MidpointHandleInfo): boolean {
    if (geom instanceof LineString) {
      const coords = geom.getCoordinates();
      coords.splice(mid.insertAtIndex, 0, [mid.coord[0], mid.coord[1]]);
      geom.setCoordinates(coords);
      return true;
    }
    if (geom instanceof Polygon) {
      const rings = geom.getCoordinates();
      const ring = rings[mid.ringIndex];
      if (!ring) return false;
      ring.splice(mid.insertAtIndex, 0, [mid.coord[0], mid.coord[1]]);
      geom.setCoordinates(rings);
      return true;
    }
    return false;
  }

  private deleteVertexIfPossible(geom: Geometry, v: VertexHandleInfo): boolean {
    if (geom instanceof LineString) {
      const coords = geom.getCoordinates();
      if (coords.length <= 2) return false;
      coords.splice(v.vertexIndex, 1);
      geom.setCoordinates(coords);
      return true;
    }
    if (geom instanceof Polygon) {
      const rings = geom.getCoordinates();
      const ring = rings[v.ringIndex];
      if (!ring || ring.length <= 4) return false; // Au moins 3 sommets uniques + fermeture
      ring.splice(v.vertexIndex, 1);
      if (v.vertexIndex === 0) {
        ring[ring.length - 1] = [ring[0][0], ring[0][1]];
      }
      geom.setCoordinates(rings);
      return true;
    }
    return false;
  }

  private onDrag(evt: MapBrowserEvent): void {
    if (!this.dragMode) return;
    if (this.dragMode === 'alt-delete') {
      evt.stopPropagation();
      return;
    }

    const feats = this.callbacks
      .getSelectedFeatures()
      .filter((f) => f.get('visible') !== false && f.getGeometry());
    if (feats.length === 0) return;

    if (!this.hasDragged) {
      const dist = Math.hypot(
        evt.pixel[0] - this.downPixel[0],
        evt.pixel[1] - this.downPixel[1],
      );
      if (dist < 2.5) return;
      this.hasDragged = true;
    }

    if (this.dragMode === 'vertex') {
      const feat = this.activeFeature;
      const geom = feat?.getGeometry();
      if (!feat || !geom) return;

      let targetCoord: [number, number] = [evt.coordinate[0], evt.coordinate[1]];
      this.snappedIndicator = null;

      if (this.callbacks.isSnapEnabled()) {
        const snapped = this.computeSnapForEditedVertex(
          evt.pixel,
          targetCoord,
          feat,
          this.activeRingIdx,
          this.activeVertexIdx,
        );
        if (snapped) {
          targetCoord = snapped;
          this.snappedIndicator = snapped;
        }
      }

      if (geom instanceof LineString) {
        const coords = geom.getCoordinates();
        if (this.activeVertexIdx >= 0 && this.activeVertexIdx < coords.length) {
          coords[this.activeVertexIdx] = [targetCoord[0], targetCoord[1]];
          geom.setCoordinates(coords);
        }
      } else if (geom instanceof Polygon) {
        const rings = geom.getCoordinates();
        const ring = rings[this.activeRingIdx];
        if (ring && this.activeVertexIdx >= 0 && this.activeVertexIdx < ring.length - 1) {
          ring[this.activeVertexIdx] = [targetCoord[0], targetCoord[1]];
          if (this.activeVertexIdx === 0) {
            ring[ring.length - 1] = [targetCoord[0], targetCoord[1]];
          }
          geom.setCoordinates(rings);
        }
      }

      this.refresh();
      this.callbacks.onLiveTransform('vertex', null, evt.pixel);
      return;
    }

    if (this.dragMode === 'circle-radius') {
      const geom = this.activeFeature?.getGeometry();
      if (geom instanceof Circle) {
        const center = geom.getCenter();
        const newRad = Math.max(
          1,
          Math.hypot(evt.coordinate[0] - center[0], evt.coordinate[1] - center[1]),
        );
        geom.setRadius(newRad);
        this.refresh();
        this.callbacks.onLiveTransform('circle-radius', null, evt.pixel);
      }
      return;
    }

    if (this.dragMode === 'translate') {
      const dx = evt.coordinate[0] - this.lastCoord[0];
      const dy = evt.coordinate[1] - this.lastCoord[1];
      this.lastCoord = [evt.coordinate[0], evt.coordinate[1]];
      for (const feat of feats) {
        feat.getGeometry()?.translate(dx, dy);
      }
      this.refresh();
      this.callbacks.onLiveTransform('translate', null, evt.pixel);
      return;
    }

    if (this.dragMode === 'rotate') {
      const dx = evt.coordinate[0] - this.pivotCentroid[0];
      const dy = evt.coordinate[1] - this.pivotCentroid[1];
      if (Math.hypot(dx, dy) < 1e-6) return;

      const curAngleDeg = (Math.atan2(dx, dy) * 180) / Math.PI;
      let delta = curAngleDeg - this.prevPointerAngleDeg;
      while (delta > 180) delta -= 360;
      while (delta < -180) delta += 360;
      this.prevPointerAngleDeg = curAngleDeg;

      if (feats.length === 1) {
        const newDeg = this.rotateFeatureAroundPivot(
          feats[0],
          delta,
          this.pivotCentroid,
        );
        this.refresh();
        this.callbacks.onLiveTransform('rotate', newDeg, evt.pixel);
        return;
      }

      // Groupe : chaque entité (y compris les points et cercles) pivote autour du
      // pivot commun ; son propre angle est cumulé pour rester cohérent dans le panneau.
      for (const feat of feats) {
        this.rotateFeatureAroundPivot(feat, delta, this.pivotCentroid);
      }
      this.groupRotationDeg = normalizeAngleDegrees(this.groupRotationDeg + delta);
      this.refresh();
      this.callbacks.onLiveTransform('rotate', this.groupRotationDeg, evt.pixel);
    }
  }

  /**
   * Pivote la géométrie d'une entité autour d'un pivot commun et cumule son angle
   * de rotation visuel. Contrairement à `rotateFeatureByDeltaDegrees`, tous les
   * types (Point, Circle inclus) orbitent autour du pivot, ce qui est indispensable
   * pour la rotation d'un groupe hétérogène.
   */
  private rotateFeatureAroundPivot(
    feat: Feature<Geometry>,
    deltaDeg: number,
    pivot: [number, number],
  ): number {
    const geom = feat.getGeometry();
    if (geom && Math.abs(deltaDeg) > 1e-6) {
      geom.rotate((-deltaDeg * Math.PI) / 180, pivot);
    }
    const nextDeg = normalizeAngleDegrees(Number(feat.get('rotation') ?? 0) + deltaDeg);
    feat.set('rotation', nextDeg);
    return nextDeg;
  }

  private onUp(evt: MapBrowserEvent): boolean {
    if (this.dragMode === 'alt-delete') {
      evt.stopPropagation();
      this.callbacks.onSuppressSingleClick();
      const mutated = this.didMutateOnDown;
      this.dragMode = null;
      this.hasDragged = false;
      this.didMutateOnDown = false;
      this.geomBeforeDrag = null;
      this.activeFeature = null;
      this.snappedIndicator = null;
      this.refresh();
      if (mutated) {
        this.callbacks.onTransformEnd();
      }
      return false;
    }

    let didChange = this.hasDragged || this.didMutateOnDown;
    if (this.hasDragged) {
      this.callbacks.onSuppressSingleClick();
    }

    // Fusion automatique si un sommet déplacé est relâché sur (ou dans le rayon de snap d') un autre sommet de la même entité
    if (this.dragMode === 'vertex' && this.hasDragged && this.activeFeature) {
      const mergeOutcome = this.mergeColocatedSameFeatureVertexOnRelease(
        this.activeFeature,
        this.activeRingIdx,
        this.activeVertexIdx,
      );
      if (mergeOutcome === 'reverted') {
        didChange = false;
      }
    }

    this.dragMode = null;
    this.hasDragged = false;
    this.didMutateOnDown = false;
    this.geomBeforeDrag = null;
    this.activeFeature = null;
    this.snappedIndicator = null;
    this.callbacks.onSetNativeSnapSuspended(false);
    this.refresh();
    if (didChange) {
      this.callbacks.onTransformEnd();
    } else {
      // Si la fusion a été bloquée par sécurité géométrique, rafraîchit le rendu restauré sans polluer l'historique
      this.callbacks.onLiveTransform('vertex', null, evt.pixel);
    }
    return false;
  }

  /**
   * Fusionne automatiquement le sommet déplacé avec un autre sommet de la même entité
   * s'il est relâché aux mêmes coordonnées ou dans le rayon de snap, tout en garantissant :
   * - au moins 2 sommets distincts pour une LineString
   * - au moins 3 sommets distincts pour un Polygon (+ sommet de fermeture OpenLayers préservé)
   */
  private mergeColocatedSameFeatureVertexOnRelease(
    feat: Feature<Geometry>,
    ringIdx: number,
    vertexIdx: number,
  ): 'none' | 'merged' | 'reverted' {
    const geom = feat.getGeometry();
    if (!geom) return 'none';

    const mergeRadiusPx = this.callbacks.isSnapEnabled() ? SNAP_TOLERANCE_PX : 6;

    if (geom instanceof LineString) {
      const coords = geom.getCoordinates();
      if (vertexIdx < 0 || vertexIdx >= coords.length) return 'none';
      const moved = coords[vertexIdx];
      const movedPx = this.map.getPixelFromCoordinate([moved[0], moved[1]]);

      let matchedOtherIdx = -1;
      let bestDistPx = mergeRadiusPx;

      for (let i = 0; i < coords.length; i++) {
        if (i === vertexIdx) continue;
        const other = coords[i];
        const mapDist = Math.hypot(other[0] - moved[0], other[1] - moved[1]);
        if (mapDist <= 1e-3) {
          matchedOtherIdx = i;
          break;
        }
        if (movedPx) {
          const dPx = this.pixelDistToCoord(movedPx, [other[0], other[1]]);
          if (dPx <= bestDistPx) {
            bestDistPx = dPx;
            matchedOtherIdx = i;
          }
        }
      }

      if (matchedOtherIdx < 0) return 'none';

      // Supprime le sommet déplacé (en double avec matchedOtherIdx) et nettoie tout doublon consécutif
      const filtered = coords
        .filter((_, idx) => idx !== vertexIdx)
        .map((c) => [c[0], c[1]] as [number, number]);
      const cleaned = dedupeSequentialCoords(filtered);

      // Sécurité géométrique stricte : une ligne doit conserver au moins 2 sommets distincts
      if (cleaned.length < 2 || countDistinctCoords(cleaned) < 2) {
        if (this.geomBeforeDrag) {
          feat.setGeometry(this.geomBeforeDrag.clone());
        }
        return 'reverted';
      }

      geom.setCoordinates(cleaned);
      return 'merged';
    }

    if (geom instanceof Polygon) {
      const rings = geom.getCoordinates();
      const ring = rings[ringIdx];
      if (!ring || ring.length < 4) return 'none';

      const uniqueCount = ring.length - 1;
      if (vertexIdx < 0 || vertexIdx >= uniqueCount) return 'none';

      const moved = ring[vertexIdx];
      const movedPx = this.map.getPixelFromCoordinate([moved[0], moved[1]]);

      let matchedOtherIdx = -1;
      let bestDistPx = mergeRadiusPx;

      for (let i = 0; i < uniqueCount; i++) {
        if (i === vertexIdx) continue;
        const other = ring[i];
        const mapDist = Math.hypot(other[0] - moved[0], other[1] - moved[1]);
        if (mapDist <= 1e-3) {
          matchedOtherIdx = i;
          break;
        }
        if (movedPx) {
          const dPx = this.pixelDistToCoord(movedPx, [other[0], other[1]]);
          if (dPx <= bestDistPx) {
            bestDistPx = dPx;
            matchedOtherIdx = i;
          }
        }
      }

      if (matchedOtherIdx < 0) return 'none';

      const filteredUnique = ring
        .slice(0, uniqueCount)
        .filter((_, idx) => idx !== vertexIdx)
        .map((c) => [c[0], c[1]] as [number, number]);
      const cleanedUnique = dedupeCyclicCoords(filteredUnique);

      // Sécurité géométrique stricte : un polygone doit conserver au moins 3 sommets distincts
      if (cleanedUnique.length < 3 || countDistinctCoords(cleanedUnique) < 3) {
        if (this.geomBeforeDrag) {
          feat.setGeometry(this.geomBeforeDrag.clone());
        }
        return 'reverted';
      }

      // Préserve systématiquement le sommet de fermeture d'OpenLayers (dernier === premier)
      const closedRing: Array<[number, number]> = [
        ...cleanedUnique,
        [cleanedUnique[0][0], cleanedUnique[0][1]],
      ];
      rings[ringIdx] = closedRing;
      geom.setCoordinates(rings);
      return 'merged';
    }

    return 'none';
  }

  /**
   * Calcule l'aimantation (sommets prioritaires puis segments) vers :
   * 1) toutes les autres entités visibles de la carte, ET
   * 2) les autres sommets et segments non incidents de l'entité en cours de modification !
   */
  private computeSnapForEditedVertex(
    rawPixel: number[],
    rawCoord: [number, number],
    editedFeat: Feature<Geometry>,
    activeRingIdx: number,
    activeVertexIdx: number,
  ): [number, number] | null {
    const candidateVertices: Array<[number, number]> = [];
    const candidateSegments: Array<[[number, number], [number, number]]> = [];

    for (const f of this.callbacks.getAllVisibleFeatures()) {
      const g = f.getGeometry();
      if (!g) continue;

      if (f === editedFeat) {
        // Inclut les autres sommets et segments non incidents de l'entité elle-même
        if (g instanceof LineString) {
          const coords = g.getCoordinates();
          for (let i = 0; i < coords.length; i++) {
            if (i !== activeVertexIdx) {
              candidateVertices.push([coords[i][0], coords[i][1]]);
            }
          }
          for (let i = 0; i < coords.length - 1; i++) {
            if (i !== activeVertexIdx && i + 1 !== activeVertexIdx) {
              candidateSegments.push([
                [coords[i][0], coords[i][1]],
                [coords[i + 1][0], coords[i + 1][1]],
              ]);
            }
          }
        } else if (g instanceof Polygon) {
          const rings = g.getCoordinates();
          for (let r = 0; r < rings.length; r++) {
            const ring = rings[r];
            const uniqueCount = ring.length - 1;
            for (let i = 0; i < uniqueCount; i++) {
              if (!(r === activeRingIdx && i === activeVertexIdx)) {
                candidateVertices.push([ring[i][0], ring[i][1]]);
              }
            }
            for (let i = 0; i < uniqueCount; i++) {
              const nextIdx = (i + 1) % uniqueCount;
              const isIncident =
                r === activeRingIdx &&
                (i === activeVertexIdx || nextIdx === activeVertexIdx);
              if (!isIncident) {
                candidateSegments.push([
                  [ring[i][0], ring[i][1]],
                  [ring[nextIdx][0], ring[nextIdx][1]],
                ]);
              }
            }
          }
        }
        continue;
      }

      // Autres entités de la carte
      if (g instanceof Point) {
        const c = g.getCoordinates();
        candidateVertices.push([c[0], c[1]]);
      } else if (g instanceof LineString) {
        const coords = g.getCoordinates();
        for (let i = 0; i < coords.length; i++) {
          candidateVertices.push([coords[i][0], coords[i][1]]);
          if (i < coords.length - 1) {
            candidateSegments.push([
              [coords[i][0], coords[i][1]],
              [coords[i + 1][0], coords[i + 1][1]],
            ]);
          }
        }
      } else if (g instanceof Polygon) {
        for (const ring of g.getCoordinates()) {
          const uniqueCount = ring.length - 1;
          for (let i = 0; i < uniqueCount; i++) {
            candidateVertices.push([ring[i][0], ring[i][1]]);
            candidateSegments.push([
              [ring[i][0], ring[i][1]],
              [ring[i + 1][0], ring[i + 1][1]],
            ]);
          }
        }
      } else if (g instanceof Circle) {
        const c = g.getCenter();
        candidateVertices.push([c[0], c[1]]);
        const approxPoly = fromCircle(g, 36);
        const ring = approxPoly.getCoordinates()[0];
        for (let i = 0; i < ring.length - 1; i++) {
          candidateSegments.push([
            [ring[i][0], ring[i][1]],
            [ring[i + 1][0], ring[i + 1][1]],
          ]);
        }
      }
    }

    // 1. Priorité aux sommets dans le rayon de 12 px
    let bestVertex: [number, number] | null = null;
    let bestVDist = SNAP_TOLERANCE_PX;
    for (const v of candidateVertices) {
      const d = this.pixelDistToCoord(rawPixel, v);
      if (d <= bestVDist) {
        bestVDist = d;
        bestVertex = v;
      }
    }
    if (bestVertex) return bestVertex;

    // 2. Sinon aimantation au segment le plus proche dans le rayon de 12 px
    let bestSegPt: [number, number] | null = null;
    let bestSDist = SNAP_TOLERANCE_PX;
    for (const [a, b] of candidateSegments) {
      const proj = projectPointOnSegment(rawCoord, a, b);
      const d = this.pixelDistToCoord(rawPixel, proj);
      if (d <= bestSDist) {
        bestSDist = d;
        bestSegPt = proj;
      }
    }
    return bestSegPt;
  }
}

function projectPointOnSegment(
  p: [number, number],
  a: [number, number],
  b: [number, number],
): [number, number] {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return [a[0], a[1]];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return [a[0] + t * dx, a[1] + t * dy];
}

function countDistinctCoords(coords: Array<[number, number]>, eps = 1e-3): number {
  const distinct: Array<[number, number]> = [];
  for (const c of coords) {
    if (!distinct.some((d) => Math.hypot(d[0] - c[0], d[1] - c[1]) <= eps)) {
      distinct.push(c);
    }
  }
  return distinct.length;
}

function dedupeSequentialCoords(coords: Array<[number, number]>, eps = 1e-3): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const c of coords) {
    if (out.length === 0 || Math.hypot(out[out.length - 1][0] - c[0], out[out.length - 1][1] - c[1]) > eps) {
      out.push(c);
    }
  }
  return out;
}

function dedupeCyclicCoords(coords: Array<[number, number]>, eps = 1e-3): Array<[number, number]> {
  const seq = dedupeSequentialCoords(coords, eps);
  while (
    seq.length > 1 &&
    Math.hypot(seq[0][0] - seq[seq.length - 1][0], seq[0][1] - seq[seq.length - 1][1]) <= eps
  ) {
    seq.pop();
  }
  return seq;
}
