#!/usr/bin/env python3
"""
Fabrique `bdtopo.pmtiles` : les objets rares de la BD TOPO que les tuiles du Plan IGN ne
portent pas (héliports, piscicultures, conduites forcées, grottes, gares de triage,
échangeurs, tours de contrôle, stations-service, ports, terrils, tombeaux, cales de mise à
l'eau…), pour toute la France.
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
   de 150 m d'une station de la BD TOPO (même station, déjà dessinée). Les parcs de réservoirs
   et les champs d'antennes sont formés en regroupant réservoirs et antennes voisins.
4. tippecanoe découpe le tout en tuiles des niveaux 11 à 14, sans rien supprimer.

Usage :
    python3 scripts/bdtopo-tiles.py OUT_DIR [--bbox ouest,sud,est,nord] [--work-dir DIR]

Outils requis : tippecanoe (2.79 ou plus).
"""

from __future__ import annotations

import argparse
import json
import math
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

from tileset_dates import description

WFS = "https://data.geopf.fr/wfs/ows"
FUEL = (
    "https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/"
    "prix-des-carburants-en-france-flux-instantane-v2/exports/json?select=id,geom"
)
# Parcs de réservoirs : écart bord à bord maximal, nombre minimal de réservoirs, marge.
TANK_GAP_M = 80
TANK_FARM_MIN = 3
TANK_MARGIN_M = 10
# Champs d'antennes : écart maximal entre antennes, nombre minimal d'antennes, marge.
AERIAL_GAP_M = 150
AERIAL_FARM_MIN = 3
AERIAL_MARGIN_M = 20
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


def power_kind(nature_detaillee) -> str:
    """Même règle que `powerKind` dans bdtopo.ts."""
    n = nature_detaillee or ""
    if n.startswith("Centrale photovoltaïque"):
        return "solarFarm"
    if n == "Parc éolien":
        return "windFarm"
    if n == "Centrale hydroélectrique":
        return "hydroPower"
    if n == "Centrale thermique":
        return "thermalPower"
    return "powerStation"


# Tombeaux de la BD TOPO qui n'en sont pas : crématoriums et cimetières d'animaux.
NOT_TOMBS = ("Crématorium", "Cimetière animalier")


# Sémaphore qui n'est plus une station de signaux.
FORMER = re.compile(r"^ancien", re.I)
# Formes de radoub parmi les cales de la BD TOPO, d'après leur nom.
DRY_DOCK = re.compile(r"radoub|cale sèche", re.I)


def facility_kind(p: dict) -> str | None:
    if p.get("nature") == "Surveillance maritime":
        former = FORMER.search(p.get("toponyme") or "")
        return "semaphore" if p.get("nature_detaillee") == "Sémaphore" and not former else None
    if p.get("nature_detaillee") == "Pêcherie":
        return None
    if p.get("nature") == "Tombeau":
        return None if p.get("nature_detaillee") in NOT_TOMBS else "tomb"
    if p.get("nature") == "Centrale électrique":
        return power_kind(p.get("nature_detaillee"))
    return FACILITY_KIND.get(p.get("nature"))


def transport_kind(p: dict) -> str | None:
    return TRANSPORT_DETAIL_KIND.get(p.get("nature_detaillee")) or TRANSPORT_KIND.get(p.get("nature"))


def ditch_kind(p: dict) -> str | None:
    """Même règle que `ditchKind` dans bdtopo.ts."""
    if float(p.get("position_par_rapport_au_sol") or 0) < 0:
        return None
    return "ditchDry" if p.get("persistance") in ("Intermittent", "Sec") else "ditch"


# Mêmes requêtes que `QUERIES` dans `src/map/dtm50/bdtopo.ts`.
QUERIES = [
    ("aerodrome", ["nature"], "nature='Héliport'", lambda p: "heliport"),
    (
        "zone_d_activite_ou_d_interet",
        ["nature", "nature_detaillee", "fictif", "toponyme"],
        "nature IN ('Aquaculture','Elevage','Usine de production d''eau potable','Stand de tir','Centrale électrique','Tombeau','Surveillance maritime')",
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
        "nature IN ('Grotte','Gouffre','Terril','Récif')",
        lambda p: {"Terril": "wasteHeap", "Récif": "reef"}.get(p.get("nature"), "cave"),
    ),
    ("detail_hydrographique", ["nature_detaillee"], "nature_detaillee='Epave'", lambda p: "wreck"),
    (
        "equipement_de_transport",
        ["nature", "nature_detaillee", "numero", "fictif"],
        "nature IN ('Aire de triage','Tour de contrôle aérien','Port','Gare fret uniquement','Gare routière','Gare maritime')"
        " OR nature_detaillee IN ('Echangeur','Echangeur complet','Echangeur partiel','Station service')",
        transport_kind,
    ),
    (
        "construction_surfacique",
        ["nature", "toponyme"],
        "nature='Cale'",
        lambda p: "dryDock" if DRY_DOCK.search(p.get("toponyme") or "") else "slipway",
    ),
    ("construction_lineaire", ["nature", "nature_detaillee"], "nature_detaillee='Cale'", lambda p: "slipwayLine"),
    (
        "troncon_hydrographique",
        ["persistance", "position_par_rapport_au_sol"],
        "fosse=true AND nature NOT IN ('Conduit forcé','Conduit buse')",
        ditch_kind,
    ),
    (
        "zone_d_activite_ou_d_interet",
        ["nature", "nature_detaillee"],
        "nature='Divers industriel' AND nature_detaillee IN ('Entrepôt','Dépôt d''hydrocarbures')",
        lambda p: "depot",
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
                if kind == "semaphore" and p.get("toponyme"):
                    keep["nom"] = p["toponyme"]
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


def ring_area_centroid(ring: list) -> tuple[float, float, float]:
    """Aire (m², approchée) et centre d'un contour en degrés."""
    lat0 = math.radians(ring[0][1])
    kx, ky = 111_320 * math.cos(lat0), 110_574
    a = cx = cy = 0.0
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        c = x1 * y2 - x2 * y1
        a += c
        cx += (x1 + x2) * c
        cy += (y1 + y2) * c
    if abs(a) < 1e-18:
        xs, ys = zip(*ring)
        return 0.0, sum(xs) / len(xs), sum(ys) / len(ys)
    return abs(a / 2) * kx * ky, cx / (3 * a), cy / (3 * a)


def convex_hull(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    pts = sorted(set(points))
    if len(pts) < 3:
        return pts

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower: list = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper: list = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def read_all(type_name: str, props: list[str], cql: str, bbox: list[float] | None) -> list[dict]:
    """Tous les objets d'une requête, page par page."""
    if bbox:
        w, s, e, n = bbox
        cql = f"BBOX(geometrie,{s},{w},{n},{e}) AND ({cql})"
    features: list[dict] = []
    start = 0
    while True:
        page = get_page(type_name, props, cql, start).get("features", [])
        features += page
        log(f"  {type_name} : {start + len(page)} objets lus")
        if len(page) < PAGE:
            return features
        start += PAGE


def cluster_hulls(items: list[tuple[float, float, float, list]], gap_m: float, min_count: int, margin_m: float) -> list[list]:
    """
    Regroupe des objets (x, y en degrés, rayon en m, points du contour) dont l'écart bord à bord
    est d'au plus `gap_m` (union-find sur une grille d'environ 1 km) ; chaque groupe d'au moins
    `min_count` objets donne son enveloppe convexe élargie de `margin_m`, en contour fermé.
    """
    parent = list(range(len(items)))

    def root(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    cell = 0.01
    grid: dict[tuple[int, int], list[int]] = {}
    for i, (x, y, _, _) in enumerate(items):
        grid.setdefault((int(x // cell), int(y // cell)), []).append(i)
    for i, (x, y, r, _) in enumerate(items):
        k = math.cos(math.radians(y))
        cx, cy = int(x // cell), int(y // cell)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in grid.get((cx + dx, cy + dy), ()):
                    if j <= i:
                        continue
                    x2, y2, r2, _ = items[j]
                    d = math.hypot((x2 - x) * k, y2 - y) * 111_320
                    if d - r - r2 <= gap_m:
                        parent[root(j)] = root(i)
    groups: dict[int, list[int]] = {}
    for i in range(len(items)):
        groups.setdefault(root(i), []).append(i)

    rings = []
    for members in groups.values():
        if len(members) < min_count:
            continue
        pts = [p for i in members for p in items[i][3]]
        hull = convex_hull(pts)
        if not hull:
            continue
        mx = sum(p[0] for p in hull) / len(hull)
        my = sum(p[1] for p in hull) / len(hull)
        k = math.cos(math.radians(my))
        if len(hull) < 3:
            # Objets alignés (ou confondus) : carré autour du centre.
            hull = [(mx - 1e-6, my - 1e-6), (mx + 1e-6, my - 1e-6), (mx + 1e-6, my + 1e-6), (mx - 1e-6, my + 1e-6)]
        ring = []
        for x, y in hull:
            # Élargi de margin_m depuis le centre de l'enveloppe.
            dx, dy = (x - mx) * k * 111_320, (y - my) * 111_320
            d = math.hypot(dx, dy) or 1.0
            f = (d + margin_m) / d
            ring.append([round(mx + (x - mx) * f, 6), round(my + (y - my) * f, 6)])
        ring.append(ring[0])
        rings.append(ring)
    return rings


def write_areas(out, kind: str, rings: list[list]) -> int:
    for ring in rings:
        feature = {"type": "Feature", "properties": {KIND: kind}, "geometry": {"type": "Polygon", "coordinates": [ring]}}
        out.write(json.dumps(feature) + "\n")
    return len(rings)


def add_tank_farms(out, bbox: list[float] | None) -> int:
    """
    Parcs de réservoirs (Tank Farm, AM071, PO_1266 : contour L00210 et « Tank farm ») : la BD
    TOPO n'a que les réservoirs, un par un (dessinés en bâtiments par les tuiles du Plan IGN).
    Les réservoirs industriels à moins de TANK_GAP_M l'un de l'autre (bord à bord, chacun pris
    comme un disque de même aire) forment un groupe ; un groupe d'au moins TANK_FARM_MIN
    réservoirs devient un parc, dont l'emprise est l'enveloppe convexe des réservoirs élargie de
    TANK_MARGIN_M.
    """
    tanks = []  # (x, y, rayon m, points du contour)
    for f in read_all("reservoir", ["nature"], "nature='Réservoir industriel'", bbox):
        g = f.get("geometry") or {}
        polys = g.get("coordinates") or []
        if g.get("type") == "Polygon":
            polys = [polys]
        elif g.get("type") != "MultiPolygon":
            continue
        for poly in polys:
            ring = [tuple(c[:2]) for c in poly[0]]
            if len(ring) < 4:
                continue
            area, x, y = ring_area_centroid(ring[:-1])
            tanks.append((x, y, math.sqrt(area / math.pi), ring))
    return write_areas(out, "tankFarm", cluster_hulls(tanks, TANK_GAP_M, TANK_FARM_MIN, TANK_MARGIN_M))


def add_aerial_farms(out, bbox: list[float] | None) -> int:
    """
    Champs d'antennes (Aerial Farm, AT012, PO_0253 : contour L00210 et « Aerial farm ») : la BD
    TOPO n'a que les antennes, une par une. Les antennes-relais de téléphonie sont écartées :
    plusieurs opérateurs sur des toits voisins ne font pas un champ d'antennes. Les autres
    antennes (émetteurs, stations radio, tours hertziennes) à moins de AERIAL_GAP_M l'une de
    l'autre forment un groupe ; un groupe d'au moins AERIAL_FARM_MIN antennes devient un champ,
    d'emprise l'enveloppe convexe élargie de AERIAL_MARGIN_M.
    """
    antennas = []
    for f in read_all("construction_ponctuelle", ["nature", "nature_detaillee"], "nature='Antenne'", bbox):
        p = f.get("properties") or {}
        if p.get("nature_detaillee") not in (None, "Tour hertzienne"):
            continue
        g = f.get("geometry") or {}
        if g.get("type") != "Point":
            continue
        x, y = g["coordinates"][:2]
        antennas.append((x, y, 0.0, [(x, y)]))
    return write_areas(out, "aerialFarm", cluster_hulls(antennas, AERIAL_GAP_M, AERIAL_FARM_MIN, AERIAL_MARGIN_M))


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
        counts["tankFarm (groupes de réservoirs)"] = add_tank_farms(out, bbox)
        counts["aerialFarm (groupes d'antennes)"] = add_aerial_farms(out, bbox)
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
            f"--description={description(counts=counts)}",
            "--layer=bdtopo", "--read-parallel", str(geojson),
        ],
        check=True,
    )
    log(f"  bdtopo.pmtiles : {output.stat().st_size / 1e3:.0f} ko")


if __name__ == "__main__":
    main()
