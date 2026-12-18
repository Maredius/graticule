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

Usage :
    python3 scripts/plan-ign-tiles.py OUT_DIR [--bbox OUEST,SUD,EST,NORD] [--workers 8]
"""

from __future__ import annotations

import argparse
import concurrent.futures
import gzip
import math
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

URL = "https://data.geopf.fr/tms/1.0.0/PLAN.IGN/{z}/{x}/{y}.pbf"
USER_AGENT = "graticule-plan-ign-tiles (https://github.com/Maredius/graticule)"

# Pilote : Creuse, Indre et Cher (et leurs abords).
DEFAULT_BBOX = (0.8, 45.6, 3.1, 47.7)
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


def write_pmtiles(path: Path, tiles: dict[tuple[int, int, int], bytes], bbox, zooms, name: str) -> None:
    entries = sorted((zxy_to_tileid(z, x, y), data) for (z, x, y), data in tiles.items() if data)
    with open(path, "wb") as f:
        writer = Writer(f)
        for tileid, data in entries:
            writer.write_tile(tileid, gzip.compress(data, 9, mtime=0))
        west, south, east, north = bbox
        writer.finalize(
            {
                "tile_type": TileType.MVT,
                "tile_compression": Compression.GZIP,
                "min_zoom": min(zooms),
                "max_zoom": max(zooms),
                "min_lon_e7": int(west * 1e7),
                "min_lat_e7": int(south * 1e7),
                "max_lon_e7": int(east * 1e7),
                "max_lat_e7": int(north * 1e7),
                "center_zoom": max(zooms),
                "center_lon_e7": int((west + east) / 2 * 1e7),
                "center_lat_e7": int((south + north) / 2 * 1e7),
            },
            {
                "name": name,
                "attribution": "© IGN — Plan IGN (Géoplateforme), Licence Ouverte Etalab 2.0",
                "bbox": list(bbox),
            },
        )
    print(f"{path.name} : {len(entries)} tuiles, {path.stat().st_size / 1e6:.1f} Mo", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--bbox", default=",".join(map(str, DEFAULT_BBOX)), help="ouest,sud,est,nord (degrés)")
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    bbox = tuple(float(v) for v in args.bbox.split(","))
    if len(bbox) != 4:
        parser.error("--bbox attend 4 valeurs")
    args.out_dir.mkdir(parents=True, exist_ok=True)

    coords = []
    for z in sorted(set(MAIN_ZOOMS) | set(BATI_ZOOMS)):
        x0, y0, x1, y1 = tile_range(bbox, z)
        coords += [(z, x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]
    print(f"{len(coords)} tuiles à copier (niveaux {min(MAIN_ZOOMS)} à {max(MAIN_ZOOMS)})", flush=True)

    tiles: dict[tuple[int, int, int], bytes] = {}
    raw_bytes = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(fetch, *c): c for c in coords}
        for i, fut in enumerate(concurrent.futures.as_completed(futures), 1):
            data = fut.result()
            tiles[futures[fut]] = data
            raw_bytes += len(data)
            if i % 1000 == 0 or i == len(coords):
                print(f"  {i}/{len(coords)} ({raw_bytes / 1e6:.0f} Mo bruts)", flush=True)

    main_tiles = {c: d for c, d in tiles.items() if c[0] in MAIN_ZOOMS}
    bati_tiles = {c: keep_layers(d, BATI_LAYERS) for c, d in tiles.items() if c[0] in BATI_ZOOMS and d}
    write_pmtiles(args.out_dir / "plan-ign.pmtiles", main_tiles, bbox, MAIN_ZOOMS, "Plan IGN")
    write_pmtiles(args.out_dir / "plan-ign-bati.pmtiles", bati_tiles, bbox, BATI_ZOOMS, "Plan IGN, bâtiments")
    return 0


if __name__ == "__main__":
    sys.exit(main())
