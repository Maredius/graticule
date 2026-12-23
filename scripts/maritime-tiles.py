#!/usr/bin/env python3
"""
Fabrique `maritime.pmtiles` : les objets maritimes du Shom que ni les tuiles du Plan IGN ni la
BD TOPO ne portent, pour toute la France (outre-mer compris).

Sources (WFS du Shom, `https://services.data.shom.fr/INSPIRE/wfs`, objets codés en S-57) :
- épaves répertoriées par le Shom, licence CC BY-SA ;
- réglementation de la navigation (mouillages, cultures marines, garde-côtes), balisage
  maritime (stations de signaux, ducs-d'albe, pieux, plates-formes) et informations portuaires
  (stations de sauvetage, chantiers navals, docks flottants), Licence Ouverte 2.0.
Le fichier entier est donc diffusé sous licence CC BY-SA.

Règles du catalogue DTM50 appliquées ici, une fois pour toutes (cartes au 1:50 000) :
- épaves (PO_1703) : seules celles qui ne sont pas toujours submergées sont gardées ;
- mouillage de moins de 62 500 m² : réduit à un point (SPO_072) ;
- symboles de même nature qui se toucheraient : un seul est gardé (SPO_063) ;
- écritures de même nature à moins de 2,5 mm : une seule, au pluriel (LPO_031).

Chaque objet porte `dtm50_maritime` (sa représentation, voir `src/map/dtm50/maritime.ts`) et, s'il
est écrit, `texte`. Les emprises n'ont que leur contour : leur écriture et leur symbole sont un
point à part, pour ne pas être répétés dans chaque tuile.

Usage :
    python3 scripts/maritime-tiles.py OUT_DIR [--work-dir DIR]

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
from collections import Counter
from pathlib import Path

from tileset_dates import description

SHOM = "https://services.data.shom.fr/INSPIRE/wfs"
IGN = "https://data.geopf.fr/wfs/ows"
KIND = "dtm50_maritime"
MIN_ZOOM = 11
MAX_ZOOM = 14
# 1 mm au 1:50 000, en mètres.
MM = 50
LABEL_GAP_M = 2.5 * MM
# Surface en deçà de laquelle un mouillage est représenté en point (SPO_072).
ANCHORAGE_MIN_M2 = 62_500
# Écart en deçà duquel un objet du Shom est celui de la BD TOPO, déjà dessiné.
SAME_M = {"wreck": 200, "station": 500}
# Emprise aquacole de la BD TOPO assez grande pour représenter le site du Shom qui la contient.
MARICULTURE_KNOWN_MIN_M2 = 1_000

NAV = "REGLEMENTATION_NAVIGATION_BDD_WFS"
BALISAGE = "BALISAGE_BDD_WFS"
PORTS = "INFORMATIONS_PORTUAIRES_BDD_WFS"

# Largeur du symbole (mm) et écriture au singulier et au pluriel des objets en point.
SYMBOL_MM = {"wreck": 3.4, "anchorage": 2.1, "station": 0.8, "dolphin": 0.8, "pile": 0.8, "platform": 1.2, "shipyard": 0.8, "mariculture": 0.8}
PLURAL = {
    "duc-d'albe": "ducs-d'albe",
    "pieu": "pieux",
    "plate-forme": "plates-formes",
    "chantier naval": "chantiers navals",
    "échelle de marée": "échelles de marée",
    "marégraphe": "marégraphes",
    "station de sauvetage": "stations de sauvetage",
}

# Stations de signaux (Maritime Signal Station BB155, PO_1868) : CATSIT (trafic) et CATSIW
# (avertissement) de S-57, vers les types de station du DGIF.
TRAFFIC_STATION = {
    "1": "station de contrôle du port",
    "2": "station de contrôle du port",
    "3": "signaux de port",
    "4": "signaux d'accostage",
    "5": "signaux de bassin",
    "6": "signaux d'écluse",
    "7": "signaux de barrage",
    "8": "signaux de pont",
    "10": "signaux de trafic",
}
WARNING_STATION = {
    "6": "signaux météorologiques",
    "7": "signaux de tempête",
    "10": "marégraphe",
    "11": "signaux de courant",
    "12": "marégraphe",
    "13": "échelle de marée",
}

EMERGED = re.compile(r"découvr|\bémerg|à fleur d'eau|échoué|visibles? à (?:marée|mer) basse|hors d'eau", re.I)
GONE = re.compile(
    r"n'est plus découvr|rarement découvr|pas d'objet découvr|pas de présence|ne représente plus|dispersée|disparu|enlevée|renflou|enfoui",
    re.I,
)


def log(msg: str) -> None:
    print(msg, flush=True)


def get_json(url: str, params: dict) -> dict:
    data = urllib.parse.urlencode(params)
    for attempt in range(6):
        try:
            with urllib.request.urlopen(f"{url}?{data}", timeout=180) as r:
                return json.load(r)
        except Exception as err:  # réseau, 429, 5xx : nouvel essai après une pause
            log(f"  essai {attempt + 1} en échec ({err}), nouvelle tentative")
            time.sleep(5 * (attempt + 1))
    sys.exit(f"WFS injoignable : {params.get('TYPENAMES')}")


def shom(type_name: str) -> list[dict]:
    """Tous les objets d'une couche du Shom (quelques milliers au plus)."""
    page = get_json(SHOM, {
        "SERVICE": "WFS", "VERSION": "2.0.0", "REQUEST": "GetFeature", "TYPENAMES": type_name,
        "OUTPUTFORMAT": "application/json", "SRSNAME": "EPSG:4326", "COUNT": "50000",
    })
    features = [f for f in page["features"] if f.get("geometry")]
    log(f"  {type_name} : {len(features)} objets")
    total = page.get("totalFeatures") or page.get("numberMatched")
    if isinstance(total, int) and total > len(page["features"]):
        sys.exit(f"Lecture incomplète : {type_name}")
    if not features:
        sys.exit(f"Couche vide : {type_name}")
    return features


def bdtopo(type_name: str, props: str, cql: str) -> list[dict]:
    out: list[dict] = []
    while True:
        page = get_json(IGN, {
            "SERVICE": "WFS", "VERSION": "2.0.0", "REQUEST": "GetFeature", "TYPENAMES": f"BDTOPO_V3:{type_name}",
            "OUTPUTFORMAT": "application/json", "SRSNAME": "CRS:84", "PROPERTYNAME": props, "CQL_FILTER": cql,
            "SORTBY": "cleabs", "COUNT": "5000", "STARTINDEX": str(len(out)),
        }).get("features", [])
        out += page
        if len(page) < 5000:
            return out


# --- Géométrie -------------------------------------------------------------------------------


def distance_m(a, b) -> float:
    return math.hypot((a[0] - b[0]) * math.cos(math.radians(a[1])), a[1] - b[1]) * 111_320


def polygons(geom: dict) -> list[list]:
    if geom["type"] == "Polygon":
        return [geom["coordinates"]]
    return geom["coordinates"] if geom["type"] == "MultiPolygon" else []


def in_ring(x: float, y: float, ring: list) -> bool:
    inside = False
    for (x1, y1, *_), (x2, y2, *_) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def in_polygon(x: float, y: float, rings: list) -> bool:
    return in_ring(x, y, rings[0]) and not any(in_ring(x, y, hole) for hole in rings[1:])


def area_and_centre(ring: list) -> tuple[float, tuple[float, float]]:
    """Aire (m²) et point intérieur : le centre de gravité, ou à défaut le milieu de la plus
    large traversée du contour à sa hauteur."""
    x0, y0 = ring[0][0], ring[0][1]
    kx, ky = 111_320 * math.cos(math.radians(y0)), 110_574
    pts = [((p[0] - x0) * kx, (p[1] - y0) * ky) for p in ring]
    a = cx = cy = 0.0
    for (xa, ya), (xb, yb) in zip(pts, pts[1:] + pts[:1]):
        c = xa * yb - xb * ya
        a += c
        cx += (xa + xb) * c
        cy += (ya + yb) * c
    if abs(a) < 1e-6:
        return 0.0, (x0, y0)
    x, y = x0 + cx / (3 * a) / kx, y0 + cy / (3 * a) / ky
    if not in_ring(x, y, ring):
        cuts = sorted(
            (p[0] + (q[0] - p[0]) * (y - p[1]) / (q[1] - p[1]))
            for p, q in zip(ring, ring[1:] + ring[:1])
            if (p[1] > y) != (q[1] > y)
        )
        spans = [(b - s, (s + b) / 2) for s, b in zip(cuts[::2], cuts[1::2])]
        if spans:
            x = max(spans)[1]
    return abs(a) / 2, (x, y)


class Near:
    """Recherche de voisins sur une grille d'environ 1 km."""

    CELL = 0.01

    def __init__(self, points=()):
        self.grid: dict[tuple[int, int], list] = {}
        for p in points:
            self.add(p)

    def _cell(self, p) -> tuple[int, int]:
        return math.floor(p[0] / self.CELL), math.floor(p[1] / self.CELL)

    def add(self, p, value=None) -> None:
        self.grid.setdefault(self._cell(p), []).append((p, value))

    def within(self, p, radius_m: float) -> list:
        cx, cy = self._cell(p)
        nx = math.ceil(radius_m / 111_320 / max(0.05, math.cos(math.radians(p[1]))) / self.CELL)
        ny = math.ceil(radius_m / 111_320 / self.CELL)
        return [
            (q, v)
            for i in range(cx - nx, cx + nx + 1)
            for j in range(cy - ny, cy + ny + 1)
            for q, v in self.grid.get((i, j), ())
            if distance_m(p, q) <= radius_m
        ]


def bdtopo_points(features: list[dict]) -> Near:
    pts = []
    for f in features:
        g = f["geometry"]
        if g["type"] == "Point":
            pts.append(g["coordinates"][:2])
        else:
            pts += [area_and_centre(rings[0])[1] for rings in polygons(g)]
    return Near(pts)


# --- Sélection -------------------------------------------------------------------------------


def on_foreshore(points: list) -> set:
    """Points situés sur l'estran de la BD TOPO, par lots de 25."""
    found = set()
    for i in range(0, len(points), 25):
        batch = points[i:i + 25]
        multi = ",".join(f"({y} {x})" for x, y in batch)
        zones = bdtopo("zone_d_estran", "cleabs,geometrie", f"INTERSECTS(geometrie,MULTIPOINT({multi}))")
        rings = [r for z in zones for r in polygons(z["geometry"])]
        found.update(p for p in batch if any(in_polygon(p[0], p[1], r) for r in rings))
    return found


def exposed_wrecks(features: list[dict], foreshore=on_foreshore) -> list[tuple[float, float]]:
    """
    Épaves qui ne sont pas toujours submergées (PO_1703). `brassiage` est la hauteur d'eau
    au-dessus de l'épave au zéro hydrographique : négative ou nulle, l'épave découvre. Sans
    brassiage, elle est gardée si le Shom la décrit découvrante ou si elle est sur l'estran.
    """
    kept, unknown = [], []
    for f in features:
        p = f["properties"]
        xy = tuple(f["geometry"]["coordinates"][:2])
        depth = p.get("brassiage")
        text = p.get("caract_obj") or ""
        if depth is not None:
            if depth <= 0:
                kept.append(xy)
        elif GONE.search(text):
            continue
        elif EMERGED.search(text):
            kept.append(xy)
        else:
            unknown.append(xy)
    shore = foreshore(unknown)
    log(f"  épaves : {len(kept)} découvrantes, {len(shore)} sur l'estran, sur {len(features)}")
    return kept + [p for p in unknown if p in shore]


def station_text(p: dict) -> str | None:
    for code in str(p.get("catsit") or "").split(","):
        if code in TRAFFIC_STATION:
            return TRAFFIC_STATION[code]
    for code in str(p.get("catsiw") or "").split(","):
        if code in WARNING_STATION:
            return WARNING_STATION[code]
    return None


def coastguard_text(p: dict) -> str:
    name = (p.get("objnam") or "").strip()
    if "MRCC" in (p.get("inform") or "") + (p.get("ninfom") or ""):
        return name if re.search(r"cross|mrcc", name, re.I) else f"CROSS {name}".strip()
    return f"{name} (surveillance maritime)" if name else "surveillance maritime"


def anchorage_name(p: dict) -> str | None:
    """Nom d'un mouillage ; un simple numéro de poste n'en est pas un."""
    name = (p.get("objnam") or "").strip()
    return name if re.search(r"[^\W\d_]{3}", name) else None


def thin(items: list[tuple[str, tuple, str | None]]) -> list[tuple[str, tuple, str | None]]:
    """Symboles en contact (SPO_063) : un seul gardé, les objets nommés d'abord ; puis une seule
    écriture par groupe de même nature (LPO_031), au pluriel."""
    kept: list[list] = []
    symbols: dict[str, Near] = {}
    for kind, xy, text in sorted(items, key=lambda it: (it[0], it[2] is None, it[2] or "", it[1])):
        near = symbols.setdefault(kind, Near())
        if near.within(xy, (SYMBOL_MM[kind] + 0.2) * MM):
            continue
        near.add(xy)
        kept.append([kind, xy, text])
    labels = Near()
    for item in kept:
        if item[2] not in PLURAL:
            continue
        same = [other for _, other in labels.within(item[1], LABEL_GAP_M) if other[3] == item[2]]
        if same:
            same[0][2] = PLURAL[same[0][3]]
            item[2] = None
        else:
            item.append(item[2])
            labels.add(item[1], item)
    return [(it[0], it[1], it[2]) for it in kept]


# --- Assemblage ------------------------------------------------------------------------------


def collect() -> tuple[list, list]:
    """Objets en point (nature, position, écriture) et emprises (nature, anneaux)."""
    points: list[tuple[str, tuple, str | None]] = []
    areas: list[tuple[str, list]] = []

    # Épaves (BD180, PO_1703), hors celles de la BD TOPO.
    known = bdtopo_points(bdtopo("detail_hydrographique", "cleabs,geometrie", "nature_detaillee='Epave'"))
    for xy in exposed_wrecks(shom("EPAVES_BDD_WFS:wrecks")):
        if not known.within(xy, SAME_M["wreck"]):
            points.append(("wreck", xy, None))

    # Mouillages (BB010) : zones (ACHARE) et postes (ACHBRT), sauf hors service (STATUS 4).
    for layer in ("achare_point", "achare_polygon", "achbrt_point", "achbrt_polygon"):
        for f in shom(f"{NAV}:{layer}"):
            p, g = f["properties"], f["geometry"]
            if "4" in str(p.get("status") or "").split(","):
                continue
            name = anchorage_name(p)
            if g["type"] == "Point":
                points.append(("anchorage", tuple(g["coordinates"][:2]), name))
            for rings in polygons(g):
                area, centre = area_and_centre(rings[0])
                points.append(("anchorage", centre, name))
                if area >= ANCHORAGE_MIN_M2:
                    areas.append(("anchorageArea", rings))

    # Stations de signaux (BB155), hors sémaphores de la BD TOPO.
    known = bdtopo_points(bdtopo("zone_d_activite_ou_d_interet", "cleabs,geometrie", "nature='Surveillance maritime'"))
    stations = [(f, station_text(f["properties"])) for layer in ("sistat", "sistaw") for f in shom(f"{BALISAGE}:{layer}")]
    stations += [(f, "station de sauvetage") for f in shom(f"{PORTS}:rscsta_point")]
    for f in shom(f"{NAV}:cgusta_point"):
        if not known.within(f["geometry"]["coordinates"][:2], SAME_M["station"]):
            stations.append((f, coastguard_text(f["properties"])))
    for f, text in stations:
        if text:
            points.append(("station", tuple(f["geometry"]["coordinates"][:2]), text))

    # Ducs-d'albe (BB080) et pieux d'amarrage (MORFAC, CATMOR 1, 2 et 5), pieux (BD100),
    # plates-formes en mer (BD115).
    for f in shom(f"{BALISAGE}:morfac"):
        if f["properties"].get("catmor") in (1, 2, 5) and f["geometry"]["type"] == "Point":
            points.append(("dolphin", tuple(f["geometry"]["coordinates"][:2]), "duc-d'albe"))
    for f in shom(f"{BALISAGE}:pilpnt"):
        points.append(("pile", tuple(f["geometry"]["coordinates"][:2]), "pieu"))
    for f in shom(f"{BALISAGE}:ofsplf"):
        points.append(("platform", tuple(f["geometry"]["coordinates"][:2]), "plate-forme"))

    # Cultures marines (BH050), hors sites que la BD TOPO porte déjà (pêcheries, piscicultures) :
    # une seule écriture par groupe d'emprises voisines, sur la plus grande.
    drawn = Near()
    for f in bdtopo("zone_d_activite_ou_d_interet", "cleabs,geometrie", "nature='Aquaculture'"):
        for rings in polygons(f["geometry"]):
            area, centre = area_and_centre(rings[0])
            drawn.add(centre, (area, rings))
    sites = []
    for layer in ("marcul_point", "marcul_polygon"):
        for f in shom(f"{NAV}:{layer}"):
            g = f["geometry"]
            if "4" in str(f["properties"].get("status") or "").split(","):
                continue
            if g["type"] == "Point":
                xy = tuple(g["coordinates"][:2])
                if not any(in_polygon(*xy, r) for _, (_, r) in drawn.within(xy, 2_000)):
                    points.append(("mariculture", xy, "cultures marines"))
            for rings in polygons(g):
                area, centre = area_and_centre(rings[0])
                if any(
                    in_polygon(*centre, r) or (a >= MARICULTURE_KNOWN_MIN_M2 and in_polygon(*q, rings))
                    for q, (a, r) in drawn.within(centre, 2_000)
                ):
                    continue
                sites.append((area, centre))
                areas.append(("maricultureArea", rings))
    labels = Near()
    for area, centre in sorted(sites, key=lambda s: -s[0]):
        # Rayon du disque de même aire : les deux emprises sont voisines si leurs bords le sont.
        r = math.sqrt(area / math.pi)
        if not any(distance_m(centre, q) - r - rq <= LABEL_GAP_M for q, rq in labels.within(centre, 6_000)):
            labels.add(centre, r)
            points.append(("label", centre, "cultures marines"))

    # Chantiers navals (BB241, CATHAF 9) et docks flottants (BB199).
    for layer in ("hrbfac_point", "hrbfac_polygon"):
        for f in shom(f"{PORTS}:{layer}"):
            if "9" not in str(f["properties"].get("cathaf") or "").split(","):
                continue
            g = f["geometry"]
            if g["type"] == "Point":
                points.append(("shipyard", tuple(g["coordinates"][:2]), "chantier naval"))
            for rings in polygons(g):
                areas.append(("shipyardArea", rings))
                points.append(("label", area_and_centre(rings[0])[1], "chantier naval"))
    for f in shom(f"{PORTS}:flodoc_polygon"):
        for rings in polygons(f["geometry"]):
            areas.append(("floatingDock", rings))
            points.append(("label", area_and_centre(rings[0])[1], "dock flottant"))

    symbols = thin([p for p in points if p[0] != "label"])
    return symbols + [p for p in points if p[0] == "label"], areas


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--work-dir", type=Path, help="répertoire de travail (défaut : temporaire)")
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    work = args.work_dir or Path(tempfile.mkdtemp(prefix="maritime-tiles-"))
    work.mkdir(parents=True, exist_ok=True)

    points, areas = collect()
    geojson = work / "maritime.geojsonl"
    with geojson.open("w", encoding="utf-8") as out:
        def write(kind: str, geometry: dict, text: str | None = None) -> None:
            props = {KIND: kind, **({"texte": text} if text else {})}
            out.write(json.dumps({"type": "Feature", "properties": props, "geometry": geometry}, ensure_ascii=False) + "\n")

        for kind, (x, y), text in points:
            write(kind, {"type": "Point", "coordinates": [round(x, 6), round(y, 6)]}, text)
        for kind, rings in areas:
            write(kind, {"type": "Polygon", "coordinates": [[[round(c[0], 6), round(c[1], 6)] for c in r] for r in rings]})
    counts = Counter([p[0] for p in points] + [a[0] for a in areas])
    log("  " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items())))
    output = args.out_dir / "maritime.pmtiles"
    subprocess.run(
        [
            "tippecanoe", "--force", f"--output={output}",
            f"--minimum-zoom={MIN_ZOOM}", f"--maximum-zoom={MAX_ZOOM}",
            "--no-tile-size-limit", "--no-feature-limit", "--drop-rate=1", "--no-tiny-polygon-reduction",
            "--no-tile-stats", "--quiet", f"--temporary-directory={work}",
            "--attribution=© Shom (CC BY-SA)", f"--description={description(counts=counts)}",
            "--layer=maritime", "--read-parallel", str(geojson),
        ],
        check=True,
    )
    log(f"  maritime.pmtiles : {output.stat().st_size / 1e3:.0f} ko")


if __name__ == "__main__":
    main()
