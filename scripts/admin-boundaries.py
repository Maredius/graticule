#!/usr/bin/env python3
"""Limites administratives ADMIN EXPRESS (COG CARTO, IGN) servies avec le site.

Le schéma des limites de la marge (DTM50 § 3.4.1.1) lisait les départements et les régions
en WFS sur data.geopf.fr à chaque feuille : environ 1,6 Mo pour une feuille du Centre, dont
1,2 Mo pour les contours entiers des régions. Ce script écrit un fichier par département
(`<dossier>/<code>.json`) et un index (`<dossier>/index.json`, emprises et noms des régions).

Rien n'est généralisé : les sommets sont ceux d'ADMIN EXPRESS, arrondis au millionième de
degré (~0,1 m). Les limites de région ne sont pas téléchargées : dans ADMIN EXPRESS, elles
suivent exactement les contours des départements (mêmes sommets). Chaque fichier de
département porte donc aussi les tronçons de son contour qui bordent une autre région ou
l'extérieur (champ `e`), chaînés en lignes continues.

Usage : python3 scripts/admin-boundaries.py public/dtm50/admin
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path

WFS = "https://data.geopf.fr/wfs/ows"
LAYER = "ADMINEXPRESS-COG-CARTO.LATEST"
DIGITS = 6


def get_features(type_name: str) -> list[dict]:
    params = {
        "SERVICE": "WFS",
        "VERSION": "2.0.0",
        "REQUEST": "GetFeature",
        "TYPENAMES": f"{LAYER}:{type_name}",
        "OUTPUTFORMAT": "application/json",
        "SRSNAME": "EPSG:4326",
        "COUNT": "1000",
    }
    url = f"{WFS}?{urllib.parse.urlencode(params)}"
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "graticule-admin-boundaries"})
            with urllib.request.urlopen(req, timeout=300) as res:
                return json.load(res)["features"]
        except Exception as err:  # noqa: BLE001 - réseau : nouvel essai
            print(f"{type_name} : essai {attempt + 1} en échec ({err})", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
    raise SystemExit(f"{type_name} : téléchargement impossible")


def polygons(geom: dict) -> list[list[list[list[float]]]]:
    if geom["type"] == "Polygon":
        return [geom["coordinates"]]
    if geom["type"] == "MultiPolygon":
        return geom["coordinates"]
    return []


def rounded(c: list[float]) -> tuple[float, float]:
    # Repli WFS en EPSG:4326 : ordre lon, lat (GeoJSON)
    return (round(c[0], DIGITS), round(c[1], DIGITS))


def edge(a: tuple[float, float], b: tuple[float, float]) -> tuple:
    return (a, b) if a <= b else (b, a)


def region_runs(ring: list[tuple[float, float]], on_border) -> list[list[tuple[float, float]]]:
    """Tronçons continus du contour fermé `ring` dont les arêtes vérifient `on_border`."""
    n = len(ring) - 1  # dernier point = premier
    if n < 2:
        return []
    flags = [on_border(edge(ring[i], ring[i + 1])) for i in range(n)]
    if all(flags):
        return [ring]
    if not any(flags):
        return []
    start = flags.index(False)  # départ sur une arête hors limite : aucun tronçon coupé en deux
    runs: list[list[tuple[float, float]]] = []
    cur: list[tuple[float, float]] = []
    for k in range(1, n + 1):
        i = (start + k) % n
        if flags[i]:
            if not cur:
                cur = [ring[i]]
            cur.append(ring[i + 1])
        elif cur:
            runs.append(cur)
            cur = []
    if cur:
        runs.append(cur)
    return runs


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("out_dir", type=Path)
    args = ap.parse_args()

    deps = get_features("departement")
    regs = get_features("region")
    if len(deps) < 90 or len(regs) < 13:
        raise SystemExit(f"réponse incomplète : {len(deps)} départements, {len(regs)} régions")

    region_names = {str(r["properties"].get("code_insee") or ""): r["properties"].get("nom_officiel") or "" for r in regs}

    shapes = []
    edges_by_region: dict[str, Counter] = {}
    for f in deps:
        p = f["properties"]
        polys = [[[rounded(c) for c in ring] for ring in poly] for poly in polygons(f["geometry"])]
        region = str(p.get("code_insee_de_la_region") or "")
        cnt = edges_by_region.setdefault(region, Counter())
        for poly in polys:
            for ring in poly:
                for a, b in zip(ring, ring[1:]):
                    cnt[edge(a, b)] += 1
        shapes.append((str(p.get("code_insee") or ""), p.get("nom_officiel") or "", region, polys))

    args.out_dir.mkdir(parents=True, exist_ok=True)
    index = []
    for code, name, region, polys in shapes:
        if not code or not polys:
            continue
        cnt = edges_by_region[region]
        # Arête vue une seule fois parmi les départements de la région : limite de région.
        border = lambda e: cnt[e] == 1  # noqa: E731
        runs = [run for poly in polys for ring in poly for run in region_runs(ring, border)]
        pts = [c for poly in polys for ring in poly for c in ring]
        bbox = [min(c[0] for c in pts), min(c[1] for c in pts), max(c[0] for c in pts), max(c[1] for c in pts)]
        data = {"c": code, "n": name, "r": region, "p": polys, "e": runs}
        (args.out_dir / f"{code}.json").write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
        index.append({"c": code, "b": bbox})

    out = {
        "source": "IGN, ADMIN EXPRESS COG CARTO (Licence ouverte 2.0)",
        "generated": time.strftime("%Y-%m-%d"),
        "regions": region_names,
        "departements": index,
    }
    (args.out_dir / "index.json").write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    print(f"{len(index)} départements, {len(region_names)} régions écrits dans {args.out_dir}")


if __name__ == "__main__":
    main()
