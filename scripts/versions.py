#!/usr/bin/env python3
"""
Versions précédentes du site et de ses tuiles, gardées dans le bucket pour un retour arrière
rapide (workflows deploy.yml, agri-tiles.yml, plan-ign-tiles.yml et restore-tiles.yml).

    tiles/versions/<jeu>/<version>.pmtiles    fichier remplacé par une mise à jour des tuiles
    tiles/versions/site/<version>.tar.gz      `dist` d'une mise en ligne (gardé juste avant)
    tiles/versions/<jeu ou site>.hold         version remise en ligne à la main : la mise à jour
                                              planifiée est suspendue jusqu'au prochain
                                              lancement à la main (ou, pour le site, à la
                                              prochaine fusion dans `main`)

Tout est sous `tiles/`, que la mise en ligne n'efface jamais, même relancée depuis une exécution
plus ancienne que ces versions.

`<version>` commence par la date UTC de son rangement : l'ordre des noms est celui du temps.

Usage (rclone configuré par l'environnement, distant `SCW`, bucket dans `BUCKET`) :
    python3 scripts/versions.py list
    python3 scripts/versions.py held rpg haies            # jeux suspendus, séparés par des virgules
    python3 scripts/versions.py publish-tiles DOSSIER [--release]
    python3 scripts/versions.py restore-tiles plan-ign plan-ign-bati [--version V]
    python3 scripts/versions.py save-site DOSSIER --commit SHA
    python3 scripts/versions.py restore-site precedente DOSSIER
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

import tiles_refresh

TILES = "tiles"
VERSIONS = "tiles/versions"
SITE = "site"
PREVIOUS = "precedente"

# Versions gardées en plus de celle en ligne. Les gros fichiers (Plan IGN, RPG, haies : 11,3 Go en
# tout) n'en gardent qu'une.
KEEP_SMALL, KEEP_LARGE, LARGE_BYTES = 3, 1, 200_000_000
KEEP_SITE = 10

VERSION = re.compile(r"\d{8}T\d{6}Z(-[0-9a-f]{7})?")
CACHE_HEADER = "Cache-Control: public, max-age=86400"
RCLONE_NOT_FOUND = (3, 4)


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def remote(path: str) -> str:
    return f"{os.environ.get('RCLONE_REMOTE', 'SCW')}:{os.environ['BUCKET']}/{path}"


def rclone(*args: str, data: bytes | None = None) -> bytes:
    return subprocess.run(["rclone", *args], input=data, stdout=subprocess.PIPE, check=True).stdout


def files(folder: str) -> dict[str, int]:
    """Fichiers d'un dossier du bucket et leur taille ; vide s'il n'existe pas."""
    try:
        out = rclone("lsjson", "--files-only", "--no-modtime", "--no-mimetype", remote(folder))
    except subprocess.CalledProcessError as err:
        if err.returncode in RCLONE_NOT_FOUND:
            return {}
        raise
    return {f["Name"]: f["Size"] for f in json.loads(out)}


def stamp() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def versions(name: str) -> dict[str, int]:
    """Versions gardées et leur taille, la plus récente d'abord."""
    found = {f.split(".", 1)[0]: size for f, size in files(f"{VERSIONS}/{name}").items()}
    return {v: found[v] for v in sorted(found, reverse=True) if VERSION.fullmatch(v)}


def version_path(name: str, version: str) -> str:
    return f"{VERSIONS}/{name}/{version}.{'tar.gz' if name == SITE else 'pmtiles'}"


def prune(name: str, keep: int) -> None:
    for old in list(versions(name))[keep:]:
        rclone("deletefile", remote(version_path(name, old)))
        log(f"{name} : version {old} effacée ({keep} gardée(s))")


def held() -> dict[str, str]:
    """Jeux remis en ligne à la main, et la version choisie."""
    names = [f.removesuffix(".hold") for f in files(VERSIONS) if f.endswith(".hold")]
    return {n: rclone("cat", remote(f"{VERSIONS}/{n}.hold")).decode().strip() for n in names}


def hold(name: str, version: str) -> None:
    rclone("rcat", remote(f"{VERSIONS}/{name}.hold"), data=version.encode())


def release(name: str) -> None:
    if name in held():
        rclone("deletefile", remote(f"{VERSIONS}/{name}.hold"))
        log(f"{name} : mises à jour planifiées reprises")


def tile_keep(size: int) -> int:
    return KEEP_LARGE if size >= LARGE_BYTES else KEEP_SMALL


def archive_tiles(name: str, version: str) -> None:
    """Copie, sans quitter le bucket, le fichier en ligne parmi les versions."""
    size = files(TILES).get(f"{name}.pmtiles")
    if size is None:
        return
    copy(f"{TILES}/{name}.pmtiles", version_path(name, version), size)
    log(f"{name} : fichier en ligne gardé sous {version} ({size / 1e6:.1f} Mo)")


def copy(source: str, target: str, size: int) -> None:
    # --ignore-times : copié même si la cible a déjà la même taille et la même date.
    rclone("copyto", "--ignore-times", "--header-upload", CACHE_HEADER, remote(source), remote(target))
    folder, name = target.rsplit("/", 1)
    if files(folder).get(name) != size:
        raise SystemExit(f"::error::{target} : copie incomplète")


def publish_tiles(folder: Path, resume: bool) -> int:
    """Remplace les fichiers en ligne, l'ancien étant gardé."""
    paths = sorted(folder.glob("*.pmtiles"))
    if not paths:
        raise SystemExit(f"Aucun fichier PMTiles dans {folder}")
    if not resume and (stuck := {p.stem for p in paths} & held().keys()):
        # Remis en ligne à la main pendant la fabrication.
        log(f"::error::{', '.join(sorted(stuck))} : version choisie à la main, rien n'est déposé.")
        return 1
    now = stamp()
    for path in paths:
        archive_tiles(path.stem, now)
    for path in paths:
        target = remote(f"{TILES}/{path.name}")
        rclone("copyto", "--ignore-times", "--s3-chunk-size", "64M", "--header-upload", CACHE_HEADER, str(path), target)
        log(f"{path.stem} : déposé")
        prune(path.stem, tile_keep(path.stat().st_size))
        release(path.stem)
    return 0


def restore_tiles(names: list[str], version: str | None) -> None:
    """Échange le fichier en ligne et une version gardée : l'opération peut être défaite."""
    chosen = {}
    for name in names:
        kept = versions(name)
        if not kept or (version and version not in kept):
            raise SystemExit(f"::error::{name} : version {version or 'précédente'} absente. Gardées : {', '.join(kept) or 'aucune'}")
        chosen[name] = version or next(iter(kept)), kept
    if len({v for v, _ in chosen.values()}) > 1:
        # Plan IGN et ses bâtiments : deux fichiers d'une même fabrication.
        raise SystemExit("::error::Les dernières versions gardées n'ont pas la même date : préciser la version.")
    now = stamp()
    for name, (wanted, kept) in chosen.items():
        # Suspendu d'abord : une mise à jour qui finirait maintenant ne doit rien remplacer.
        hold(name, wanted)
        archive_tiles(name, now)
        copy(version_path(name, wanted), f"{TILES}/{name}.pmtiles", kept[wanted])
        rclone("deletefile", remote(version_path(name, wanted)))
        prune(name, tile_keep(kept[wanted]))
        log(f"{name} : version {wanted} remise en ligne, mises à jour planifiées suspendues")


def save_site(dist: Path, commit: str) -> str:
    version = f"{stamp()}-{commit[:7]}"
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "dist.tar.gz"
        with tarfile.open(path, "w:gz") as tar:
            tar.add(dist, arcname=".")
        rclone("copyto", str(path), remote(version_path(SITE, version)))
    prune(SITE, KEEP_SITE)
    log(f"site : version {version} gardée")
    return version


def site_version(wanted: str, kept: list[str], online: str | None) -> str:
    """Version demandée ; `precedente` : celle d'avant la version en ligne."""
    if wanted != PREVIOUS:
        if wanted in kept:
            return wanted
        raise SystemExit(f"::error::Version {wanted} absente. Gardées : {', '.join(kept) or 'aucune'}")
    older = [v for v in kept if v < (online or max(kept, default=""))]
    if not older:
        raise SystemExit("::error::Aucune version plus ancienne que celle en ligne n'est gardée.")
    return older[0]


def restore_site(wanted: str, folder: Path) -> str:
    """Télécharge la version dans `folder` et suspend la mise en ligne planifiée."""
    version = site_version(wanted, list(versions(SITE)), held().get(SITE))
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "dist.tar.gz"
        rclone("copyto", remote(version_path(SITE, version)), str(path))
        folder.mkdir(parents=True)
        with tarfile.open(path) as tar:
            tar.extractall(folder, filter="data")
    if not (folder / "index.html").is_file():
        raise SystemExit(f"::error::Version {version} sans index.html")
    hold(SITE, version)
    log(f"site : version {version} prête, mise en ligne planifiée suspendue")
    return version


def tiles_date(path: str) -> str:
    """Date des données, ou de fabrication, lue dans le fichier du bucket."""
    try:
        offset, length, gzipped = tiles_refresh.parse_header(rclone("cat", "--count", "127", remote(path)))
        raw = rclone("cat", "--offset", str(offset), "--count", str(length), remote(path))
        return tiles_refresh.parse_description(raw, gzipped).get("generated", "inconnue")
    except (ValueError, subprocess.CalledProcessError):
        return "illisible"


def listing() -> str:
    """Tableau Markdown, pour le résumé d'un workflow."""
    stuck, online = held(), files(TILES)
    out = ["| Fichier | Version | Fabriqué le | Taille |", "| --- | --- | --- | --- |"]
    for name in tiles_refresh.REFRESH_DAYS:
        if (size := online.get(f"{name}.pmtiles")) is not None:
            state = "**en ligne**" + (f" (remise à la main : {stuck[name]})" if name in stuck else "")
            out.append(f"| {name} | {state} | {tiles_date(f'{TILES}/{name}.pmtiles')} | {size / 1e6:.1f} Mo |")
        for version, size in versions(name).items():
            out.append(f"| {name} | `{version}` | {tiles_date(version_path(name, version))} | {size / 1e6:.1f} Mo |")
    kept = versions(SITE)
    current = stuck.get(SITE) or next(iter(kept), None)
    for version, size in kept.items():
        state = " (**en ligne**" + (", remise à la main)" if SITE in stuck else ")") if version == current else ""
        out.append(f"| site | `{version}`{state} | | {size / 1e6:.1f} Mo |")
    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list", help="versions gardées")
    cmd = sub.add_parser("held", help="jeux suspendus parmi ceux nommés")
    cmd.add_argument("names", nargs="+")
    cmd = sub.add_parser("release", help="reprendre les mises à jour planifiées")
    cmd.add_argument("name")
    cmd = sub.add_parser("publish-tiles", help="déposer des tuiles, l'ancien fichier étant gardé")
    cmd.add_argument("dir", type=Path)
    cmd.add_argument("--release", action="store_true", help="même si une version a été remise en ligne à la main")
    cmd = sub.add_parser("restore-tiles", help="remettre en ligne une version des tuiles")
    cmd.add_argument("names", nargs="+", choices=sorted(tiles_refresh.REFRESH_DAYS))
    cmd.add_argument("--version")
    cmd = sub.add_parser("save-site", help="garder la version mise en ligne")
    cmd.add_argument("dir", type=Path)
    cmd.add_argument("--commit", required=True)
    cmd = sub.add_parser("restore-site", help="reprendre une version du site")
    cmd.add_argument("version", help=f"version, ou « {PREVIOUS} »")
    cmd.add_argument("dir", type=Path)
    args = parser.parse_args()

    if args.command == "list":
        print(listing())
    elif args.command == "held":
        print(",".join(n for n in args.names if n in held()))
    elif args.command == "release":
        release(args.name)
    elif args.command == "publish-tiles":
        return publish_tiles(args.dir, args.release)
    elif args.command == "restore-tiles":
        restore_tiles(args.names, args.version or None)
    elif args.command == "save-site":
        print(save_site(args.dir, args.commit))
    else:
        print(restore_site(args.version, args.dir))
    return 0


if __name__ == "__main__":
    sys.exit(main())
