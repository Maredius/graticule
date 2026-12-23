#!/usr/bin/env python3
"""
Copie des tuiles vectorielles du Plan IGN (Géoplateforme) en deux fichiers PMTiles servis avec
le site, lus par `src/map/dtm50/plan-ign-tiles.ts` avant data.geopf.fr :

- `plan-ign.pmtiles` : les tuiles telles que l'IGN les sert, compressées en gzip (le service
  les envoie sans compression) ; environ 40 % de données en moins à télécharger.
- `plan-ign-bati.pmtiles` : les seules couches `bati_surf` et `bati_zone_surf`. La carte lit les
  bâtiments dans le niveau de tuiles suivant (voir `basemaps.ts`) et téléchargeait pour cela
  des tuiles complètes, environ 15 fois plus lourdes.

Les tuiles ne sont ni décodées ni réencodées : le contenu et les géométries restent ceux de
l'IGN, octet pour octet (les couches gardées sont recopiées telles quelles). Hors de l'emprise
ou des niveaux fabriqués, la carte lit data.geopf.fr comme avant.

Licence : Plan IGN, Licence Ouverte Etalab 2.0 (mention « © IGN » affichée par le site).

Avec `--france`, seules les tuiles qui touchent la France métropolitaine (régions ADMIN
EXPRESS, marge de ~2 km) sont copiées : environ 250 000 tuiles au lieu de 600 000 pour le
rectangle qui l'englobe. Les tuiles sont téléchargées et écrites dans l'ordre du fichier
PMTiles, par lots : la mémoire reste bornée quelle que soit l'emprise.

Usage :
    python3 scripts/plan-ign-tiles.py OUT_DIR [--bbox OUEST,SUD,EST,NORD | --france] [--workers 8]
"""

from __future__ import annotations

import argparse
import concurrent.futures
import gzip
import json
import math
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

from tileset_dates import description

URL = "https://data.geopf.fr/tms/1.0.0/PLAN.IGN/{z}/{x}/{y}.pbf"
USER_AGENT = "graticule-plan-ign-tiles (https://github.com/Maredius/graticule)"

# Pilote : Creuse, Indre et Cher (et leurs abords).
DEFAULT_BBOX = (0.8, 45.6, 3.1, 47.7)
# France métropolitaine et Corse (emprise des tuiles ; la sélection suit les régions).
FRANCE_BBOX = (-5.3, 41.3, 9.7, 51.2)
REGIONS_WFS = (
    "https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature"
    "&TYPENAMES=ADMINEXPRESS-COG-CARTO.LATEST:region&OUTPUTFORMAT=application/json"
    "&SRSNAME=EPSG:4326&COUNT=100"
)
CHUNK = 4000
MAIN_ZOOMS = range(6, 15)
BATI_ZOOMS = range(11, 15)
BATI_LAYERS = {b"bati_surf", b"bati_zone_surf"}


def tile_range(bbox: tuple[float, float, float, float], z: int) -> tuple[int, int, int, int]:
    west, south, east, north = bbox
    n = 2**z

    def tx(lon: float) -> int:
        return min(n - 1, max(0, int((lon + 180) / 360 * n)))

    def ty(lat: float) -> int:
        r = math.radians(lat)
        return min(n - 1, max(0, int((1 - math.asinh(math.tan(r)) / math.pi) / 2 * n)))

    return tx(west), ty(north), tx(east), ty(south)


def fetch(z: int, x: int, y: int) -> bytes:
    """Tuile brute ; b'' pour une tuile vide (204, 404). Relances sur erreur réseau, 429, 5xx."""
    req = urllib.request.Request(URL.format(z=z, x=x, y=y), headers={"User-Agent": USER_AGENT})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                return res.read() if res.status == 200 else b""
        except urllib.error.HTTPError as err:
            if err.code in (204, 404):
                return b""
            if err.code != 429 and err.code < 500:
                raise
            wait = float(err.headers.get("Retry-After") or 2**attempt)
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            wait = 2**attempt
        time.sleep(min(60.0, wait))
    raise RuntimeError(f"tuile {z}/{x}/{y} indisponible après 6 essais")


def read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if b < 0x80:
            return result, pos
        shift += 7


def layer_name(layer: bytes) -> bytes:
    """Nom d'une couche MVT (champ 1 du message Layer)."""
    pos = 0
    while pos < len(layer):
        key, pos = read_varint(layer, pos)
        field, wire = key >> 3, key & 7
        if wire == 2:
            size, pos = read_varint(layer, pos)
            if field == 1:
                return layer[pos : pos + size]
            pos += size
        elif wire == 0:
            _, pos = read_varint(layer, pos)
        elif wire == 5:
            pos += 4
        elif wire == 1:
            pos += 8
        else:
            raise ValueError(f"type de champ protobuf inattendu : {wire}")
    return b""


def keep_layers(tile: bytes, names: set[bytes]) -> bytes:
    """Tuile réduite aux couches nommées, recopiées octet pour octet (champ 3 du message Tile)."""
    out = bytearray()
    pos = 0
    while pos < len(tile):
        start = pos
        key, pos = read_varint(tile, pos)
        if key & 7 != 2:
            raise ValueError("tuile MVT inattendue")
        size, pos = read_varint(tile, pos)
        end = pos + size
        if key >> 3 == 3 and layer_name(tile[pos:end]) in names:
            out += tile[start:end]
        pos = end
    return bytes(out)


def tile_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    n = 2**z
    lon = lambda i: i / n * 360 - 180  # noqa: E731
    lat = lambda j: math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * j / n))))  # noqa: E731
    return lon(x), lat(y + 1), lon(x + 1), lat(y)


def france_mask():
    """Régions métropolitaines d'ADMIN EXPRESS réunies, élargies de ~2 km (shapely)."""
    from shapely.geometry import shape
    from shapely.ops import unary_union
    from shapely.prepared import prep

    req = urllib.request.Request(REGIONS_WFS, headers={"User-Agent": USER_AGENT})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=300) as res:
                features = json.load(res)["features"]
            break
        except Exception as err:  # noqa: BLE001 - réseau : nouvel essai
            print(f"régions ADMIN EXPRESS : essai {attempt + 1} en échec ({err})", flush=True)
            time.sleep(10 * (attempt + 1))
    else:
        raise SystemExit("régions ADMIN EXPRESS indisponibles")
    # Codes INSEE 01 à 06 : outre-mer
    metro = [shape(f["geometry"]) for f in features if int(f["properties"]["code_insee"]) >= 11]
    if len(metro) < 13:
        raise SystemExit(f"{len(metro)} régions métropolitaines seulement")
    return prep(unary_union(metro).buffer(0.02))


class Archive:
    """Fichier PMTiles écrit au fil de l'eau (tuiles reçues dans l'ordre des identifiants)."""

    def __init__(self, path: Path, name: str, zooms, bbox):
        self.path, self.name, self.zooms, self.bbox = path, name, zooms, bbox
        self.file = open(path, "wb")
        self.writer = Writer(self.file)
        self.count = 0

    def add(self, tileid: int, data: bytes) -> None:
        self.writer.write_tile(tileid, gzip.compress(data, 9, mtime=0))
        self.count += 1

    def close(self) -> None:
        west, south, east, north = self.bbox
        self.writer.finalize(
            {
                "tile_type": TileType.MVT,
                "tile_compression": Compression.GZIP,
                "min_zoom": min(self.zooms),
                "max_zoom": max(self.zooms),
                "min_lon_e7": int(west * 1e7),
                "min_lat_e7": int(south * 1e7),
                "max_lon_e7": int(east * 1e7),
                "max_lat_e7": int(north * 1e7),
                "center_zoom": max(self.zooms),
                "center_lon_e7": int((west + east) / 2 * 1e7),
                "center_lat_e7": int((south + north) / 2 * 1e7),
            },
            {
                "name": self.name,
                "description": description(),
                "attribution": "© IGN — Plan IGN (Géoplateforme), Licence Ouverte Etalab 2.0",
                "bbox": list(self.bbox),
            },
        )
        self.file.close()
        print(f"{self.path.name} : {self.count} tuiles, {self.path.stat().st_size / 1e6:.1f} Mo", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--bbox", default=None, help="ouest,sud,est,nord (degrés)")
    parser.add_argument("--france", action="store_true", help="France métropolitaine (tuiles des régions)")
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    if args.france and args.bbox:
        parser.error("--france et --bbox s'excluent")
    if args.france:
        bbox = FRANCE_BBOX
    else:
        bbox = tuple(float(v) for v in (args.bbox or ",".join(map(str, DEFAULT_BBOX))).split(","))
        if len(bbox) != 4:
            parser.error("--bbox attend 4 valeurs")
    args.out_dir.mkdir(parents=True, exist_ok=True)
    mask = france_mask() if args.france else None
    if mask is not None:
        from shapely.geometry import box as shapely_box

    coords = []
    for z in sorted(set(MAIN_ZOOMS) | set(BATI_ZOOMS)):
        x0, y0, x1, y1 = tile_range(bbox, z)
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                if mask is None or mask.intersects(shapely_box(*tile_bounds(z, x, y))):
                    coords.append((z, x, y))
    # Ordre du fichier PMTiles : chaque lot est écrit dès qu'il est complet.
    coords.sort(key=lambda c: zxy_to_tileid(*c))
    print(f"{len(coords)} tuiles à copier (niveaux {min(MAIN_ZOOMS)} à {max(MAIN_ZOOMS)})", flush=True)

    main_out = Archive(args.out_dir / "plan-ign.pmtiles", "Plan IGN", MAIN_ZOOMS, bbox)
    bati_out = Archive(args.out_dir / "plan-ign-bati.pmtiles", "Plan IGN, bâtiments", BATI_ZOOMS, bbox)
    raw_bytes = 0
    started = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        for start in range(0, len(coords), CHUNK):
            chunk = coords[start : start + CHUNK]
            for (z, x, y), data in zip(chunk, pool.map(lambda c: fetch(*c), chunk)):
                raw_bytes += len(data)
                if not data:
                    continue
                tileid = zxy_to_tileid(z, x, y)
                if z in MAIN_ZOOMS:
                    main_out.add(tileid, data)
                if z in BATI_ZOOMS:
                    bati = keep_layers(data, BATI_LAYERS)
                    if bati:
                        bati_out.add(tileid, bati)
            done = start + len(chunk)
            rate = done / max(1.0, time.time() - started)
            left = (len(coords) - done) / rate / 60
            print(f"  {done}/{len(coords)} ({raw_bytes / 1e6:.0f} Mo bruts, {rate:.1f} tuiles/s, reste ~{left:.0f} min)", flush=True)

    main_out.close()
    bati_out.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
