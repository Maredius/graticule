#!/usr/bin/env python3
"""
Fabrique `bdtopo.pmtiles` : les objets rares de la BD TOPO que les tuiles du Plan IGN ne
portent pas (héliports, piscicultures, conduites forcées, grottes, gares de triage,
échangeurs, tours de contrôle, stations-service, ports, terrils…), pour toute la France.
La BD TOPO ne recense qu'environ 230 stations-service : les autres (près de 10 000) viennent
des données publiques des prix des carburants (ministère de l'Économie, Licence Ouverte).

Le fichier est lu par `src/map/dtm50/bdtopo.ts` à la place du WFS de la Géoplateforme : la
carte n'envoie plus de requête WFS pour ces objets. Sans le fichier (développement local),
elle les lit encore sur le WFS, avec les mêmes filtres.

1. Chaque requête de `QUERIES` est lue sur le WFS (`BDTOPO_V3:…`), par pages de 5 000 objets
   triées par identifiant. Il y en a environ 27 000 en tout (5,5 Mo de tuiles).
2. Chaque objet reçoit sa représentation (attribut `dtm50_bdtopo`, mêmes règles que
   `bdtopo.ts`), et seuls les attributs utiles sont gardés : `fictif` (emprise calculée, non
   dessinée) et `numero` (échangeurs).
3. Les stations-service des prix des carburants sont ajoutées en points, sauf celles à moins
   de 150 m d'une station de la BD TOPO (même station, déjà dessinée).
4. tippecanoe découpe le tout en tuiles des niveaux 11 à 14, sans rien supprimer.

Usage :
    python3 scripts/bdtopo-tiles.py OUT_DIR [--bbox ouest,sud,est,nord] [--work-dir DIR]

Outils requis : tippecanoe (2.79 ou plus).
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

WFS = "https://data.geopf.fr/wfs/ows"
FUEL = (
    "https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/"
    "prix-des-carburants-en-france-flux-instantane-v2/exports/json?select=id,geom"
)
# Distance en deçà de laquelle une station des prix des carburants est celle de la BD TOPO.
FUEL_SAME_M = 150
PAGE = 5000
MIN_ZOOM = 11
MAX_ZOOM = 14
KIND = "dtm50_bdtopo"

FACILITY_KIND = {
    "Aquaculture": "fishFarm",
    "Elevage": "livestock",
    "Usine de production d'eau potable": "waterwork",
    "Stand de tir": "firingRange",
}

TRANSPORT_KIND = {
    "Aire de triage": "railYard",
    "Tour de contrôle aérien": "controlTower",
    "Port": "port",
    "Gare fret uniquement": "freightStation",
    "Gare routière": "busStation",
    "Gare maritime": "ferryStation",
}

TRANSPORT_DETAIL_KIND = {
    "Echangeur": "interchange",
    "Echangeur complet": "interchange",
    "Echangeur partiel": "interchange",
    "Station service": "fuelStation",
}


def facility_kind(p: dict) -> str | None:
    if p.get("nature_detaillee") == "Pêcherie":
        return None
    return FACILITY_KIND.get(p.get("nature"))


def transport_kind(p: dict) -> str | None:
    return TRANSPORT_DETAIL_KIND.get(p.get("nature_detaillee")) or TRANSPORT_KIND.get(p.get("nature"))


# Mêmes requêtes que `QUERIES` dans `src/map/dtm50/bdtopo.ts`.
QUERIES = [
    ("aerodrome", ["nature"], "nature='Héliport'", lambda p: "heliport"),
    (
        "zone_d_activite_ou_d_interet",
        ["nature", "nature_detaillee"],
        "nature IN ('Aquaculture','Elevage','Usine de production d''eau potable','Stand de tir')",
        facility_kind,
    ),
    (
        "troncon_hydrographique",
        ["nature", "position_par_rapport_au_sol"],
        "nature='Conduit forcé'",
        lambda p: "penstockBuried" if float(p.get("position_par_rapport_au_sol") or 0) < 0 else "penstock",
    ),
    (
        "detail_orographique",
        ["nature"],
        "nature IN ('Grotte','Gouffre','Terril')",
        lambda p: "wasteHeap" if p.get("nature") == "Terril" else "cave",
    ),
    (
        "equipement_de_transport",
        ["nature", "nature_detaillee", "numero", "fictif"],
        "nature IN ('Aire de triage','Tour de contrôle aérien','Port','Gare fret uniquement','Gare routière','Gare maritime')"
        " OR nature_detaillee IN ('Echangeur','Echangeur complet','Echangeur partiel','Station service')",
        transport_kind,
    ),
]


def log(msg: str) -> None:
    print(msg, flush=True)


def get_page(type_name: str, props: list[str], cql: str, start: int) -> dict:
    query = {
        "SERVICE": "WFS",
        "VERSION": "2.0.0",
        "REQUEST": "GetFeature",
        "TYPENAMES": f"BDTOPO_V3:{type_name}",
        "OUTPUTFORMAT": "application/json",
        "SRSNAME": "CRS:84",
        "PROPERTYNAME": ",".join([*props, "cleabs", "geometrie"]),
        "CQL_FILTER": cql,
        "SORTBY": "cleabs",
        "COUNT": str(PAGE),
        "STARTINDEX": str(start),
    }
    url = f"{WFS}?{urllib.parse.urlencode(query)}"
    for attempt in range(6):
        try:
            with urllib.request.urlopen(url, timeout=180) as r:
                return json.load(r)
        except Exception as err:  # réseau, 429, 5xx : nouvel essai après une pause
            log(f"  essai {attempt + 1} en échec ({err}), nouvelle tentative")
            time.sleep(5 * (attempt + 1))
    sys.exit(f"WFS injoignable : {type_name} à partir de {start}")


def flat(coords):
    """Coordonnées sans altitude (tippecanoe n'en veut pas), arrondies au décimètre."""
    if isinstance(coords[0], (int, float)):
        return [round(coords[0], 6), round(coords[1], 6)]
    return [flat(c) for c in coords]


def first_point(coords) -> tuple[float, float]:
    while not isinstance(coords[0], (int, float)):
        coords = coords[0]
    return coords[0], coords[1]


def fetch(out, bbox: list[float] | None, fuel_points: list[tuple[float, float]]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for type_name, props, cql, classify in QUERIES:
        if bbox:
            w, s, e, n = bbox
            cql = f"BBOX(geometrie,{s},{w},{n},{e}) AND ({cql})"
        start = 0
        while True:
            page = get_page(type_name, props, cql, start)
            features = page.get("features", [])
            for f in features:
                p = f.get("properties") or {}
                kind = classify(p)
                if not kind or not f.get("geometry"):
                    continue
                keep = {KIND: kind}
                if p.get("fictif") is True:
                    keep["fictif"] = True
                if kind == "interchange" and p.get("numero"):
                    keep["numero"] = str(p["numero"])
                geom = f["geometry"]  # GeoJSON : lon, lat
                geom = {"type": geom["type"], "coordinates": flat(geom["coordinates"])}
                out.write(json.dumps({"type": "Feature", "properties": keep, "geometry": geom}, ensure_ascii=False))
                out.write("\n")
                counts[kind] = counts.get(kind, 0) + 1
                if kind == "fuelStation":
                    fuel_points.append(first_point(geom["coordinates"]))
            log(f"  {type_name} : {start + len(features)} objets lus")
            if len(features) < PAGE:
                break
            start += PAGE
    return counts


def get_json(url: str):
    for attempt in range(6):
        try:
            with urllib.request.urlopen(url, timeout=180) as r:
                return json.load(r)
        except Exception as err:
            log(f"  essai {attempt + 1} en échec ({err}), nouvelle tentative")
            time.sleep(5 * (attempt + 1))
    sys.exit(f"Injoignable : {url}")


def add_fuel_stations(out, bbox: list[float] | None, bdtopo: list[tuple[float, float]]) -> int:
    """Stations des prix des carburants absentes de la BD TOPO, en points."""
    cell = 0.01  # grille d'environ 1 km pour chercher les stations BD TOPO voisines
    grid: dict[tuple[int, int], list[tuple[float, float]]] = {}
    for lon, lat in bdtopo:
        grid.setdefault((int(lon // cell), int(lat // cell)), []).append((lon, lat))

    def known(lon: float, lat: float) -> bool:
        cx, cy = int(lon // cell), int(lat // cell)
        k = math.cos(math.radians(lat))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for x, y in grid.get((cx + dx, cy + dy), ()):
                    if math.hypot((x - lon) * k, y - lat) * 111_320 < FUEL_SAME_M:
                        return True
        return False

    added = 0
    for station in get_json(FUEL):
        g = station.get("geom") or {}
        lon, lat = g.get("lon"), g.get("lat")
        if lon is None or lat is None or (lon == 0 and lat == 0):
            continue
        if bbox and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
            continue
        if known(lon, lat):
            continue
        feature = {
            "type": "Feature",
            "properties": {KIND: "fuelStation"},
            "geometry": {"type": "Point", "coordinates": [round(lon, 6), round(lat, 6)]},
        }
        out.write(json.dumps(feature) + "\n")
        added += 1
    return added


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--bbox", help="essai sur une emprise : ouest,sud,est,nord (degrés)")
    parser.add_argument("--work-dir", type=Path, help="répertoire de travail (défaut : temporaire)")
    args = parser.parse_args()
    bbox = [float(v) for v in args.bbox.split(",")] if args.bbox else None

    args.out_dir.mkdir(parents=True, exist_ok=True)
    work = args.work_dir or Path(tempfile.mkdtemp(prefix="bdtopo-tiles-"))
    work.mkdir(parents=True, exist_ok=True)
    geojson = work / "bdtopo.geojsonl"
    fuel_points: list[tuple[float, float]] = []
    with geojson.open("w", encoding="utf-8") as out:
        counts = fetch(out, bbox, fuel_points)
        counts["fuelStation (prix des carburants)"] = add_fuel_stations(out, bbox, fuel_points)
    log("  " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items())))
    if not any(counts.values()):
        sys.exit("Aucun objet lu")
    output = args.out_dir / "bdtopo.pmtiles"
    subprocess.run(
        [
            "tippecanoe", "--force", f"--output={output}",
            f"--minimum-zoom={MIN_ZOOM}", f"--maximum-zoom={MAX_ZOOM}",
            # Rien n'est supprimé, à aucun niveau : ni points écartés aux petits niveaux
            # (--drop-rate=1), ni petites emprises fondues en carrés (tiny polygon reduction).
            "--no-tile-size-limit", "--no-feature-limit", "--drop-rate=1", "--no-tiny-polygon-reduction",
            "--no-tile-stats", "--quiet", f"--temporary-directory={work}",
            "--layer=bdtopo", "--read-parallel", str(geojson),
        ],
        check=True,
    )
    log(f"  bdtopo.pmtiles : {output.stat().st_size / 1e3:.0f} ko")


if __name__ == "__main__":
    main()
