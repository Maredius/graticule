import Feature from 'ol/Feature.js';
import type { Geometry } from 'ol/geom.js';
import type VectorSource from 'ol/source/Vector.js';
import type { FeatureSnapshot, FeatureStyleProps } from '../types.ts';
import { extractStyleProps } from '../map/styles.ts';
import { cloneGeometryReprojected } from '../map/geometry-utils.ts';

const MAX_HISTORY = 100;

/**
 * Historique des entités. Les instantanés (`FeatureSnapshot`) sont TOUJOURS capturés et
 * restaurés en `EPSG:3857`, format canonique de sauvegarde, quelle que soit la projection
 * courante de la source vectorielle (fuseau UTM/MGRS en mode mise en page). Cela garantit
 * que les annulations/rétablissements réappliquent les entités à leur position géographique
 * exacte même après un changement de projection.
 */
export class UndoRedoManager {
  private past: FeatureSnapshot[][] = [];
  private future: FeatureSnapshot[][] = [];
  private current: FeatureSnapshot[] = [];
  private source: VectorSource<Feature<Geometry>>;
  private getProjection: () => string;
  private listeners: Array<() => void> = [];
  private isRestoring = false;

  constructor(
    source: VectorSource<Feature<Geometry>>,
    options?: { getProjection?: () => string },
  ) {
    this.source = source;
    this.getProjection = options?.getProjection ?? (() => 'EPSG:3857');
    this.current = this.captureSnapshot();
  }

  public onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  private notify(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  public get canUndo(): boolean {
    return this.past.length > 0;
  }

  public get canRedo(): boolean {
    return this.future.length > 0;
  }

  public get restoring(): boolean {
    return this.isRestoring;
  }

  public captureSnapshot(): FeatureSnapshot[] {
    const projection = this.getProjection();
    const features = this.source.getFeatures();
    const snap: FeatureSnapshot[] = [];
    for (const feat of features) {
      const geom = feat.getGeometry();
      if (!geom) continue;
      const id = String(feat.getId() ?? '');
      snap.push({
        id,
        geometry: cloneGeometryReprojected(geom, projection, 'EPSG:3857'),
        props: extractStyleProps(feat),
      });
    }
    return snap;
  }

  public commit(): void {
    if (this.isRestoring) return;
    const next = this.captureSnapshot();
    this.past.push(this.current);
    if (this.past.length > MAX_HISTORY) {
      this.past.shift();
    }
    this.current = next;
    this.future = [];
    this.notify();
  }

  public undo(): string | null {
    if (!this.canUndo) return null;
    const prev = this.past.pop()!;
    this.future.push(this.current);
    this.current = prev;
    this.applySnapshot(prev);
    this.notify();
    return prev.length > 0 ? prev[prev.length - 1].id : null;
  }

  public redo(): string | null {
    if (!this.canRedo) return null;
    const next = this.future.pop()!;
    this.past.push(this.current);
    this.current = next;
    this.applySnapshot(next);
    this.notify();
    return next.length > 0 ? next[next.length - 1].id : null;
  }

  private applySnapshot(snapshot: FeatureSnapshot[]): void {
    const projection = this.getProjection();
    this.isRestoring = true;
    try {
      this.source.clear(true);
      const restored: Feature<Geometry>[] = snapshot.map((item) => {
        const feat = new Feature<Geometry>({
          geometry: cloneGeometryReprojected(item.geometry, 'EPSG:3857', projection),
        });
        feat.setId(item.id);
        const propsCopy: FeatureStyleProps = { ...item.props };
        feat.setProperties(propsCopy);
        return feat;
      });
      this.source.addFeatures(restored);
    } finally {
      this.isRestoring = false;
    }
  }
}
