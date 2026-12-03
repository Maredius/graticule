#!/usr/bin/env python3
"""
Fabrique les tuiles vectorielles des cultures (RPG) et des haies (BD HAIE) du simili DTM50.

Sorties : `rpg.pmtiles` et `haies.pmtiles`, lus par `src/map/dtm50/agri-tiles.ts`.

1. Les téléchargements de la Géoplateforme (https://data.geopf.fr/telechargement) sont listés
   dans les flux Atom de chaque ressource ; on garde la dernière édition GeoPackage de chaque
   zone (régions de métropole et départements d'outre-mer pour le RPG, France métropolitaine
   pour la BD HAIE).
2. Chaque archive 7z est téléchargée, décompressée, puis convertie en FlatGeobuf WGS 84 avec
   les seuls attributs utiles (ogr2ogr), et effacée aussitôt : le disque ne garde qu'une zone
   à la fois.
3. tippecanoe découpe le tout en tuiles des niveaux 11 à 14, sans rien supprimer (pas de limite
   de taille ni de nombre d'objets) et sans simplifier les sommets partagés par deux parcelles
   voisines (pas d'interstice entre elles).

Usage :
    python3 scripts/agri-tiles.py OUT_DIR [--only rpg|haies] [--zones R75,R84] [--keep]
    python3 scripts/agri-tiles.py OUT_DIR --from-files rpg=a.gpkg,b.gpkg haies=c.gpkg

Outils requis : curl, 7z, ogr2ogr / ogrinfo (GDAL), tippecanoe (2.79 ou plus).
"""

from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

FEED = "https://data.geopf.fr/telechargement/resource/{resource}?page={page}"
DOWNLOAD = "https://data.geopf.fr/telechargement/download/{resource}/{entry}/{entry}.7z"
SUBFEED = "https://data.geopf.fr/telechargement/resource/{resource}/{entry}"

MIN_ZOOM = 11
MAX_ZOOM = 14

DATASETS = {
    "rpg": {
        "resource": "RPG",
        # RPG_4-0__GPKG_LAMB93_R75_2025-01-01, RPG_4-0__GPKG_RGAF09UTM20_R01_2025-01-01…
        "entry": re.compile(r"RPG_(\d+)-(\d+)__GPKG_([A-Z0-9]+)_(R\d\d)_(\d{4}-\d{2}-\d{2})"),
        "layer_hint": "parcelle",
        # Livraison : RPG_Parcelles.gpkg et RPG_Ilots.gpkg (îlots, sans culture) ; seules les
        # parcelles servent.
        "file_hint": "parcelle",
        # Dialecte OGR SQL : la géométrie suit, et les noms (majuscules ou non) sont normalisés.
        "sql": "SELECT code_cultu AS code_cultu, code_group AS code_group FROM \"{layer}\"",
        "tippecanoe": ["--layer=rpg", "--include=code_cultu", "--include=code_group"],
    },
    "haies": {
        "resource": "BD-HAIE",
        # HAIE_2-0__GPKG_LAMB93_FXX_2024-03-15
        "entry": re.compile(r"HAIE_(\d+)-(\d+)__GPKG_([A-Z0-9]+)_(FXX)_(\d{4}-\d{2}-\d{2})"),
        "layer_hint": "haie",
        "file_hint": "haie",
        "sql": None,
        "tippecanoe": ["--layer=haies", "--exclude-all"],
    },
}


def log(msg: str) -> None:
    print(msg, flush=True)


def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "graticule-agri-tiles"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return res.read().decode("utf-8", "replace")


def latest_entries(name: str) -> list[str]:
    """Dernière édition GeoPackage de chaque zone, d'après les pages du flux Atom."""
    spec = DATASETS[name]
    seen: dict[str, tuple[tuple, str]] = {}
    # Flux Atom paginé par 10 (`gpf_dl:pagecount`), du plus ancien au plus récent : les
    # éditions GeoPackage ne sont que sur les dernières pages, il faut tout parcourir.
    page, pagecount = 1, None
    while pagecount is None or page <= pagecount:
        text = fetch_text(FEED.format(resource=spec["resource"], page=page))
        if pagecount is None:
            m = re.search(r'pagecount="(\d+)"', text)
            pagecount = int(m.group(1)) if m else 200
            log(f"  {spec['resource']} : {pagecount} pages")
        if "<entry" not in text:
            break
        for m in spec["entry"].finditer(text):
            major, minor, _crs, zone, date = m.groups()
            key = (date, int(major), int(minor))
            if zone not in seen or key > seen[zone][0]:
                seen[zone] = (key, m.group(0))
        page += 1
    entries = [entry for _, entry in sorted(seen.values(), key=lambda v: v[1])]
    if not entries:
        sys.exit(f"Aucune édition GeoPackage trouvée pour {spec['resource']}.")
    return entries


def download_urls(name: str, entry: str) -> list[str]:
    """Fichiers 7z d'une édition (une archive, ou plusieurs volumes .7z.001…)."""
    resource = DATASETS[name]["resource"]
    try:
        text = fetch_text(SUBFEED.format(resource=resource, entry=entry))
        urls = sorted(set(re.findall(r"https://data\.geopf\.fr/telechargement/download/[^\"'<>\s]+?\.7z(?:\.\d+)?", text)))
        if urls:
            return urls
    except Exception as err:
        log(f"  flux de {entry} illisible ({err}), adresse déduite")
    return [DOWNLOAD.format(resource=resource, entry=entry)]


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    log("  $ " + " ".join(cmd))
    return subprocess.run(cmd, check=True, **kw)


def find_layer(gpkg: Path, hint: str) -> str:
    out = subprocess.run(["ogrinfo", "-q", "-ro", str(gpkg)], check=True, capture_output=True, text=True).stdout
    layers = re.findall(r"^\s*\d+:\s+(\S+)", out, flags=re.M)
    if not layers:
        sys.exit(f"Aucune couche dans {gpkg}")
    for layer in layers:
        if hint in layer.lower():
            return layer
    return layers[0]


def to_flatgeobuf(name: str, gpkg: Path, out: Path) -> None:
    """GeoPackage (Lambert-93 ou UTM outre-mer) → FlatGeobuf WGS 84, attributs utiles seuls."""
    spec = DATASETS[name]
    layer = find_layer(gpkg, spec["layer_hint"])
    info = subprocess.run(["ogrinfo", "-so", "-ro", str(gpkg), layer], capture_output=True, text=True).stdout
    log("  " + gpkg.name + " / " + layer + " : " + ", ".join(re.findall(r"^(\w+): ", info, flags=re.M)))
    cmd = ["ogr2ogr", "-f", "FlatGeobuf", str(out), str(gpkg), "-t_srs", "EPSG:4326",
           "-nlt", "PROMOTE_TO_MULTI", "-skipfailures",
           # 0,5 m dans le système de la source : invisible au 1:50 000, allège les fichiers.
           "-simplify", "0.5", "-lco", "SPATIAL_INDEX=NO"]
    if spec["sql"]:
        cmd += ["-dialect", "OGRSQL", "-sql", spec["sql"].format(layer=layer)]
    else:
        cmd += [layer]
    run(cmd)


def prepare_zone(name: str, entry: str, work: Path, out: Path) -> None:
    zone_dir = work / entry
    zone_dir.mkdir(parents=True, exist_ok=True)
    try:
        parts = []
        for url in download_urls(name, entry):
            dest = zone_dir / url.rsplit("/", 1)[-1]
            run(["curl", "-fL", "--retry", "5", "--retry-delay", "10", "--retry-all-errors",
                 "-sS", "-o", str(dest), url])
            parts.append(dest)
        run(["7z", "x", "-y", f"-o{zone_dir / 'x'}", str(parts[0])], stdout=subprocess.DEVNULL)
        for p in parts:
            p.unlink()
        gpkgs = sorted((zone_dir / "x").rglob("*.gpkg"))
        log("  GeoPackage livrés : " + ", ".join(g.name for g in gpkgs))
        hint = DATASETS[name]["file_hint"]
        gpkgs = [g for g in gpkgs if hint in g.name.lower()] or gpkgs
        if not gpkgs:
            sys.exit(f"Pas de GeoPackage dans {entry}")
        for i, gpkg in enumerate(gpkgs):
            to_flatgeobuf(name, gpkg, out.with_name(f"{out.stem}-{i}.fgb") if len(gpkgs) > 1 else out)
    finally:
        shutil.rmtree(zone_dir, ignore_errors=True)


def tile(name: str, inputs: list[Path], output: Path, tmp: Path) -> None:
    cmd = [
        "tippecanoe", "--force", f"--output={output}",
        f"--minimum-zoom={MIN_ZOOM}", f"--maximum-zoom={MAX_ZOOM}",
        # Rien n'est supprimé : toutes les parcelles et toutes les haies, à tous les niveaux.
        "--no-tile-size-limit", "--no-feature-limit",
        # Sommets partagés par deux parcelles voisines gardés : pas d'interstice entre elles.
        "--no-simplification-of-shared-nodes",
        "--no-tile-stats", "--quiet", f"--temporary-directory={tmp}",
        *DATASETS[name]["tippecanoe"],
        *[str(p) for p in inputs],
    ]
    run(cmd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--only", choices=sorted(DATASETS))
    parser.add_argument("--zones", help="régions du RPG à traiter (ex. R75,R84), pour un essai")
    parser.add_argument("--from-files", nargs="*", default=[],
                        help="GeoPackage locaux au lieu des téléchargements : rpg=a.gpkg,b.gpkg")
    parser.add_argument("--work-dir", type=Path, help="répertoire de travail (défaut : temporaire)")
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    work = args.work_dir or Path(tempfile.mkdtemp(prefix="agri-tiles-"))
    work.mkdir(parents=True, exist_ok=True)
    local = {}
    for item in args.from_files:
        key, _, files = item.partition("=")
        local[key] = [Path(f) for f in files.split(",") if f]
    names = [args.only] if args.only else (list(local) or list(DATASETS))
    zones = set(args.zones.split(",")) if args.zones else None

    for name in names:
        log(f"== {name}")
        fgb_dir = work / f"{name}-fgb"
        fgb_dir.mkdir(exist_ok=True)
        if name in local:
            for i, gpkg in enumerate(local[name]):
                to_flatgeobuf(name, gpkg, fgb_dir / f"local-{i}.fgb")
        else:
            entries = latest_entries(name)
            log("  éditions retenues : " + ", ".join(entries))
            for entry in entries:
                zone = DATASETS[name]["entry"].match(entry).group(4)
                # Le filtre d'essai ne vise que les régions du RPG (la BD HAIE est d'un seul tenant).
                if zones and name == "rpg" and zone not in zones:
                    continue
                prepare_zone(name, entry, work, fgb_dir / f"{entry}.fgb")
        inputs = sorted(fgb_dir.glob("*.fgb"))
        if not inputs:
            sys.exit(f"Aucune donnée pour {name}")
        tmp = work / f"{name}-tmp"
        tmp.mkdir(exist_ok=True)
        tile(name, inputs, args.out_dir / f"{name}.pmtiles", tmp)
        shutil.rmtree(fgb_dir, ignore_errors=True)
        shutil.rmtree(tmp, ignore_errors=True)
        log(f"  {name}.pmtiles : {(args.out_dir / f'{name}.pmtiles').stat().st_size / 1e6:.1f} Mo")


if __name__ == "__main__":
    main()
