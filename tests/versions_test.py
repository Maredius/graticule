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


class Stepped:
    """Fonction lancée dans un fil, qui s'arrête avant chaque étape jusqu'à `step`."""

    local = threading.local()

    def __init__(self, function):
        self.go, self.stopped = threading.Semaphore(0), threading.Semaphore(0)
        self.done, self.waiting, self.result, self.error = False, False, None, None

        def run():
            Stepped.local.current = self
            self.go.acquire()
            try:
                self.result = function()
            except (Exception, SystemExit) as err:
                self.error = err
            self.done = True
            self.stopped.release()

        threading.Thread(target=run, daemon=True).start()

    def step(self) -> bool:
        """Avance jusqu'à l'étape suivante ; faux une fois la fonction finie."""
        if not self.done:
            self.go.release()
            self.stopped.acquire()
        return not self.done

    @staticmethod
    def pause(waiting=False):
        if current := getattr(Stepped.local, "current", None):
            current.waiting = waiting
            current.stopped.release()
            current.go.acquire()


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

    def held(self):
        """Version de la dernière suspension de chaque jeu."""
        names = {f.split(".")[0] for f in v.files(v.VERSIONS) if f.endswith(".hold")}
        return {n: v.holds(n)[-1].version for n in names}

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
        self.assertEqual(set(self.held()), {"bdtopo"})
        self.assertEqual(self.publish(bdtopo="encore mauvais"), 1)
        self.assertEqual(self.online("bdtopo"), "bon")
        self.assertEqual(self.publish(bdtopo="corrigé", resume=True), 0)
        self.assertEqual(self.online("bdtopo"), "corrigé")
        self.assertEqual(self.held(), {})

    def test_unknown_or_mismatched_version_changes_nothing(self):
        with self.assertRaisesRegex(SystemExit, "aucune"):
            v.restore_tiles(["hta"], None)
        self.publish(hta="a")
        self.publish(hta="b")
        with self.assertRaisesRegex(SystemExit, "20270102T000000Z"):
            v.restore_tiles(["hta"], "20200101T000000Z")
        self.assertEqual((self.online("hta"), self.held()), ("b", {}))
        # Plan IGN et ses bâtiments : jamais des versions de deux fabrications différentes.
        self.publish(plan_ign="1")
        self.publish(plan_ign="2", plan_ign_bati="2")
        self.publish(plan_ign_bati="3")
        with self.assertRaisesRegex(SystemExit, "en commun"):
            v.restore_tiles(["plan-ign", "plan-ign-bati"], None)
        self.assertEqual((self.online("plan-ign"), self.online("plan-ign-bati")), ("2", "3"))

    def restore_during_upload(self, **options):
        """Retour arrière demandé pendant que `publish_tiles` copie : il attend, puis s'applique."""
        real, thread, errors, before = v.archive_tiles, [], [], len(v.holds("rpg"))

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
                while len(v.holds("rpg")) == before:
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
        self.assertIn("rpg", self.held())
        self.assertFalse([f for f in v.files(v.VERSIONS) if f.endswith(".lock")])

    def test_restore_during_manual_upload(self):
        for body in "ABX":
            self.publish(rpg=body * LARGE)
        v.restore_tiles(["rpg"], None)  # B en ligne, X gardée
        self.restore_during_upload(resume=True)
        self.assertEqual(self.online("rpg"), "X" * LARGE)
        self.assertIn("rpg", self.held())

    def test_same_version_asked_again_during_manual_upload(self):
        """Un premier retour arrière a échoué après sa suspension ; il est relancé pendant un dépôt."""
        for body in "AB":
            self.publish(rpg=body * LARGE)
        version = v.previous_tiles(["rpg"])
        v.hold("rpg", version)
        self.restore_during_upload(resume=True, version=version)
        self.assertEqual(self.online("rpg"), "A" * LARGE)
        self.assertEqual(self.held(), {"rpg": version})

    def test_restore_during_manual_build(self):
        """Fabrication lancée à la main, puis retour arrière avant le dépôt : il l'emporte."""
        launched = datetime.datetime.now(datetime.timezone.utc)
        self.publish(hta="A")
        self.publish(hta="B")
        v.restore_tiles(["hta"], None)
        self.assertEqual(self.publish(launched=launched, hta="C"), 1)
        self.assertEqual(self.online("hta"), "A")
        self.assertIn("hta", self.held())

    def failing(self, *calls):
        """Fait échouer ces copies vers `tiles/` (comptées à partir de 1)."""
        real, count = v.rclone, itertools.count(1)

        def rclone(command, *args, **kw):
            online = command == "copyto" and f"{v.TILES}/" in args[-1] and v.VERSIONS not in args[-1]
            if online and next(count) in calls:
                raise subprocess.CalledProcessError(1, "rclone")
            return real(command, *args, **kw)

        return mock.patch.object(v, "rclone", rclone)

    def test_failed_pair(self):
        """Plan IGN et ses bâtiments restent de la même génération, quel que soit le fichier en échec."""
        pair = ["plan-ign", "plan-ign-bati"]

        def state():
            return [(self.online(n), self.kept(n)) for n in pair]

        for generation in "12":
            self.publish(plan_ign=f"A{generation}", plan_ign_bati=f"B{generation}")
        before, version = state(), v.previous_tiles(pair)
        self.assertEqual(before, [("A2", ["A1"]), ("B2", ["B1"])])
        for call in (1, 2):
            with self.failing(call), self.assertRaises(subprocess.CalledProcessError):
                self.publish(plan_ign="A3", plan_ign_bati="B3")
            self.assertEqual((state(), self.held()), (before, {}), call)
        for call in (1, 2):
            with self.failing(call), self.assertRaises(subprocess.CalledProcessError):
                v.restore_tiles(pair, version)
            self.assertEqual(state(), before, call)
        # Relancé tel quel, le retour arrière aboutit.
        v.restore_tiles(pair, version)
        self.assertEqual(state(), [("A1", ["A2"]), ("B1", ["B2"])])

    def test_failed_pair_left_mixed(self):
        """La remise en place échoue aussi : la version précédente rétablit le couple."""
        pair = ["plan-ign", "plan-ign-bati"]
        for generation in "12":
            self.publish(plan_ign=f"A{generation}", plan_ign_bati=f"B{generation}")
        with self.failing(2, 3), self.assertRaises(subprocess.CalledProcessError):
            self.publish(plan_ign="A3", plan_ign_bati="B3")
        self.assertNotEqual((self.online("plan-ign"), self.online("plan-ign-bati")), ("A2", "B2"))
        v.restore_tiles(pair, None)
        self.assertEqual((self.online("plan-ign"), self.online("plan-ign-bati")), ("A2", "B2"))

    def test_copy_of_online_file_is_not_previous(self):
        """Un dépôt arrêté net laisse parmi les versions une copie du fichier en ligne."""
        self.publish(hta="A")
        self.publish(hta="B")
        v.archive_tiles("hta", v.stamp())
        self.assertEqual(self.kept("hta"), ["B", "A"])
        v.restore_tiles(["hta"], None)
        self.assertEqual(self.online("hta"), "A")

    def test_every_crossing(self):
        """Un dépôt et un retour arrière simultanés, arrêtés chacun à toutes leurs étapes.

        Une étape est un appel à rclone ou une attente : `ahead` étapes du dépôt, `behind` du retour
        arrière, puis chacun avance tant qu'il n'attend pas l'autre. Bucket en mémoire seulement.
        """
        launched_s = 1_000
        for launched, held_before in itertools.product((None, launched_s), (False, True)):
            if launched is None and held_before:
                continue  # refusé d'emblée : test_restored_tiles_wait_for_a_manual_run
            ahead, outcomes, more = 0, set(), True
            while more:
                behind, more_behind = 0, True
                while more_behind:
                    more, more_behind, outcome = self.cross(launched, held_before, ahead, behind)
                    outcomes.add(outcome)
                    behind += 1
                ahead += 1
            self.assertGreater(ahead, 15)
            # Les deux ordres se produisent : dépôt refusé, ou fait puis remplacé.
            self.assertTrue({(1, True), (0, True)} <= outcomes, outcomes)

    def cross(self, launched_s, held_before, ahead, behind):
        bucket, clock = MemoryBucket(), itertools.count(1_000_000_000)
        days = itertools.count(1)
        with (
            mock.patch.object(v, "rclone", bucket),
            mock.patch.object(v.time, "time_ns", lambda: next(clock)),
            mock.patch.object(v, "stamp", lambda: f"202701{next(days):02}T000000Z"),
        ):
            for body in "AB":
                self.publish(rpg=body * LARGE)
            if held_before:
                v.restore_tiles(["rpg"], None)
            old = v.holds("rpg")
            clock = itertools.count(2_000 * 10**9)
            launched = launched_s and datetime.datetime.fromtimestamp(launched_s, datetime.timezone.utc)
            upload = Stepped(lambda: self.publish(launched=launched, rpg="C" * LARGE))
            restore = Stepped(lambda: v.restore_tiles(["rpg"], None))

            def rclone(*args, **kw):
                Stepped.pause()
                return bucket(*args, **kw)

            with (
                mock.patch.object(v, "rclone", rclone),
                mock.patch.object(v.time, "sleep", lambda _: Stepped.pause(waiting=True)),
            ):
                more = all([upload.step() for _ in range(ahead)])
                more_behind = all([restore.step() for _ in range(behind)]) and not restore.waiting
                for _ in range(50):
                    for each in (upload, restore):
                        while each.step() and not each.waiting:
                            pass
                self.assertTrue(upload.done and restore.done, "interblocage")

            where = f"dépôt {ahead}, retour arrière {behind}"
            self.assertIsNone(upload.error, where)
            new = [h for h in v.holds("rpg") if h not in old]
            if restore.error is None:
                self.assertNotEqual(self.online("rpg"), "C" * LARGE, where)
                self.assertEqual(len(new), 1, where)
            else:
                # Échec visible et sans trace : la version voulue venait d'être effacée.
                self.assertEqual(new, [], where)
                self.assertEqual((upload.result, self.online("rpg")), (0, "C" * LARGE), where)
            self.assertFalse([f for f in v.files(v.VERSIONS) if f.endswith(".lock")], where)
            return more, more_behind, (upload.result, restore.error is None)

    def test_stale_lock(self):
        v.set_marker(f"hta.{time.time_ns() - (v.LOCK_S + 1) * 10**9}.lock", "hta")
        with mock.patch.object(v.time, "sleep", side_effect=AssertionError("attente")):
            v.wait_unlocked("hta")

    def test_marker_already_erased(self):
        """Effacé par une autre exécution entre la liste et l'effacement."""
        file, real = v.hold("hta", "20270101T000000Z"), v.rclone

        def erased(command, *args, **kw):
            if command == "deletefile":
                real(command, *args)
            return real(command, *args, **kw)

        with mock.patch.object(v, "rclone", erased):
            v.clear_marker(file)
        self.assertEqual(self.held(), {})

    def test_served(self):
        """Un des caches du site sert encore l'ancien fichier un moment après la purge."""
        self.publish(hta="ancien")
        self.publish(hta="récent")
        old, new = b"ancien", "récent".encode()

        def check(answers, slow_s=0):
            """Une réponse par essai, la dernière étant répétée ; rend le code et le nombre d'essais."""
            tries = []

            def read_range(url, start, length, timeout_s):
                body = answers[min(len(tries), len(answers) - 1)]
                return body[start : start + length], len(body)

            with (
                mock.patch.object(v.tiles_refresh, "read_range", read_range),
                mock.patch.object(v.time, "sleep", tries.append),
                mock.patch.object(v.time, "monotonic", lambda: sum(tries) + slow_s * len(tries)),
            ):
                code = v.check_served(["hta"])
                return code, len(tries) + (code == 0)

        self.assertEqual(check([new]), (0, v.SERVED_IN_A_ROW))
        # Une première bonne réponse ne suffit pas.
        self.assertEqual(check([new, new, old, new]), (0, 3 + v.SERVED_IN_A_ROW))
        tries = v.SERVED_LIMIT_S // v.SERVED_WAIT_S
        self.assertEqual(check([old]), (1, tries))
        self.assertEqual(check([new, old] * tries), (1, tries))
        # Réseau lent : moins d'essais, pas plus de temps.
        self.assertEqual(check([old], slow_s=40), (1, v.SERVED_LIMIT_S // (v.SERVED_WAIT_S + 40)))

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
        self.assertEqual(self.held(), {"site": saved[10]})
        # Encore un cran en arrière, puis une version choisie.
        v.confirm_site(saved[10])
        self.assertEqual(self.restore_site("precedente"), "v10")
        self.assertEqual(self.restore_site(saved[11]), "v12")
        with self.assertRaisesRegex(SystemExit, "absente"):
            self.restore_site("../../secret")
        v.release(v.holds("site"))
        self.assertEqual(self.held(), {})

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
        self.assertEqual(self.held(), {})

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
