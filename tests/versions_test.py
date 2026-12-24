"""Versions précédentes du site et des tuiles : `python3 -m unittest discover -s tests -p '*_test.py'`.

Le bucket est un dictionnaire en mémoire ; quand rclone est installé (CI), les mêmes essais passent
aussi par lui, sur un dossier local.
"""

import contextlib
import datetime
import io
import itertools
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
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
        if command in ("cat", "deletefile") and paths[0] not in self.files:
            raise subprocess.CalledProcessError(4, "rclone")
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

    def publish(self, resume=False, launched=None, **bodies):
        """`resume` : lancement à la main, après les retours arrière déjà faits."""
        folder = Path(tempfile.mkdtemp(dir=self.tmp))
        for name, body in bodies.items():
            (folder / f"{name.replace('_', '-')}.pmtiles").write_text(body)
        if resume:
            launched = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=1)
        return v.publish_tiles(folder, launched)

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
        # Plan IGN et ses bâtiments : jamais des versions de deux fabrications différentes.
        self.publish(plan_ign="1")
        self.publish(plan_ign="2", plan_ign_bati="2")
        self.publish(plan_ign_bati="3")
        with self.assertRaisesRegex(SystemExit, "en commun"):
            v.restore_tiles(["plan-ign", "plan-ign-bati"], None)
        self.assertEqual((self.online("plan-ign"), self.online("plan-ign-bati")), ("2", "3"))

    def restore_during_upload(self, **options):
        """Retour arrière demandé pendant que `publish_tiles` copie : il attend, puis s'applique."""
        real, thread, errors = v.archive_tiles, [], []

        def restore():
            try:
                v.restore_tiles(["rpg"], options.get("version"))
            except BaseException as err:  # sinon perdue avec le fil
                errors.append(err)

        def archive(name, version):
            real(name, version)
            if not thread:
                thread.append(threading.Thread(target=restore))
                thread[0].start()
                while "rpg" not in v.held() or v.held()["rpg"] == options.get("old_hold"):
                    time.sleep(0.01)

        self.patch(v, "SERVED_WAIT_S", 0.01)
        with mock.patch.object(v, "archive_tiles", archive):
            code = self.publish(resume=options.get("resume", False), rpg="C" * LARGE)
            thread[0].join(30)
        self.assertEqual((code, errors), (0, []))

    def test_restore_during_scheduled_upload(self):
        self.publish(rpg="A" * LARGE)
        self.publish(rpg="B" * LARGE)
        self.restore_during_upload()
        # B était en ligne au lancement : la version précédente est A, gardée malgré la limite d'une.
        self.assertEqual(self.online("rpg"), "A" * LARGE)
        self.assertEqual(self.kept("rpg"), ["C" * LARGE])
        self.assertIn("rpg", v.held())
        self.assertFalse([f for f in v.files(v.VERSIONS) if f.endswith(".lock")])

    def test_restore_during_manual_upload(self):
        for body in "ABX":
            self.publish(rpg=body * LARGE)
        v.restore_tiles(["rpg"], None)  # B en ligne, X gardée
        self.restore_during_upload(resume=True, old_hold=v.held()["rpg"])
        self.assertEqual(self.online("rpg"), "X" * LARGE)
        self.assertIn("rpg", v.held())

    def test_same_version_asked_again_during_manual_upload(self):
        """Un premier retour arrière a échoué après sa suspension ; il est relancé pendant un dépôt."""
        for body in "AB":
            self.publish(rpg=body * LARGE)
        version = v.previous_tiles(["rpg"])
        v.hold("rpg", version)
        self.restore_during_upload(resume=True, version=version, old_hold=v.held()["rpg"])
        self.assertEqual(self.online("rpg"), "A" * LARGE)
        self.assertEqual(v.held()["rpg"].version, version)

    def test_restore_during_manual_build(self):
        """Fabrication lancée à la main, puis retour arrière avant le dépôt : il l'emporte."""
        launched = datetime.datetime.now(datetime.timezone.utc)
        self.publish(hta="A")
        self.publish(hta="B")
        v.restore_tiles(["hta"], None)
        self.assertEqual(self.publish(launched=launched, hta="C"), 1)
        self.assertEqual(self.online("hta"), "A")
        self.assertIn("hta", v.held())

    def test_hold_without_date(self):
        """Suspension posée avant que son instant soit noté."""
        v.set_marker("hta.hold", "20270101T000000Z")
        self.assertEqual(self.publish(hta="A"), 1)
        self.assertEqual(self.publish(resume=True, hta="A"), 0)
        self.assertEqual(v.held(), {})

    def test_interrupted_upload(self):
        self.publish(hta="A")
        self.publish(hta="B")
        real = v.rclone

        def broken(command, *args, **kw):
            if command == "copyto" and any(a.startswith("64M") for a in args):
                raise subprocess.CalledProcessError(1, "rclone")
            return real(command, *args, **kw)

        with mock.patch.object(v, "rclone", broken), self.assertRaises(subprocess.CalledProcessError):
            self.publish(hta="C")
        self.assertEqual(self.kept("hta"), ["B", "A"])
        # La copie de B, toujours en ligne, n'est pas « la version précédente ».
        v.restore_tiles(["hta"], None)
        self.assertEqual(self.online("hta"), "A")

    def test_marker_erased_while_read(self):
        """Le dépôt se termine entre la liste et la lecture de son verrou."""
        real = v.rclone

        def erased(command, *args, **kw):
            if command in ("cat", "deletefile"):
                with contextlib.suppress(subprocess.CalledProcessError):
                    real("deletefile", args[0])
            return real(command, *args, **kw)

        for action in (v.wait_unlocked, lambda n: self.assertEqual(v.held(), {}), lambda n: v.clear_marker(f"{n}.lock")):
            v.lock("hta")
            v.hold("hta", "20270101T000000Z")
            with mock.patch.object(v, "rclone", erased):
                action("hta")

    def test_stale_lock(self):
        v.set_marker("hta.lock", str(int(time.time()) - v.LOCK_S - 1))
        with mock.patch.object(v.time, "sleep", side_effect=AssertionError("attente")):
            v.wait_unlocked("hta")

    def test_served(self):
        """Un des caches du site sert encore l'ancien fichier un moment après la purge."""
        self.publish(hta="ancien")
        self.publish(hta="récent")
        old, new = b"ancien", "récent".encode()

        def check(answers):
            """Une réponse par essai, la dernière étant répétée ; rend le code et le nombre d'essais."""
            tries = []

            def read_range(url, start, length):
                body = answers[min(len(tries), len(answers) - 1)]
                return body[start : start + length], len(body)

            with (
                mock.patch.object(v.tiles_refresh, "read_range", read_range),
                mock.patch.object(v.time, "sleep", tries.append),
            ):
                return v.check_served(["hta"]), len(tries) + 1

        self.assertEqual(check([new]), (0, v.SERVED_IN_A_ROW))
        # Une première bonne réponse ne suffit pas.
        self.assertEqual(check([new, new, old, new]), (0, 3 + v.SERVED_IN_A_ROW))
        self.assertEqual(check([old]), (1, v.SERVED_TRIES))
        self.assertEqual(check([new, old] * v.SERVED_TRIES), (1, v.SERVED_TRIES))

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
        self.assertEqual({n: h.version for n, h in v.held().items()}, {"site": saved[10]})
        # Encore un cran en arrière, puis une version choisie.
        v.confirm_site(saved[10])
        self.assertEqual(self.restore_site("precedente"), "v10")
        self.assertEqual(self.restore_site(saved[11]), "v12")
        with self.assertRaisesRegex(SystemExit, "absente"):
            self.restore_site("../../secret")
        v.release("site")
        self.assertEqual(v.held(), {})

    def test_failed_deployment(self):
        """Une mise en ligne interrompue n'est pas gardée ; `precedente` rend la dernière servie."""
        self.save_site("v1")
        self.save_site("v2")
        v.start_site()
        self.assertEqual(self.restore_site("precedente"), "v2")
        self.assertNotIn("en ligne", v.listing())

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
