"""Versions précédentes du site et des tuiles : `python3 -m unittest discover -s tests -p '*_test.py'`.

Le bucket est un dictionnaire en mémoire ; quand rclone est installé (CI), les mêmes essais passent
aussi par lui, sur un dossier local.
"""

import contextlib
import io
import itertools
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import versions as v  # noqa: E402

LARGE = 50  # octets : seuil abaissé pour les essais


class MemoryBucket:
    """Sous-commandes de rclone utilisées par le script."""

    def __init__(self):
        self.files: dict[str, bytes] = {}

    def __call__(self, command, *args, data=None):
        values = {"--count", "--offset", "--header-upload", "--s3-chunk-size"}
        options, paths, rest = {}, [], iter(args)
        for a in rest:
            if a in values:
                options[a] = next(rest)
            elif not a.startswith("--"):
                paths.append(a)
        if command == "lsjson":
            prefix = paths[0] + "/"
            found = {k[len(prefix) :]: len(b) for k, b in self.files.items() if k.startswith(prefix)}
            if not found:
                raise subprocess.CalledProcessError(3, "rclone")
            return json.dumps([{"Name": k, "Size": n} for k, n in found.items() if "/" not in k]).encode()
        if command == "copyto":
            source, target = paths
            body = self.files[source] if source in self.files else Path(source).read_bytes()
            if target.startswith("SCW:"):
                self.files[target] = body
            else:
                Path(target).write_bytes(body)
        elif command == "deletefile":
            del self.files[paths[0]]
        elif command == "rcat":
            self.files[paths[0]] = data
        elif command == "cat":
            start = int(options.get("--offset", 0))
            return self.files[paths[0]][start:][: int(options.get("--count", 1 << 40))]
        else:
            raise AssertionError(command)
        return b""


class Versions(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(contextlib.redirect_stderr(io.StringIO()))
        clock = (f"202701{d:02}T000000Z" for d in itertools.count(1))
        self.patch(v, "stamp", lambda: next(clock))
        self.patch(v, "LARGE_BYTES", LARGE)
        self.enterContext(mock.patch.dict(os.environ, {"BUCKET": "bucket"}))
        self.connect()

    def patch(self, target, name, value):
        self.enterContext(mock.patch.object(target, name, value))

    def connect(self):
        self.patch(v, "rclone", MemoryBucket())

    def publish(self, resume=False, **bodies):
        folder = Path(tempfile.mkdtemp(dir=self.tmp))
        for name, body in bodies.items():
            (folder / f"{name.replace('_', '-')}.pmtiles").write_text(body)
        return v.publish_tiles(folder, resume)

    def online(self, name):
        return v.rclone("cat", v.remote(f"tiles/{name}.pmtiles")).decode()

    def kept(self, name):
        return [v.rclone("cat", v.remote(v.version_path(name, x))).decode() for x in v.versions(name)]

    def test_replaced_tiles_are_kept(self):
        for body in ("a", "b", "c", "d", "e"):
            self.assertEqual(self.publish(hta=body), 0)
        self.assertEqual(self.online("hta"), "e")
        self.assertEqual(self.kept("hta"), ["d", "c", "b"])
        # Gros fichier : une seule version, pour ne pas multiplier le volume.
        for body in "xyz":
            self.publish(rpg=body * LARGE)
        self.assertEqual(self.kept("rpg"), ["y" * LARGE])
        self.assertEqual(self.online("hta"), "e")

    def test_restore_can_be_undone(self):
        for body in ("bon", "mauvais"):
            self.publish(plan_ign=body * LARGE, plan_ign_bati=body)
        pair = ["plan-ign", "plan-ign-bati"]
        v.restore_tiles(pair, None)
        self.assertEqual([self.online("plan-ign"), self.online("plan-ign-bati")], ["bon" * LARGE, "bon"])
        self.assertEqual(self.kept("plan-ign"), ["mauvais" * LARGE])
        v.restore_tiles(pair, None)
        self.assertEqual(self.online("plan-ign-bati"), "mauvais")
        self.assertEqual(self.kept("plan-ign-bati"), ["bon"])

    def test_restored_tiles_wait_for_a_manual_run(self):
        self.publish(bdtopo="bon", maritime="m")
        self.publish(bdtopo="mauvais")
        v.restore_tiles(["bdtopo"], None)
        self.assertEqual(set(v.held()), {"bdtopo"})
        self.assertEqual(self.publish(bdtopo="encore mauvais"), 1)
        self.assertEqual(self.online("bdtopo"), "bon")
        self.assertEqual(self.publish(bdtopo="corrigé", resume=True), 0)
        self.assertEqual(self.online("bdtopo"), "corrigé")
        self.assertEqual(v.held(), {})

    def test_unknown_or_mismatched_version_changes_nothing(self):
        with self.assertRaisesRegex(SystemExit, "aucune"):
            v.restore_tiles(["hta"], None)
        self.publish(hta="a")
        self.publish(hta="b")
        with self.assertRaisesRegex(SystemExit, "20270102T000000Z"):
            v.restore_tiles(["hta"], "20200101T000000Z")
        self.assertEqual((self.online("hta"), v.held()), ("b", {}))
        # Versions de deux fabrications différentes : jamais mélangées sans le dire.
        self.publish(plan_ign="1")
        self.publish(plan_ign="2", plan_ign_bati="2")
        self.publish(plan_ign_bati="3")
        with self.assertRaisesRegex(SystemExit, "préciser"):
            v.restore_tiles(["plan-ign", "plan-ign-bati"], None)
        self.assertEqual((self.online("plan-ign"), self.online("plan-ign-bati")), ("2", "3"))

    def save_site(self, text):
        dist = Path(tempfile.mkdtemp(dir=self.tmp))
        (dist / "assets").mkdir()
        (dist / "assets/index-1.js").write_text(text)
        (dist / "index.html").write_text(text)
        return v.save_site(dist, "0123456789abcdef")

    def restore_site(self, wanted):
        folder = Path(tempfile.mkdtemp(dir=self.tmp)) / "dist"
        v.restore_site(wanted, folder)
        self.assertEqual((folder / "assets/index-1.js").read_text(), (folder / "index.html").read_text())
        return (folder / "index.html").read_text()

    def test_site(self):
        saved = [self.save_site(f"v{i}") for i in range(1, 13)]
        self.assertEqual(saved[0], "20270101T000000Z-0123456")
        self.assertEqual(list(v.versions("site")), saved[:1:-1])
        self.assertEqual(self.restore_site("precedente"), "v11")
        self.assertEqual(v.held(), {"site": saved[10]})
        # Encore un cran en arrière, puis une version choisie.
        self.assertEqual(self.restore_site("precedente"), "v10")
        self.assertEqual(self.restore_site(saved[11]), "v12")
        with self.assertRaisesRegex(SystemExit, "absente"):
            self.restore_site("../../secret")
        v.release("site")
        self.assertEqual(v.held(), {})

    def test_no_older_site(self):
        for _ in range(2):
            with self.assertRaisesRegex(SystemExit, "plus ancienne"):
                self.restore_site("precedente")
            self.save_site("v1")
        self.assertEqual(v.held(), {})

    def test_listing(self):
        self.publish(maritime="a")
        self.publish(maritime="b")
        v.restore_tiles(["maritime"], None)
        site = self.save_site("v1")
        table = v.listing()
        self.assertIn("| maritime | **en ligne** (remise à la main : 20270102T000000Z) | illisible |", table)
        self.assertIn("| maritime | `20270103T000000Z` |", table)
        self.assertIn(f"`{site}` (**en ligne**)", table)


@unittest.skipUnless(shutil.which("rclone"), "rclone absent")
class VersionsWithRclone(Versions):
    def connect(self):
        bucket = self.tmp / "bucket"
        bucket.mkdir()
        env = {"RCLONE_CONFIG": "/dev/null", "RCLONE_CONFIG_SCW_TYPE": "local", "BUCKET": str(bucket)}
        self.enterContext(mock.patch.dict(os.environ, env))


if __name__ == "__main__":
    unittest.main()
