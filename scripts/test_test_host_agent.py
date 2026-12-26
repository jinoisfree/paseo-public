"""시험용 컴퓨터 쪽 실행기(modules/test-host/agent.py)를 실제 sandbox-exec으로 시험한다.

다른 컴퓨터에 접속하지 않고 창·알림·소리도 띄우지 않는다. 화면 차단은 통로 조회 결과로만 판정한다.
화면·전원·입력 상태는 PATH 앞에 둔 가짜 pmset·ioreg·python3(화면 꺼짐 조회만)로 만든다.
"""
import ctypes
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

MODULE = Path(__file__).resolve().parents[1] / "modules/test-host"
PYTHON = "/usr/bin/python3"  # 시험용 컴퓨터와 같은 실행 파일
spec = importlib.util.spec_from_file_location("test_host_agent", MODULE / "agent.py")
agent = importlib.util.module_from_spec(spec)
with mock.patch.object(sys, "dont_write_bytecode", True):  # 설비 폴더에 __pycache__를 남기지 않는다.
    spec.loader.exec_module(agent)

needs_sandbox = unittest.skipIf(agent.libc.sandbox_check(os.getpid(), None, 0) != 0,
                                "시험 자체가 차단 안에서 돌아 차단을 겹쳐 걸 수 없음")

AC, BATTERY = "Now drawing from 'AC Power'\n", "Now drawing from 'Battery Power'\n"
FAKES = {
    "pmset": 'echo >> "$FAKE/checks"\ncat "$FAKE/power"',
    "caffeinate": 'echo "$*" >> "$FAKE/holds"',
    "ioreg": 'case "$*" in *Root*) cat "$FAKE/root";; *) cat "$FAKE/hid";; esac',
    "python3": 'case "$*" in *CGDisplayIsAsleep*) cat "$FAKE/asleep";; *) exec /usr/bin/python3 "$@";; esac',
}

# 떨어져 나가는 자손들. 하나라도 정리에서 빠지면 60초 동안 남는다.
SPAWN = '''
import ctypes, os, signal, sys, time
here = os.path.dirname(os.path.abspath(__file__))
def ready(kind):
    open(os.path.join(here, kind + ".pid"), "w").write(str(os.getpid()))
def stay(kind):
    ready(kind); time.sleep(60); os._exit(0)
if sys.argv[1:] == ["disclaimed"]:
    lib = ctypes.CDLL(None)
    assert lib.responsibility_get_pid_responsible_for_pid(os.getpid()) == os.getpid()
    stay("disclaimed")
if not os.fork(): stay("child")
if not os.fork(): os.setsid(); stay("setsid")
if not os.fork():
    os.setsid()
    if os.fork(): os._exit(0)
    stay("double")
if not os.fork():
    os.setsid(); signal.signal(signal.SIGCHLD, signal.SIG_IGN); ready("forker"); end = time.time() + 60
    while time.time() < end:
        if not os.fork(): time.sleep(1); os._exit(0)
        time.sleep(0.02)
    os._exit(0)
if not os.fork():  # 자식을 낳고 바로 사라지기를 되풀이한다. ps 목록에는 잡히지 않는다.
    os.setsid(); ready("chain"); count, end = 0, time.time() + 60
    while time.time() < end:
        count += 1
        if count % 20 == 0: open(os.path.join(here, "beat"), "w").close()
        if os.fork(): os._exit(0)
    os._exit(0)
lib = ctypes.CDLL(None)
attr = ctypes.c_void_p(); lib.posix_spawnattr_init(ctypes.byref(attr))
assert lib.responsibility_spawnattrs_setdisclaim(ctypes.byref(attr), 1) == 0
argv = [sys.executable.encode(), os.path.abspath(__file__).encode(), b"disclaimed", None]
envp = [f"{k}={v}".encode() for k, v in os.environ.items()] + [None]
assert lib.posix_spawn(ctypes.byref(ctypes.c_int()), argv[0], None, ctypes.byref(attr),
                       (ctypes.c_char_p * len(argv))(*argv), (ctypes.c_char_p * len(envp))(*envp)) == 0
kinds = ("child", "setsid", "double", "forker", "chain", "disclaimed")
while not all(os.path.exists(os.path.join(here, kind + ".pid")) for kind in kinds): time.sleep(0.02)
ready("all")
if sys.argv[1:] != ["leave"]: time.sleep(60)
'''

LOOK_UP = '''
import ctypes, json, sys
lib = ctypes.CDLL(None); port = ctypes.c_uint()
print(json.dumps({name: lib.bootstrap_look_up(ctypes.c_uint.in_dll(lib, "bootstrap_port"), name.encode(),
                                              ctypes.byref(port)) for name in sys.argv[1:]}))
'''


def console(uid=None, locked=False, **user) -> bytes:
    other = {"kCGSSessionOnConsoleKey": False, "kCGSSessionUserIDKey": 1}
    user = {"kCGSSessionOnConsoleKey": True, "kCGSSessionUserIDKey": os.getuid() if uid is None else uid, **user}
    return plistlib.dumps({"IOConsoleLocked": locked, "IOConsoleUsers": [other, user]})


def idle(seconds) -> str:
    return f'  | |   "HIDIdleTime" = {int(seconds * 10**9)}\n'


def hours_around_now() -> str:
    now = time.time()
    return "-".join(time.strftime("%H:%M", time.localtime(now + shift)) for shift in (-3600, 3600))


def until(condition, seconds=20) -> bool:
    deadline = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > deadline:
            return False
        time.sleep(0.02)
    return True


class HostCase(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.base, True)
        self.fake, self.home, self.spot = (self.base / name for name in ("bin", "home", "spot"))
        for path in (self.fake, self.home, self.spot):
            path.mkdir()
        self.addCleanup(lambda: subprocess.run(["pkill", "-9", "-f", str(self.spot)]))
        for name, text in FAKES.items():
            (self.fake / name).write_text(f"#!/bin/bash\n{text}\n")
            (self.fake / name).chmod(0o755)
        self.set(power=AC, root=console(), hid=idle(601), asleep="0\n")
        self.env = {"HOME": str(self.home), "FAKE": str(self.fake), "VIRTUAL_ENV": "/nowhere",
                    "PATH": f"{self.fake}:/usr/bin:/bin:/usr/sbin:/sbin"}
        (self.spot / "spawn.py").write_text(SPAWN)
        self.spawn = [PYTHON, str(self.spot / "spawn.py")]

    def set(self, **states):
        for name, value in states.items():  # 읽는 도중의 빈 파일이 보이지 않게 바꿔 끼운다.
            (self.fake / "next").write_bytes(value if isinstance(value, bytes) else value.encode())
            os.replace(self.fake / "next", self.fake / name)

    def discard(self, folder):
        agent.end_marked(str(folder))
        agent.remove(str(folder))

    def make_folder(self) -> Path:
        name = subprocess.check_output(["/usr/bin/mktemp", "-d", "/private/tmp/paseo-test.XXXXXX"], text=True).strip()
        self.addCleanup(self.discard, name)
        return Path(name)

    def boxed(self, folder, *command, profile="screen-block.sb", **options) -> subprocess.Popen:
        """agent.py를 거치지 않고 저장소의 차단 규칙 안에서 바로 띄운다."""
        process = subprocess.Popen(["/usr/bin/sandbox-exec", "-D", f"MARK={folder}/mark", "-D", f"SIBLING={folder}/sibling",
                                    "-D", f"HOME={self.home}", "-f", str(MODULE / profile), *command], cwd=self.base, env=self.env, text=True, **options)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def prepare(self, screen=False, hours=None) -> dict:
        done = subprocess.run([PYTHON, "-", "prepare", json.dumps({"screen": screen, "hours": hours})], timeout=30,
                              input=(MODULE / "agent.py").read_bytes(), env=self.env, capture_output=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        answer = json.loads(done.stdout.splitlines()[-1])
        if "ok" in answer:
            self.addCleanup(self.discard, os.path.realpath(answer["ok"]))
        return answer

    def start(self, *command, setup=None, cwd="", jobs=None, screen=False, hours=None, history=None, files=(),
              loosen="") -> subprocess.Popen:
        folder = self.make_folder()
        for name in ("agent.py", "screen-block.sb", "screen-allow.sb"):
            shutil.copy(MODULE / name, folder)
        for name in ("screen-block.sb", "screen-allow.sb"):
            with open(folder / name, "a") as file:
                file.write(loosen)
        (folder / "repo").mkdir()
        for name, text in dict(files).items():
            (folder / "repo" / name).write_text(text)
        shutil.copy(history or self.history(), folder / "history")
        (folder / "job.json").write_text(json.dumps({
            "cwd": cwd, "setup": setup, "command": list(command), "jobs": jobs, "screen": screen, "hours": hours}))
        process = subprocess.Popen([PYTHON, str(folder / "agent.py"), "run", str(folder)], env=self.env,
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        process.folder = folder
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        for pipe in (process.stdin, process.stdout, process.stderr):
            self.addCleanup(pipe.close)
        return process

    def finish(self, process) -> tuple:
        """표준 입력을 열어 둔 채 끝까지 읽는다. (시험 출력, 결과)"""
        guard = threading.Timer(60, process.kill)
        guard.start()
        output = process.stdout.read()
        guard.cancel()
        body, mark, answer = output.rpartition(f"\n@@test-host {process.folder.name} ".encode())
        self.assertTrue(mark and answer.endswith(b"}\n"), output + process.stderr.read())
        self.assertFalse(process.folder.exists())
        return body.decode(), json.loads(answer)

    def run_job(self, *command, **options) -> tuple:
        return self.finish(self.start(*command, **options))

    def git(self, *args) -> bytes:
        return subprocess.check_output(["git", "-c", "user.name=t", "-c", "user.email=user@example.com", *args],
                                       cwd=self.base / "source", env=self.env)

    def history(self) -> Path:
        bundle = self.base / "history"
        if not bundle.exists():
            source = self.base / "source"
            source.mkdir()
            self.git("init", "-q")
            for text in ("old\n", "new\n"):
                (source / "note.txt").write_text(text)
                self.git("add", "-A")
                self.git("commit", "-qm", "change")
            self.git("bundle", "create", "-q", str(bundle), "HEAD")
        return bundle

    def holds(self) -> list:
        file = self.fake / "holds"
        return file.read_text().splitlines() if file.exists() else []

    def spawned(self) -> bool:
        return (self.spot / "all.pid").exists()

    def all_gone(self) -> bool:
        """agent.py의 표식 판정과 별개로, 명령줄과 살아 있다는 기록으로 확인한다."""
        if subprocess.run(["pgrep", "-f", str(self.spot)], stdout=subprocess.DEVNULL).returncode == 0:
            return False
        beat = self.spot / "beat"
        return not beat.exists() or time.time() - beat.stat().st_mtime > 0.3


class ConditionTests(unittest.TestCase):
    """판정 함수를 직접 부른다."""

    def judge(self, **change):
        values = {"hours": "01:00-05:00", "minute": 120, "uid": 501, "power": AC.encode(), "asleep": b"0\n",
                  "root": console(501), "hid": idle(600).encode(), **change}
        return agent.judge(**values)

    def test_all_conditions_met(self):
        self.assertEqual(self.judge(), "")

    def test_each_condition_stops_with_its_own_reason(self):
        for change, reason in (
                ({"minute": 60 * 12}, "시간"), ({"hours": None}, "시간"),
                ({"power": BATTERY.encode()}, "전원"), ({"power": b"Now drawing from 'UPS Power'"}, "전원"),
                ({"power": b""}, "전원"),
                ({"asleep": b"1\n"}, "꺼져"), ({"asleep": b""}, "읽지 못함"), ({"asleep": b"none\n"}, "읽지 못함"),
                ({"root": console(501, locked=True)}, "잠겨"),
                ({"root": console(501, CGSSessionScreenIsLocked=True)}, "잠겨"),
                ({"root": console(502)}, "사용자"),
                ({"root": plistlib.dumps({"IOConsoleLocked": False, "IOConsoleUsers": []})}, "사용자"),
                ({"root": plistlib.dumps({"IOConsoleUsers": []})}, "읽지 못함"),
                ({"root": b""}, "읽지 못함"), ({"root": b"<plist>"}, "읽지 못함"),
                ({"hid": idle(599).encode()}, "입력"), ({"hid": b""}, "읽지 못함")):
            with self.subTest(change=change):
                self.assertIn(reason, self.judge(**change))

    def test_hours_boundaries_and_midnight(self):
        for hours, clock, expected in (
                ("01:00-05:00", "00:59", False), ("01:00-05:00", "01:00", True), ("01:00-05:00", "04:59", True),
                ("01:00-05:00", "05:00", False), ("23:00-05:00", "22:59", False), ("23:00-05:00", "23:00", True),
                ("23:00-05:00", "00:00", True), ("23:00-05:00", "04:59", True), ("23:00-05:00", "05:00", False),
                ("05:00-05:00", "05:00", False), ("1:00-5:00", "02:00", False), ("01:00-24:00", "02:00", False),
                ("01:00-05:00 ", "02:00", False), ("", "02:00", False), (None, "02:00", False)):
            with self.subTest(hours=hours, clock=clock):
                self.assertEqual(agent.in_hours(hours, int(clock[:2]) * 60 + int(clock[3:])), expected)

    def test_real_state_is_read_without_an_exception(self):
        self.assertIsInstance(agent.judge("01:00-05:00", 120, os.getuid(), *agent.read_status()), str)

    def test_silence_of_30_seconds_stops(self):
        with mock.patch.object(agent.signal, "signal"), mock.patch.object(agent.select, "select", return_value=([],)):
            watch = agent.Watch()
            watch.heard -= 29
            watch.tick()
            watch.heard -= 1
            with self.assertRaisesRegex(agent.Stopped, "30초"):
                watch.tick()


class PrepareTests(HostCase):
    def test_makes_a_private_folder_with_an_empty_repo(self):
        folder = Path(self.prepare()["ok"])
        self.assertRegex(str(folder), r"^/tmp/paseo-test\.[A-Za-z0-9]{6}$")
        self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
        self.assertEqual([path.name for path in folder.iterdir()], ["repo"])
        self.assertEqual(list((folder / "repo").iterdir()), [])

    def test_it_stays_awake_until_the_run_begins_and_tells_its_address(self):
        answer = self.prepare()
        near = answer["near"]
        self.assertTrue(near == "" or socket.inet_aton(near) and near.count(".") == 3, near)
        self.assertTrue(until(self.holds))
        self.set(power=f"{BATTERY} -InternalBattery-0 (id=1)\t9%; discharging\n")
        self.assertIn("no", self.prepare())
        self.assertEqual(self.holds(), [f"-s /bin/sh -c {agent.RECEIVING} receiving {answer['ok']}"])

    @needs_sandbox
    def test_the_real_hold_while_receiving_ends_when_the_run_begins_or_the_folder_goes(self):
        for end in (lambda folder: (folder / "pid").write_text("1"), shutil.rmtree):
            folder = self.make_folder()
            held = lambda: subprocess.run(["pgrep", "-f", f"^caffeinate -s /bin/sh .* receiving {folder}$"],
                                          stdout=subprocess.DEVNULL).returncode == 0
            agent.stay_awake("/bin/sh", "-c", agent.RECEIVING, "receiving", str(folder))
            self.assertTrue(until(held))
            time.sleep(1.5)
            self.assertTrue(held())
            end(folder)
            self.assertTrue(until(lambda: not held(), 5))

    @needs_sandbox
    def test_the_real_hold_ends_with_the_process_it_waits_for(self):
        sleeper = subprocess.Popen(["/bin/sleep", "60"])
        self.addCleanup(sleeper.wait)
        self.addCleanup(sleeper.kill)
        held = lambda: subprocess.run(["pgrep", "-f", f"caffeinate -s -w {sleeper.pid}$"],
                                      stdout=subprocess.DEVNULL).returncode == 0
        agent.stay_awake("-w", str(sleeper.pid))
        self.assertTrue(until(held))
        time.sleep(0.5)
        self.assertTrue(held())
        sleeper.kill()
        sleeper.wait()
        self.assertTrue(until(lambda: not held(), 10))

    def test_low_battery_is_refused(self):
        for source, percent, allowed in ((BATTERY, 51, True), (BATTERY, 50, False), (BATTERY, 9, False), (AC, 9, True)):
            with self.subTest(source=source, percent=percent):
                self.set(power=f"{source} -InternalBattery-0 (id=1)\t{percent}%; discharging; 3:00 remaining\n")
                answer = self.prepare()
                self.assertEqual("ok" in answer, allowed)
                if not allowed:
                    self.assertEqual(answer, {"no": f"배터리 {percent}%"})

    def test_missing_git_is_refused(self):
        with mock.patch.dict(os.environ, self.env), mock.patch.object(agent.shutil, "which", return_value=None):
            self.assertEqual(agent.refusal({"screen": False, "hours": None}), "git이 없음")

    def test_screen_conditions_are_checked_only_for_screen_tests(self):
        self.assertIn("ok", self.prepare(True, hours_around_now()))
        self.set(asleep="1\n")
        self.assertIn("ok", self.prepare())
        self.assertEqual(self.prepare(True, hours_around_now()), {"no": "화면이 꺼져 있음"})
        self.set(asleep="0\n")
        self.assertIn("시간", self.prepare(True, None)["no"])

    def test_a_hanging_check_is_given_up_after_3_seconds(self):
        (self.fake / "ioreg").write_text("#!/bin/bash\nexec sleep 20\n")
        started = time.monotonic()
        self.assertIn("읽지 못함", self.prepare(True, hours_around_now())["no"])
        self.assertLess(time.monotonic() - started, 10)  # 멈춘 명령은 20초 걸린다.

    def test_leftovers_of_dead_runs_are_removed_but_live_ones_stay(self):
        dead, live, sender, young, old, receiving, target = (self.make_folder() for _ in range(7))
        link = Path(f"/private/tmp/paseo-test.link{os.getpid()}")
        link.symlink_to(target)
        self.addCleanup(link.unlink)
        (dead / "pid").write_text("99999999")
        for folder, command_line in ((live, folder_name(live) + "/agent.py"), (sender, folder_name(sender)),
                                     (target, folder_name(target)), (receiving, folder_name(receiving) + "/repo")):
            process = subprocess.Popen([PYTHON, "-c", "import time; time.sleep(60)", command_line])
            self.addCleanup(process.wait)
            self.addCleanup(process.kill)
            if folder != receiving:
                (folder / "pid").write_text(str(process.pid))
        for folder in (old, receiving, target):
            os.utime(folder, (time.time() - 700,) * 2)
        os.utime(link, (time.time() - 700,) * 2, follow_symlinks=False)
        self.assertIn("ok", self.prepare())
        self.assertEqual([path.exists() for path in (dead, old, live, sender, young, receiving, target, link)],
                         [False, False, True, True, True, True, True, True])


def folder_name(folder: Path) -> str:
    return f"/tmp/{folder.name}"


@needs_sandbox
class ProfileTests(HostCase):
    def look_up(self, profile, *names) -> dict:
        process = self.boxed(self.base, PYTHON, "-c", LOOK_UP, *names, profile=profile, stdout=subprocess.PIPE)
        return json.loads(process.communicate(timeout=30)[0])

    def test_screen_channels_are_refused_and_an_allowed_one_answers(self):
        names = (*agent.SCREEN_CHANNELS, "com.apple.tccd", "com.apple.tccd.system")
        answers = self.look_up("screen-block.sb", *names, "com.apple.system.logger")
        self.assertEqual(answers.pop("com.apple.system.logger"), 0)
        self.assertEqual(answers, dict.fromkeys(names, agent.LOOKUP_DENIED))

    def test_operations_that_start_other_apps_are_refused(self):
        for profile, refused in (("screen-block.sb", True), ("screen-allow.sb", False)):
            process = self.boxed(self.base, "/bin/sleep", "60", profile=profile)
            ask = agent.libc.sandbox_check
            self.assertTrue(until(lambda: ask(process.pid, None, 0) == 1))
            for operation in (b"appleevent-send", b"job-creation", b"lsopen"):
                self.assertEqual(ask(process.pid, operation, 0), 1, (profile, operation))
            self.assertEqual(ask(process.pid, b"hid-control", 0), int(refused), profile)

    def test_protected_folders_are_refused_even_when_home_is_a_link(self):
        names = ("Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/Containers",
                 "Library/Group Containers", "open")
        for name in names:
            (self.home / name).mkdir(parents=True)
            (self.home / name / "file").write_text("secret")
        (self.base / "link").symlink_to(self.home)
        self.env["HOME"] = str(self.base / "link")
        code = '''
import json, os, sys
def works(action):
    try: action(); return True
    except PermissionError: return False
home = os.path.expanduser("~")
result = {name: [works(lambda: open(f"{home}/{name}/file").read()), works(lambda: os.listdir(f"{home}/{name}")),
                 works(lambda: open(f"{home}/{name}/new", "w"))] for name in sys.argv[1:]}
print(json.dumps([result, works(lambda: os.listdir("/Volumes"))]))
'''
        output, answer = self.run_job(PYTHON, "-c", code, *names)
        self.assertEqual(answer, {"done": 0}, output)
        self.assertEqual(json.loads(output), [{name: [name == "open"] * 3 for name in names}, False])

    def test_marks_identify_only_this_run_and_cleanup_is_fast(self):
        folder, other = self.make_folder(), self.make_folder()
        mine = self.boxed(folder, *self.spawn)
        neighbour = self.boxed(other, "/bin/sleep", "60")
        self.assertTrue(until(self.spawned))
        started = time.monotonic()
        self.assertTrue(agent.end_marked(str(folder)))
        self.assertLess(time.monotonic() - started, 1.5)
        self.assertEqual(mine.wait(5), -signal.SIGKILL)
        self.assertTrue(until(self.all_gone, 2))
        self.assertIsNone(neighbour.poll())

    def test_processes_left_by_a_dead_run_are_ended_before_its_folder_is_removed(self):
        folder = self.make_folder()
        for name in ("mark", "sibling"):
            (folder / name).touch()
        self.boxed(folder, *self.spawn)
        self.assertTrue(until(self.spawned))
        (folder / "pid").write_text("99999999")
        self.assertIn("ok", self.prepare())
        self.assertFalse(folder.exists())
        self.assertTrue(until(self.all_gone, 2))


@needs_sandbox
class RunTests(HostCase):
    def test_command_receives_the_agreed_environment(self):
        self.env["PATH"] = "/usr/bin:/bin"
        tool = self.home / ".local/bin/tool"
        tool.parent.mkdir(parents=True)
        tool.write_text('#!/bin/bash\necho "$TEST_HOST_PLACE $TEST_HOST_JOBS $TEST_HOST_WORK $TMPDIR"\n'
                        'echo "${VIRTUAL_ENV-none} ${SDKROOT-none} $PATH"\nls -A "$TEST_HOST_WORK" "$TMPDIR"\n'
                        'pwd; /bin/ps -o ni= -p $$\nyes | head -n 1; echo "${PIPESTATUS[0]}"\necho error >&2\n')
        tool.chmod(0o755)
        process = self.start("tool")
        folder = str(process.folder)
        output, answer = self.finish(process)
        self.assertEqual(answer, {"done": 0}, output)
        self.assertEqual([line.strip() for line in output.splitlines()], [
            f"remote {os.cpu_count()} {folder}/w {folder}/t/",
            f"none none /usr/bin:/bin:{self.home}/.local/bin:/opt/homebrew/bin:/usr/local/bin",
            f"{folder}/t/:", "", f"{folder}/w:", f"{folder}/repo", str(min(os.nice(0) + 10, 20)), "y", "141", "error"])

    def test_it_stays_awake_as_long_as_the_run(self):
        process = self.start("/bin/bash", "-c", "exit 0")
        self.assertEqual(self.finish(process)[1], {"done": 0})
        self.assertEqual(self.holds(), [f"-s -w {process.pid}"])

    def test_uncommitted_files_and_history_are_restored(self):
        output, answer = self.run_job(
            "/bin/bash", "-c", 'git show HEAD~1:note.txt; cat note.txt; git status --short; echo "$TEST_HOST_JOBS"',
            files={"note.txt": "not committed\n", "more.txt": "x"}, jobs=3)
        self.assertEqual((output, answer), ("old\nnot committed\n M note.txt\n?? more.txt\n3\n", {"done": 0}))

    def test_exit_codes_tell_setup_and_test_failures_apart(self):
        plain = {"plain.txt": "x"}
        for expected, command, options in (
                ({"done": 7}, ["/bin/bash", "-c", "exit 7"], {}),
                ({"done": 127}, ["/bin/bash", "-c", "exit 127"], {}),
                ({"done": 143}, ["/bin/bash", "-c", "kill -TERM $$"], {}),
                ({"setup": 5}, ["/usr/bin/touch", str(self.spot / "ran")], {"setup": "exit 5"}),
                ({"setup": 127}, ["no-such-command"], {}),
                ({"setup": 127}, ["./plain.txt"], {"files": plain}),
                ({"setup": 127}, ["/usr/bin/touch", str(self.spot / "ran")], {"cwd": "missing"})):
            with self.subTest(expected=expected, command=command):
                self.assertEqual(self.run_job(*command, **options)[1], expected)
        self.assertFalse((self.spot / "ran").exists())

    def test_input_is_empty_and_output_keeps_its_missing_newline(self):
        self.assertEqual(self.run_job("/bin/bash", "-c", "cat; printf abc", setup="cat"), ("abc", {"done": 0}))

    def test_nothing_runs_when_the_block_cannot_be_set(self):
        readable = '(allow file-read-data (literal (param "MARK")))\n'
        for screen, loosen in ((False, "(allow mach-lookup)\n"), (False, readable), (True, readable),
                               (False, "(broken\n")):
            with self.subTest(screen=screen, loosen=loosen):
                touch = f"/usr/bin/touch {self.spot}/ran"
                answer = self.run_job("/bin/bash", "-c", touch, setup=touch, loosen=loosen, screen=screen,
                                      hours=hours_around_now())[1]
                self.assertEqual(answer, {"stopped": "화면 차단을 걸 수 없음"})
                self.assertFalse((self.spot / "ran").exists())

    def test_leftover_children_are_ended_after_a_normal_finish(self):
        for more in ("", '; rm "$TEST_HOST_WORK/../sibling"', '; rm -rf "${TEST_HOST_WORK%/w}"; [ ! -e "${TEST_HOST_WORK%/w}/job.json" ] || exit 9'):
            with self.subTest(more=more):
                (self.spot / "all.pid").unlink(missing_ok=True)
                self.assertEqual(self.run_job("/bin/bash", "-c", f"{' '.join(self.spawn)} leave{more}; exit 3")[1],
                                 {"done": 3})
                self.assertTrue(self.spawned() and until(self.all_gone, 2))

    def test_an_unrelated_sandboxed_process_is_left_alone(self):
        rule = '(version 1)(allow default)(deny file-read-data (subpath "/private/tmp"))'
        stranger = subprocess.Popen(["/usr/bin/sandbox-exec", "-p", rule, "/bin/sleep", "60"])
        self.addCleanup(stranger.wait)
        self.addCleanup(stranger.kill)
        self.assertTrue(until(lambda: agent.libc.sandbox_check(stranger.pid, None, 0) == 1))
        self.assertEqual(self.run_job("/usr/bin/true")[1], {"done": 0})
        self.assertIsNone(stranger.poll())

    def test_disconnection_and_signals_end_every_descendant(self):
        for stop in ("close", "close during setup", signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            with self.subTest(stop=stop):
                (self.spot / "all.pid").unlink(missing_ok=True)
                if stop == "close during setup":
                    process = self.start("/usr/bin/true", setup=" ".join(self.spawn))
                else:
                    process = self.start(*self.spawn)
                self.assertTrue(until(self.spawned))
                started = time.monotonic()
                if isinstance(stop, str):
                    process.stdin.close()
                else:
                    process.send_signal(stop)
                self.assertTrue(until(self.all_gone, 10))
                self.assertLess(time.monotonic() - started, 10)
                self.assertIn("끊김" if isinstance(stop, str) else "신호", self.finish(process)[1]["stopped"])

    def test_only_its_own_temporary_folder_is_ever_removed(self):
        link = Path(f"/private/tmp/paseo-test.run{os.getpid()}")
        link.symlink_to(self.spot)
        self.addCleanup(link.unlink)
        for folder in (self.spot, link):
            done = subprocess.run([PYTHON, str(MODULE / "agent.py"), "run", str(folder)], env=self.env,
                                  stdin=subprocess.DEVNULL, capture_output=True, text=True)
            self.assertNotEqual(done.returncode, 0)
            self.assertNotIn("@@test-host", done.stdout)
            self.assertTrue((self.spot / "spawn.py").exists() and link.is_symlink())

    def test_folders_made_read_only_by_the_command_are_removed(self):
        code = 'mkdir -p "$TEST_HOST_WORK/a/b"; touch "$TEST_HOST_WORK/a/b/c"; chmod 500 "$TEST_HOST_WORK/a/b"'
        self.assertEqual(self.run_job("/bin/bash", "-c", code)[1], {"done": 0})

    def test_conditions_are_checked_again_right_before_the_command(self):
        answer = self.run_job("/usr/bin/touch", str(self.spot / "ran"), screen=True, hours=hours_around_now(),
                              setup='echo 1 > "$FAKE/asleep"')[1]
        self.assertEqual(answer, {"stopped": "화면이 꺼져 있음"})
        self.assertFalse((self.spot / "ran").exists())

    def test_a_condition_broken_just_before_the_end_discards_the_result(self):
        answer = self.run_job("/bin/bash", "-c", 'echo 1 > "$FAKE/asleep"; exit 1', screen=True, hours=hours_around_now())[1]
        self.assertEqual(answer, {"stopped": "화면이 꺼져 있음"})

    def test_restored_files_do_not_look_changed(self):
        self.assertEqual(self.run_job("/bin/bash", "-c", "git diff-files --quiet && git diff-index --quiet HEAD --",
                                      files={"note.txt": "new\n"})[1], {"done": 0})

    def test_a_screen_test_ends_within_10_seconds_of_a_broken_condition(self):
        """실제 5초 주기를 그대로 쓴다. 확인 직후에 어긋나게 해 가장 오래 걸리는 경우를 잰다."""
        def checks():
            return (self.fake / "checks").stat().st_size
        process = self.start(*self.spawn, screen=True, hours=hours_around_now())
        self.assertTrue(until(self.spawned))
        before = checks()
        self.assertTrue(until(lambda: checks() > before, 8))
        time.sleep(0.5)  # 이 확인이 끝나기를 기다린다.
        self.assertFalse(self.all_gone())
        flipped = time.monotonic()
        self.set(power=BATTERY)
        self.assertTrue(until(self.all_gone, 12))
        elapsed = time.monotonic() - flipped
        self.assertLess(elapsed, 10)
        print(f"조건 이탈부터 자손이 모두 사라질 때까지 {elapsed:.1f}초", file=sys.stderr)
        self.assertEqual(self.finish(process)[1], {"stopped": "전원에 연결되어 있지 않음"})


if __name__ == "__main__":
    unittest.main()
