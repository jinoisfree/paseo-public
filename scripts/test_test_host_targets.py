"""시험용 컴퓨터 도구가 끝내려는 대상이 자기 자손뿐인지 본다. 신호 함수를 모두 가짜로 바꿔 아무것도 끝내지 않는다.

modules/test-host의 종료 판정을 고치면 실제로 끝내는 시험(test_test_host*.py)보다 이 시험을 먼저 따로 돌린다.
판정이 틀리면 실제 시험은 이 계정의 다른 프로세스까지 끝낸다.
"""
import fcntl
import importlib.util
import itertools
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

MODULE = Path(__file__).resolve().parents[1] / "modules/test-host"
PYTHON = "/usr/bin/python3"


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), MODULE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    with mock.patch.object(sys, "dont_write_bytecode", True):
        spec.loader.exec_module(module)
    return module


agent, tool = load("agent"), load("test-host")

# 그냥 자식, 떨어져 나간 자식, 부모가 먼저 끝난 자식을 만든다. 명령줄의 폴더 이름으로 찾는다.
SPAWN = '''
import os, sys, time
def stay():
    open(sys.argv[1] + "/" + str(os.getpid()), "w").close(); time.sleep(60); os._exit(0)
if not os.fork(): stay()
if not os.fork(): os.setsid(); stay()
if not os.fork():
    if os.fork(): os._exit(0)
    stay()
stay()
'''


class TargetTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="targets.", dir="/private/tmp"))
        self.addCleanup(shutil.rmtree, self.base, True)
        self.folder, self.sent = self.base / "run", []
        self.real_kill = os.kill

    def fake_signals(self):
        """이 안에서는 어떤 신호도 나가지 않고 (번호, 신호)만 기록된다."""
        def record(target, number):
            self.sent.append((target, number))
        patches = mock.patch.multiple(os, kill=record, killpg=record)
        patches.start()
        self.addCleanup(patches.stop)

    def spawn(self, name, *prefix) -> set:
        """자손 넷을 띄우고 번호를 준다. 끝난 뒤에는 이 번호들만 진짜 신호로 치운다."""
        spot = self.base / name
        spot.mkdir()
        process = subprocess.Popen([*prefix, PYTHON, "-c", SPAWN, str(spot)], start_new_session=True)
        self.addCleanup(process.wait)
        deadline = time.monotonic() + 20
        while len(list(spot.iterdir())) < 4 and time.monotonic() < deadline:
            time.sleep(0.02)
        pids = {int(path.name) for path in spot.iterdir()}
        for pid in pids:
            self.addCleanup(self.real_kill, pid, signal.SIGKILL)
        self.assertEqual(len(pids), 4)
        self.assertIn(process.pid, pids)
        self.process = process
        return pids

    def boxed(self, name, folder, profile="screen-block.sb") -> set:
        return self.spawn(name, "/usr/bin/sandbox-exec", "-D", f"MARK={folder}/mark", "-D", f"SIBLING={folder}/sibling",
                          "-D", f"HOME={self.base}", "-f", str(MODULE / profile))

    def end_marked(self) -> tuple:
        with mock.patch.object(agent, "KILL_LIMIT", 1):
            answer = agent.end_marked(str(self.folder))
        return answer, {pid for pid, _ in self.sent}

    def test_nothing_is_targeted_when_the_run_left_no_descendants(self):
        self.fake_signals()
        for files in (None, (), ("sibling",), ("mark",), ("mark", "sibling")):
            with self.subTest(files=files):
                shutil.rmtree(self.folder, True)
                if files is not None:
                    self.folder.mkdir()
                    for name in files:
                        (self.folder / name).touch()
                self.assertEqual(self.end_marked(), (True, set()))
                self.assertEqual(sorted(os.listdir(self.folder)), ["mark", "sibling"])

    @unittest.skipIf(agent.libc.sandbox_check(os.getpid(), None, 0) != 0, "차단을 겹쳐 걸 수 없음")
    def test_only_descendants_of_this_run_are_targeted(self):
        for profile in ("screen-block.sb", "screen-allow.sb"):
            with self.subTest(profile=profile):
                mine = self.boxed(f"mine {profile}", self.folder, profile)
                self.boxed(f"other {profile}", self.base / "other", profile)
                self.spawn(f"free {profile}")
                self.fake_signals()
                # 아무도 끝나지 않으므로 제한 시간 뒤 거짓을 준다.
                self.assertEqual(self.end_marked(), (False, mine))
                self.assertEqual({number for _, number in self.sent}, {signal.SIGKILL})
                self.doCleanups()
                self.base.mkdir()
                self.addCleanup(shutil.rmtree, self.base, True)
                self.sent.clear()

    @unittest.skipIf(agent.libc.sandbox_check(os.getpid(), None, 0) != 0, "차단을 겹쳐 걸 수 없음")
    def test_nothing_is_ended_when_the_mark_disappears_midway(self):
        self.boxed("mine", self.folder)
        self.fake_signals()
        real = subprocess.Popen

        def without_mark(*args, **options):
            (self.folder / "mark").unlink()
            return real(*args, **options)
        with mock.patch.object(agent.subprocess, "Popen", without_mark):
            self.assertEqual(self.end_marked(), (False, set()))

    @unittest.skipIf(agent.libc.sandbox_check(os.getpid(), None, 0) != 0, "차단을 겹쳐 걸 수 없음")
    def test_the_command_cannot_remove_or_replace_the_marks(self):
        self.folder.mkdir()
        for name in ("mark", "sibling"):
            (self.folder / name).touch()
        for profile in ("screen-block.sb", "screen-allow.sb"):
            script = 'cd "$0"; rm -f mark sibling; mv mark x; echo x > sibling; rm -rf "$0"; touch y'
            subprocess.run(["/usr/bin/sandbox-exec", "-D", f"MARK={self.folder}/mark", "-D",
                            f"SIBLING={self.folder}/sibling", "-D", f"HOME={self.base}", "-f", str(MODULE / profile),
                            "/bin/bash", "-c", script, str(self.folder)], stderr=subprocess.DEVNULL)
            self.assertEqual({path.name: path.stat().st_size for path in self.folder.iterdir()},
                             {"mark": 0, "sibling": 0, "y": 0})

    def test_the_agent_itself_and_system_numbers_are_never_descendants(self):
        with mock.patch.object(agent, "libc") as libc:  # 모든 프로세스가 표식에 걸린 것처럼 답한다.
            libc.sandbox_check.side_effect = lambda pid, operation, *rest: int(
                operation is None or not rest[-1].value.endswith(b"sibling"))
            self.assertEqual([agent.belongs(pid, "/x") for pid in (-1, 0, 1, os.getpid(), 99999)],
                             [False, False, False, False, True])

    def test_a_process_that_starts_or_ends_during_the_questions_is_not_a_descendant(self):
        """없는 프로세스에는 모든 답이 1이다. 차단 밖의 남이 몇 번째 질문에서 태어나거나 끝나도 대상이 아니다."""
        for before, after in ((1, 0), (0, 1)):  # 1: 없음, 0: 차단 밖에 살아 있음
            for change in range(6):
                with self.subTest(before=before, change=change), mock.patch.object(agent, "libc") as libc:
                    libc.sandbox_check.side_effect = [before] * change + [after] * 9
                    self.assertFalse(agent.belongs(99999, "/x"))

    def test_the_sender_targets_only_the_test_and_its_descendants(self):
        self.spawn("free")
        mine = self.spawn("mine")
        self.fake_signals()
        clock = itertools.count()
        with mock.patch.object(tool.time, "monotonic", lambda: next(clock)):
            tool.end_family(self.process)
        self.assertEqual({pid for pid, _ in self.sent}, mine)

    def test_only_one_cleanup_runs_at_a_time(self):
        self.fake_signals()
        started = threading.Event()
        with mock.patch.object(agent, "PREFIX", f"{self.base}/run."), mock.patch.object(agent, "clean_each", started.set):
            other = os.open(self.base, os.O_RDONLY)
            fcntl.flock(other, fcntl.LOCK_EX)
            cleaning = threading.Thread(target=agent.clean_leftovers)
            cleaning.start()
            self.assertFalse(started.wait(0.3))
            os.close(other)
            cleaning.join(20)
        self.assertTrue(started.is_set())

    def test_a_folder_replaced_by_a_link_is_left_alone(self):
        self.fake_signals()
        target = self.base / "someone else"
        target.mkdir()
        self.folder.symlink_to(target)
        self.assertEqual(self.end_marked(), (False, set()))
        self.assertEqual(list(target.iterdir()), [])

    def test_the_sender_leaves_folders_that_may_still_have_processes(self):
        """받은 폴더를 프로세스 확인 없이 지우면 남은 자손을 다시 찾을 수 없다. agent.py는 시험이 지울 수 있다."""
        for name, files in (("sent", ("pid",)), ("before", ("pid", "agent.py")), ("ran", ("pid", "mark", "sibling"))):
            (self.base / f"stale.{name}").mkdir()
            for file in files:
                (self.base / f"stale.{name}" / file).write_text("99999999")
        with mock.patch.object(tool, "PREFIX", f"{self.base}/stale"):
            tool.clean_stale()
        self.assertEqual(sorted(os.listdir(self.base)), ["stale.before", "stale.ran"])

    def test_the_sender_ends_nothing_when_it_finds_itself(self):
        self.fake_signals()
        self.assertEqual(tool.family({os.getppid()}), set())
        self.assertEqual(self.sent, [])


if __name__ == "__main__":
    unittest.main()
