#!/usr/bin/env python3
"""
Versions précédentes du site et de ses tuiles, gardées dans le bucket pour un retour arrière
rapide (workflows deploy.yml, agri-tiles.yml, plan-ign-tiles.yml et restore-tiles.yml).

    tiles/versions/<jeu>/<version>.pmtiles    fichier remplacé par une mise à jour des tuiles
    tiles/versions/site/<version>.tar.gz      `dist` d'une mise en ligne, gardé une fois servi
    tiles/versions/site.online                version du site en ligne ; absent tant qu'une mise en
                                              ligne n'est pas allée au bout
    tiles/versions/<jeu>.<instant>.lock       dépôt ou retour arrière en cours sur ce fichier
    tiles/versions/<jeu ou site>.<instant>.<version>.hold
                                              version remise en ligne à la main : la mise à jour
                                              planifiée est suspendue jusqu'au prochain
                                              lancement à la main (ou, pour le site, à la
                                              prochaine fusion dans `main`)

Chaque opération a ses propres marqueurs `.lock` et `.hold`, jamais réécrits : elle n'efface que
ceux qu'elle a posés ou vus, donc jamais celui d'une demande arrivée entre-temps.

Tout est sous `tiles/`, que la mise en ligne n'efface jamais, même relancée depuis une exécution
plus ancienne que ces versions.

`<version>` commence par la date UTC de son rangement : l'ordre des noms est celui du temps.

Usage (rclone configuré par l'environnement, distant `SCW`, bucket dans `BUCKET`) :
    python3 scripts/versions.py list
    python3 scripts/versions.py held rpg haies            # jeux suspendus, séparés par des virgules
    python3 scripts/versions.py publish-tiles DOSSIER [--launched DATE]
    python3 scripts/versions.py restore-tiles plan-ign plan-ign-bati [--version V]
    python3 scripts/versions.py check-served rpg haies    # le site sert-il les fichiers du bucket ?
    python3 scripts/versions.py restore-site precedente DOSSIER
    python3 scripts/versions.py start-site                # avant d'envoyer les fichiers du site
    python3 scripts/versions.py save-site DOSSIER --commit SHA    # une fois la page servie
    python3 scripts/versions.py confirm-site VERSION      # de même, après restore-site
"""

from __future__ import annotations

import argparse
import contextlib
import datetime
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import time
from collections.abc import Callable, Iterator
from http.client import HTTPException
from pathlib import Path
from typing import NamedTuple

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
MARKER_TRIES = 5

# Un verrou plus vieux vient d'un dépôt interrompu : il est ignoré. Il est renouvelé à chaque fichier.
LOCK_S = 45 * 60
# Empreinte d'un fichier de tuiles : sa taille, son début (en-tête, répertoire, métadonnées dont la
# date de fabrication) et sa fin. Lire 7 Go serait trop long.
HEAD_BYTES, TAIL_BYTES = 65_536, 65_536
# Contrôle du site après une purge : une minute sans ancienne réponse. Plus aucun essai ne commence
# après 5 minutes, et chaque requête a son délai.
SERVED_LIMIT_S, SERVED_WAIT_S, SERVED_IN_A_ROW, SERVED_TIMEOUT_S = 300, 10, 7, 20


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
    # Une version qu'un retour arrière en attente a choisie n'est pas effacée.
    chosen = {h.version for h in holds(name)}
    for old in list(versions(name))[keep:]:
        if old not in chosen:
            rclone("deletefile", remote(version_path(name, old)))
            log(f"{name} : version {old} effacée ({keep} gardée(s))")


def marker(name: str) -> str | None:
    """Contenu d'un petit fichier de `tiles/versions/` ; `None` s'il n'existe pas.

    Une autre exécution peut l'effacer ou le réécrire entre la liste et la lecture : la liste est
    alors relue.
    """
    for _ in range(MARKER_TRIES):
        if name not in files(VERSIONS):
            return None
        try:
            if text := rclone("cat", remote(f"{VERSIONS}/{name}")).decode().strip():
                return text
        except subprocess.CalledProcessError as err:
            if err.returncode not in RCLONE_NOT_FOUND:
                raise
    raise SystemExit(f"::error::{VERSIONS}/{name} : illisible")


def set_marker(name: str, text: str) -> None:
    rclone("rcat", remote(f"{VERSIONS}/{name}"), data=text.encode())


def clear_marker(name: str) -> None:
    if name in files(VERSIONS):
        try:
            rclone("deletefile", remote(f"{VERSIONS}/{name}"))
        except subprocess.CalledProcessError as err:
            if err.returncode not in RCLONE_NOT_FOUND:  # déjà effacé par une autre exécution
                raise


class Hold(NamedTuple):
    """Retour arrière demandé à la main ; tout est dans le nom de son marqueur."""

    file: str
    name: str
    asked_ns: int
    version: str


def holds(name: str) -> list[Hold]:
    """Retours arrière demandés pour ce jeu, du plus ancien au plus récent."""
    found = []
    for file in files(VERSIONS):
        parts = file.split(".")
        if len(parts) == 4 and parts[0] == name and parts[3] == "hold":
            found.append(Hold(file, name, int(parts[1]), parts[2]))
    return sorted(found, key=lambda h: h.asked_ns)


def hold(name: str, version: str) -> str:
    file = f"{name}.{time.time_ns()}.{version}.hold"
    set_marker(file, version)
    return file


def release(seen: list[Hold]) -> None:
    """Lève ces suspensions, et aucune autre posée depuis leur lecture."""
    for h in seen:
        clear_marker(h.file)
        log(f"{h.name} : suspension levée (version {h.version})")


@contextlib.contextmanager
def locked(names: list[str]) -> Iterator[Callable[[str], None]]:
    """Verrouille ces fichiers ; rend de quoi renouveler le verrou de l'un d'eux."""
    mine: dict[str, str] = {}

    def renew(name: str) -> None:
        file, old = f"{name}.{time.time_ns()}.lock", mine.get(name)
        set_marker(file, name)
        mine[name] = file
        if old:
            clear_marker(old)

    try:
        for name in names:
            renew(name)
        yield renew
    finally:
        for file in mine.values():
            clear_marker(file)


def is_locked(name: str) -> bool:
    for file in files(VERSIONS):
        parts = file.split(".")
        if len(parts) == 3 and parts[0] == name and parts[2] == "lock":
            if time.time_ns() - int(parts[1]) < LOCK_S * 10**9:
                return True
    return False


def wait_unlocked(name: str) -> None:
    """Attend la fin d'un dépôt ou d'un retour arrière en cours sur le même fichier."""
    while is_locked(name):
        log(f"{name} : dépôt ou retour arrière en cours, attente")
        time.sleep(SERVED_WAIT_S)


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


def replace_tiles(names: list[str], now: str, put: Callable[[str], None]) -> None:
    """Remplace ces fichiers en ligne par `put`, tous ou aucun, l'ancien étant gardé sous `now`.

    Le Plan IGN et ses bâtiments vont ensemble : si l'un échoue, ceux déjà remplacés sont remis.
    """
    before = {n: size for n in names if (size := files(TILES).get(f"{n}.pmtiles")) is not None}
    touched = []
    try:
        for name in names:
            archive_tiles(name, now)
        for name in names:
            touched.append(name)
            put(name)
    except BaseException:
        log(f"::error::Échec : remise en place de {', '.join(touched) or 'rien'}")
        for name in touched:
            if name in before:
                copy(version_path(name, now), f"{TILES}/{name}.pmtiles", before[name])
        # Copies du fichier de nouveau en ligne : inutiles. Si la remise en place échoue elle
        # aussi, elles restent, et « Restore tiles » les propose comme version précédente.
        for name in names:
            if now in versions(name):
                rclone("deletefile", remote(version_path(name, now)))
        raise


def publish_tiles(folder: Path, launched: datetime.datetime | None) -> int:
    """Remplace les fichiers en ligne, l'ancien étant gardé.

    `launched` : instant du lancement à la main, qui lève les suspensions plus anciennes ; `None`
    pour un lancement planifié, qui n'en lève aucune. Un retour arrière demandé depuis, même
    pendant une fabrication de deux heures, l'emporte toujours.

    Le verrou est posé avant de lire les suspensions, et un retour arrière pose sa suspension avant
    de lire le verrou : si les deux se croisent, l'un au moins voit l'autre.
    """
    paths = {p.stem: p for p in sorted(folder.glob("*.pmtiles"))}
    if not paths:
        raise SystemExit(f"Aucun fichier PMTiles dans {folder}")
    for name in paths:
        wait_unlocked(name)
    with locked(list(paths)) as renew:
        before = {n: holds(n) for n in paths}
        lifted_ns = 0 if launched is None else int(launched.timestamp()) * 10**9
        if stuck := [n for n, seen in before.items() if any(h.asked_ns >= lifted_ns for h in seen)]:
            log(
                f"::error::{', '.join(stuck)} : version choisie à la main, rien n'est déposé. "
                "Relancer ce workflow à la main pour la remplacer."
            )
            return 1

        def upload(name: str) -> None:
            renew(name)
            target = remote(f"{TILES}/{name}.pmtiles")
            rclone(
                "copyto", "--ignore-times", "--s3-chunk-size", "64M", "--header-upload", CACHE_HEADER, str(paths[name]), target
            )
            log(f"{name} : déposé")

        replace_tiles(list(paths), stamp(), upload)
        for name, path in paths.items():
            prune(name, tile_keep(path.stat().st_size))
            release(before[name])
    return 0


def fingerprint(path: str, size: int) -> tuple[int, bytes, bytes]:
    head = rclone("cat", "--count", str(HEAD_BYTES), remote(path))
    tail = rclone("cat", "--offset", str(max(0, size - TAIL_BYTES)), "--count", str(TAIL_BYTES), remote(path))
    return size, head, tail


def previous_tiles(names: list[str]) -> str:
    """Dernière version gardée de tous ces fichiers qui diffère de celle en ligne.

    Un dépôt interrompu laisse parmi les versions une copie du fichier encore en ligne.
    """
    kept = {n: versions(n) for n in names}
    online = files(TILES)
    for version in kept[names[0]]:
        if not all(version in k for k in kept.values()):
            continue
        for n in names:
            size = online.get(f"{n}.pmtiles")
            if size is None or fingerprint(f"{TILES}/{n}.pmtiles", size) != fingerprint(version_path(n, version), kept[n][version]):
                return version
    raise SystemExit(f"::error::{', '.join(names)} : aucune version gardée en commun ne diffère de celle en ligne.")


def restore_tiles(names: list[str], version: str | None) -> None:
    """Échange le fichier en ligne et une version gardée : l'opération peut être défaite."""
    # Choisie avant d'attendre : « précédente » s'entend de ce qui est en ligne au lancement.
    wanted = version or previous_tiles(names)
    for name in names:
        if wanted not in (kept := versions(name)):
            raise SystemExit(f"::error::{name} : version {wanted} absente. Gardées : {', '.join(kept) or 'aucune'}")
    asked = [hold(name, wanted) for name in names]
    for name in names:
        wait_unlocked(name)
    with locked(names) as renew:
        if gone := [n for n in names if wanted not in versions(n)]:
            # Effacée par un dépôt juste avant que la suspension ne soit posée.
            for file in asked:
                clear_marker(file)
            raise SystemExit(f"::error::{', '.join(gone)} : version {wanted} effacée par un dépôt entre-temps. Relancer.")
        sizes = {n: versions(n)[wanted] for n in names}

        def put_back(name: str) -> None:
            renew(name)
            copy(version_path(name, wanted), f"{TILES}/{name}.pmtiles", sizes[name])

        replace_tiles(names, stamp(), put_back)
        for name in names:
            rclone("deletefile", remote(version_path(name, wanted)))
            prune(name, tile_keep(sizes[name]))
            log(f"{name} : version {wanted} remise en ligne, mises à jour planifiées suspendues")


def served_fingerprint(name: str, size: int) -> tuple[int, bytes, bytes]:
    url = f"{tiles_refresh.SITE_URL}/{TILES}/{name}.pmtiles"
    head, total = tiles_refresh.read_range(url, 0, min(size, HEAD_BYTES), SERVED_TIMEOUT_S)
    start = max(0, size - TAIL_BYTES)
    return total, head, tiles_refresh.read_range(url, start, size - start, SERVED_TIMEOUT_S)[0]


def check_served(names: list[str]) -> int:
    """Le site sert-il, par requêtes partielles, les fichiers du bucket et non d'anciens en cache ?

    La purge n'atteint pas tous les caches d'Edge Services au même instant : une bonne réponse ne
    suffit pas, il en faut `SERVED_IN_A_ROW` de suite pour tous les fichiers.
    """
    sizes = {n: files(TILES)[f"{n}.pmtiles"] for n in names}
    expected = {n: fingerprint(f"{TILES}/{n}.pmtiles", size) for n, size in sizes.items()}
    start, attempt, in_a_row, wrong = time.monotonic(), 0, 0, {}
    while time.monotonic() - start < SERVED_LIMIT_S:
        attempt += 1
        wrong = {}
        for name, size in sizes.items():
            try:
                if served_fingerprint(name, size) != expected[name]:
                    wrong[name] = "ancien fichier encore servi"
            except (OSError, ValueError, HTTPException) as err:
                wrong[name] = str(err)
        for name, reason in wrong.items():
            log(f"{name} : {reason} (essai {attempt})")
        in_a_row = 0 if wrong else in_a_row + 1
        if in_a_row == SERVED_IN_A_ROW:
            log(f"{', '.join(names)} : fichiers du bucket servis, {in_a_row} fois de suite (essai {attempt})")
            return 0
        time.sleep(SERVED_WAIT_S)
    reasons = ", ".join(f"{n} : {r}" for n, r in wrong.items()) or "réponses changeantes"
    log(f"::error::Le site ne sert pas les fichiers déposés ({reasons}). Purger le cache Edge Services.")
    return 1


def start_site() -> None:
    """Les fichiers du site vont changer : plus de version en ligne connue jusqu'au contrôle."""
    clear_marker(f"{SITE}.online")


def confirm_site(version: str) -> None:
    set_marker(f"{SITE}.online", version)


def save_site(dist: Path, commit: str) -> str:
    """Garde une version que le site sert déjà : une mise en ligne ratée n'entre pas dans la liste."""
    version = f"{stamp()}-{commit[:7]}"
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "dist.tar.gz"
        with tarfile.open(path, "w:gz") as tar:
            tar.add(dist, arcname=".")
        rclone("copyto", str(path), remote(version_path(SITE, version)))
    confirm_site(version)
    prune(SITE, KEEP_SITE)
    log(f"site : version {version} gardée")
    return version


def site_version(wanted: str, kept: list[str], online: str | None) -> str:
    """Version demandée ; `precedente` : celle d'avant la version en ligne, ou la dernière qui a
    marché si la mise en ligne n'est pas allée au bout (`online` vide)."""
    if wanted != PREVIOUS:
        if wanted in kept:
            return wanted
        raise SystemExit(f"::error::Version {wanted} absente. Gardées : {', '.join(kept) or 'aucune'}")
    older = [v for v in kept if not online or v < online]
    if not older:
        raise SystemExit("::error::Aucune version plus ancienne que celle en ligne n'est gardée.")
    return older[0]


def restore_site(wanted: str, folder: Path) -> str:
    """Télécharge la version dans `folder` et suspend la mise en ligne planifiée."""
    version = site_version(wanted, list(versions(SITE)), marker(f"{SITE}.online"))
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
    online = files(TILES)
    out = ["| Fichier | Version | Fabriqué le | Taille |", "| --- | --- | --- | --- |"]
    for name in tiles_refresh.REFRESH_DAYS:
        if (size := online.get(f"{name}.pmtiles")) is not None:
            asked = holds(name)
            state = "**en ligne**" + (f" (remise à la main : {asked[-1].version})" if asked else "")
            out.append(f"| {name} | {state} | {tiles_date(f'{TILES}/{name}.pmtiles')} | {size / 1e6:.1f} Mo |")
        for version, size in versions(name).items():
            out.append(f"| {name} | `{version}` | {tiles_date(version_path(name, version))} | {size / 1e6:.1f} Mo |")
    kept = versions(SITE)
    current, asked = marker(f"{SITE}.online"), holds(SITE)
    for version, size in kept.items():
        state = " (**en ligne**" + (", remise à la main)" if asked else ")") if version == current else ""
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
    cmd.add_argument(
        "--launched",
        type=datetime.datetime.fromisoformat,
        help="lancement à la main : sa date ISO 8601, qui lève les suspensions plus anciennes",
    )
    cmd = sub.add_parser("restore-tiles", help="remettre en ligne une version des tuiles")
    cmd.add_argument("names", nargs="+", choices=sorted(tiles_refresh.REFRESH_DAYS))
    cmd.add_argument("--version")
    cmd = sub.add_parser("check-served", help="comparer le site au bucket")
    cmd.add_argument("names", nargs="+", choices=sorted(tiles_refresh.REFRESH_DAYS))
    sub.add_parser("start-site", help="début d'une mise en ligne du site")
    cmd = sub.add_parser("confirm-site", help="version remise en ligne et servie")
    cmd.add_argument("version")
    cmd = sub.add_parser("save-site", help="garder la version servie")
    cmd.add_argument("dir", type=Path)
    cmd.add_argument("--commit", required=True)
    cmd = sub.add_parser("restore-site", help="reprendre une version du site")
    cmd.add_argument("version", help=f"version, ou « {PREVIOUS} »")
    cmd.add_argument("dir", type=Path)
    args = parser.parse_args()

    if args.command == "list":
        print(listing())
    elif args.command == "held":
        print(",".join(n for n in args.names if holds(n)))
    elif args.command == "release":
        release(holds(args.name))
    elif args.command == "publish-tiles":
        return publish_tiles(args.dir, args.launched)
    elif args.command == "restore-tiles":
        restore_tiles(args.names, args.version or None)
    elif args.command == "check-served":
        return check_served(args.names)
    elif args.command == "start-site":
        start_site()
    elif args.command == "confirm-site":
        confirm_site(args.version)
    elif args.command == "save-site":
        print(save_site(args.dir, args.commit))
    else:
        print(restore_site(args.version, args.dir))
    return 0


if __name__ == "__main__":
    sys.exit(main())
