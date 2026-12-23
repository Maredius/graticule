#!/usr/bin/env python3
"""
Mise à jour planifiée des tuiles PMTiles du site (workflows agri-tiles.yml et plan-ign-tiles.yml).

`due` : jeux à refaire, en liste JSON, d'après les dates du fichier en ligne
(`scripts/tileset_dates.py`) :

- services en continu (Plan IGN, BD TOPO, Shom) : au bout de `REFRESH_DAYS` jours ;
- jeux publiés par éditions (RPG, BD HAIE) : dès qu'une édition plus récente couvre toutes les
  zones, et au moins une fois par an ;
- HTA : à intervalle fixe, sa fiche n'étant plus mise à jour, elle n'annonce plus les éditions ;
- fichier absent du site ou sans date : tout de suite.

`check` : compare les fichiers fabriqués à ceux du site avant leur dépôt. Une source qui répond
mal (page vide, attribut renommé) donnerait sinon une carte incomplète sans que personne le voie.

Usage :
    python3 scripts/tiles_refresh.py due rpg haies hta bdtopo maritime
    python3 scripts/tiles_refresh.py due --force rpg      # jeu demandé à la main
    python3 scripts/tiles_refresh.py check DOSSIER
"""

from __future__ import annotations

import argparse
import datetime
import gzip
import importlib.util
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

SITE_URL = os.environ.get("SITE_URL") or "https://app.graticule.fr"

# Âge (jours) à partir duquel un fichier est refait. Multiples de 7 : la vérification est
# hebdomadaire. Toujours sous les âges où l'export prévient (MAX_AGE_DAYS, data-sources.ts).
REFRESH_DAYS = {"plan-ign": 84, "bdtopo": 28, "maritime": 28, "hta": 84, "rpg": 364, "haies": 364}
EDITIONS = ("rpg", "haies")

# Contrôle avant dépôt : taille d'au moins 90 % du fichier en ligne, et aucune catégorie
# d'objets (d'au moins 10 objets) réduite de plus de moitié.
MIN_SIZE_RATIO = 0.9
MIN_COUNT_RATIO = 0.5
MIN_COUNT = 10

HEADER_BYTES = 127


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def parse_header(header: bytes) -> tuple[int, int, bool]:
    """Position et taille des métadonnées d'un PMTiles v3, et leur compression gzip."""
    if len(header) < HEADER_BYTES or header[:7] != b"PMTiles" or header[7] != 3:
        raise ValueError("en-tête PMTiles v3 attendu")
    offset, length = struct.unpack("<QQ", header[24:40])
    return offset, length, header[97] == 2


def parse_description(raw: bytes, gzipped: bool) -> dict:
    """Champ `description` des métadonnées (dates, décomptes) ; vide s'il n'est pas le nôtre."""
    metadata = json.loads(gzip.decompress(raw) if gzipped else raw)
    try:
        out = json.loads(metadata.get("description") or "{}")
    except json.JSONDecodeError:
        return {}
    return out if isinstance(out, dict) else {}


def read_file(path: Path) -> tuple[int, dict]:
    with path.open("rb") as f:
        offset, length, gzipped = parse_header(f.read(HEADER_BYTES))
        f.seek(offset)
        return path.stat().st_size, parse_description(f.read(length), gzipped)


def read_range(url: str, start: int, length: int) -> tuple[bytes, int]:
    """Octets demandés et taille totale du fichier."""
    req = urllib.request.Request(
        url, headers={"Range": f"bytes={start}-{start + length - 1}", "User-Agent": "graticule-tiles"}
    )
    with urllib.request.urlopen(req, timeout=60) as res:
        if res.status != 206:
            raise ValueError(f"HTTP {res.status} au lieu de 206")
        return res.read(), int(res.headers["Content-Range"].rsplit("/", 1)[1])


def read_served(name: str, retry_s: float = 10) -> tuple[int, dict] | None:
    """Taille et description du fichier en ligne ; `None` s'il n'existe pas."""
    url = f"{SITE_URL}/tiles/{name}.pmtiles"
    for attempt in range(4):
        try:
            header, size = read_range(url, 0, HEADER_BYTES)
            offset, length, gzipped = parse_header(header)
            return size, parse_description(read_range(url, offset, length)[0], gzipped)
        except Exception as err:
            if isinstance(err, urllib.error.HTTPError) and err.code == 404:
                return None
            log(f"  {url} : essai {attempt + 1} en échec ({err})")
            time.sleep(retry_s * (attempt + 1))
    # Ni « absent » ni « à jour » : mieux vaut un échec visible qu'une décision au hasard.
    sys.exit(f"{url} illisible")


def oldest_edition(name: str) -> str:
    """Édition que toutes les zones publiées ont atteinte (dernières éditions, la plus ancienne)."""
    spec = importlib.util.spec_from_file_location("agri_tiles", Path(__file__).with_name("agri-tiles.py"))
    agri = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(agri)
    # Le script écrit sur la sortie standard, réservée ici à la liste JSON.
    agri.log = log
    return min(agri.edition_date(name, entry) for entry in agri.latest_entries(name))


def due_reason(name: str, description: dict | None, today: datetime.date, edition=oldest_edition) -> str | None:
    """Raison de refaire un jeu, ou `None` s'il est à jour."""
    if description is None:
        return "fichier absent du site"
    try:
        age = (today - datetime.date.fromisoformat(description["generated"])).days
    except (KeyError, TypeError, ValueError):
        return "fichier sans date de fabrication"
    if age >= REFRESH_DAYS[name]:
        return f"fabriqué il y a {age} jours"
    if name in EDITIONS:
        served = description.get("source")
        if not served:
            return "édition inconnue"
        try:
            latest = edition(name)
        except (Exception, SystemExit) as err:
            # Les autres jeux n'ont pas à attendre ; celui-ci sera revu la semaine suivante.
            log(f"::warning::Éditions de {name} illisibles : {err}")
            return None
        if latest > served:
            return f"édition {latest} parue (en ligne : {served})"
    return None


def problems(size: int, description: dict, served_size: int, served: dict) -> list[str]:
    """Ce qui empêche de remplacer le fichier en ligne par le nouveau."""
    out = []
    if size < served_size * MIN_SIZE_RATIO:
        out.append(f"{size / 1e6:.1f} Mo au lieu de {served_size / 1e6:.1f} Mo")
    counts = description.get("counts") or {}
    for kind, before in sorted((served.get("counts") or {}).items()):
        after = counts.get(kind, 0)
        if before >= MIN_COUNT and after < before * MIN_COUNT_RATIO:
            out.append(f"{kind} : {after} objets au lieu de {before}")
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    due = sub.add_parser("due", help="jeux à refaire")
    due.add_argument("names", nargs="+", choices=sorted(REFRESH_DAYS))
    due.add_argument("--force", action="store_true", help="tous les jeux nommés, sans regarder le site")
    check = sub.add_parser("check", help="contrôle avant dépôt")
    check.add_argument("dir", type=Path)
    args = parser.parse_args()

    if args.command == "due":
        out = []
        today = datetime.datetime.now(datetime.timezone.utc).date()
        for name in args.names:
            if args.force:
                reason = "demandé"
            else:
                served = read_served(name)
                reason = due_reason(name, served and served[1], today)
            log(f"{name} : {'à refaire, ' + reason if reason else 'à jour'}")
            if reason:
                out.append(name)
        print(json.dumps(out))
        return 0

    files = sorted(args.dir.glob("*.pmtiles"))
    if not files:
        sys.exit(f"Aucun fichier PMTiles dans {args.dir}")
    failed = False
    for path in files:
        size, description = read_file(path)
        served = read_served(path.stem)
        found = problems(size, description, *served) if served else []
        for problem in found:
            log(f"::error::{path.name} : {problem}. Fichier en ligne gardé.")
        failed = failed or bool(found)
        if not found:
            log(f"{path.name} : contrôle passé ({size / 1e6:.1f} Mo)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
