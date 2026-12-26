"""modules/test-host/test-host.py의 실행 위치 선택, 전송, 끊김 처리, 정리를 가짜 ssh로 시험한다.

가짜 ssh는 받은 명령을 이 컴퓨터의 따로 떨어진 세션에서 돌린다. 다른 컴퓨터에는 접속하지 않는다.
도구는 시험용 컴퓨터와 같은 /usr/bin/python3로 띄운다.
"""
import ctypes
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import unittest

MODULE = Path(__file__).resolve().parents[1] / "modules" / "test-host"
PYTHON = "/usr/bin/python3"
ADDRESS = "user@example.com"
THERE, HERE = "시험용 컴퓨터에서 돌림", "이 컴퓨터에서 돌림"
SSH_OPTIONS = ("-T -a -x -S none -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=5 "
               "-o ServerAliveCountMax=3 -o ClearAllForwardings=yes -o LogLevel=QUIET").split()

# $FAKE의 표시 파일로 상황을 만든다. down: 접속 불가, notools: 개발 도구 없음, stall·broken: 전송 멈춤·실패,
# drop: 시험이 started를 쓴 뒤 연결이 사라짐. 진짜처럼, 이 ssh가 죽어도 저쪽 프로세스는 입력이 끊길 뿐 남는다.
FAKE_SSH = r'''#!/usr/bin/python3 -S
import json, os, subprocess, sys, threading, time
FAKE = os.environ["FAKE"]
args, options = sys.argv[1:], []
while args[0].startswith("-"):
    take = 2 if args[0] in ("-S", "-o") else 1
    options, args = options + args[:take], args[take:]
command = " ".join(args[1:])
with open(FAKE + "/ssh.log", "a") as log:
    log.write(json.dumps({"options": options, "command": command}) + "\n")
if "LogLevel=QUIET" not in options:
    print("ssh: connect to " + args[0], file=sys.stderr, flush=True)
def flag(name):
    return os.path.exists(FAKE + "/" + name)
if flag("down"):
    sys.exit(255)
if flag("notools"):
    command = command.replace("/usr/bin/xcode-select", "/usr/bin/false")
if "tar -x" in command:
    if flag("broken"):
        sys.exit(255)
    if flag("stall"):
        open(FAKE + "/stalled", "w").close()
        time.sleep(300)
env = {"FAKE": FAKE, "HOME": FAKE + "/far home", "PATH": FAKE + "/far:/usr/bin:/bin:/usr/sbin:/sbin"}
far = subprocess.Popen(["/bin/zsh", "-c", command], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, start_new_session=True)
def copy(source, target):
    try:
        while True:
            data = os.read(source, 65536)
            if not data:
                break
            while data:
                data = data[os.write(target, data):]
    except OSError:
        pass
    os.close(target)
threads = [threading.Thread(target=copy, args=pair, daemon=True) for pair in
           ((0, os.dup(far.stdin.fileno())), (far.stdout.fileno(), os.dup(1)), (far.stderr.fileno(), os.dup(2)))]
far.stdin.close()
for thread in threads:
    thread.start()
if flag("drop") and "agent.py run" in command:
    while not flag("started"):
        time.sleep(0.05)
    time.sleep(0.3)
    print("Connection to " + args[0] + " closed by remote host.", file=sys.stderr, flush=True)  # QUIET이어도 나온다.
    os._exit(255)
for thread in threads[1:]:
    thread.join()
code = far.wait()
os._exit(code if code >= 0 else 255)
'''

# 진짜 agent.py가 하지 않는 답을 만든다. $FAKE/answer는 준비의 답, $FAKE/result는 실행의 출력이다.
STUB_AGENT = r'''
import json, os, shutil, subprocess, sys
FAKE = os.environ["FAKE"]
def text(name):
    try:
        with open(FAKE + "/" + name) as file:
            return file.read()
    except FileNotFoundError:
        return None
if sys.argv[1] == "prepare":
    with open(FAKE + "/asked", "w") as file:
        file.write(sys.argv[2])
    if text("answer") is None:
        folder = subprocess.check_output(["mktemp", "-d", "/tmp/paseo-test.XXXXXX"], text=True).strip()
        print("Welcome\n" + json.dumps({"ok": folder, "near": text("near")}))
    else:
        print(text("answer"))
else:
    folder = sys.argv[2]
    shutil.copy(folder + "/job.json", FAKE + "/job")
    sys.stdout.write(text("result").replace("NAME", os.path.basename(folder)))
    shutil.rmtree(folder)
'''

# 떨어져 나간 자식과 TERM을 무시하는 자식을 만들고, 번호와 임시 폴더를 알린 뒤 오래 머문다.
SLOW = r'''
import os, subprocess, sys, time
detached = subprocess.Popen(["/bin/sleep", "300"], start_new_session=True)
stubborn = subprocess.Popen(["/bin/bash", "-c", "trap '' TERM; while :; do sleep 1; done"], start_new_session=True)
with open(sys.argv[1] + ".new", "w") as file:
    file.write("%d %d %d %s" % (os.getpid(), detached.pid, stubborn.pid, os.environ["TEST_HOST_WORK"]))
os.rename(sys.argv[1] + ".new", sys.argv[1])
print("partial output", flush=True)
time.sleep(300)
'''

INSIDE_SANDBOX = ctypes.CDLL(None).sandbox_check(os.getpid(), None, 0) != 0
needs_sandbox = unittest.skipIf(INSIDE_SANDBOX, "시험 자체가 이미 차단 안에서 돌아 차단을 겹쳐 걸 수 없음")


def until(condition, seconds=30):
    deadline = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > deadline:
            return False
        time.sleep(0.05)
    return True


def running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


class Case(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.base, ignore_errors=True)
        self.fake, self.home, self.root = self.base / "fake", self.base / "home", self.base / "저장소 하나"
        self.tool = MODULE / "test-host.py"
        for name, text in (("ssh", FAKE_SSH), ("far/pmset", '#!/bin/sh\ncat "$FAKE/power" 2>/dev/null\n'),
                           ("far/ioreg", "#!/bin/sh\nexit 1\n"), ("far/caffeinate", "#!/bin/sh\n")):
            self.write(self.fake / name, text).chmod(0o755)
        (self.fake / "far home").mkdir()
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(("GIT_", "TEST_HOST_", "PASEO_")) and key != "VIRTUAL_ENV"}
        self.env.update(FAKE=str(self.fake), PASEO_HOME=str(self.home), HOME=str(self.base / "user"),
                        PATH=f"{self.fake}:{os.environ['PATH']}", GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")
        self.write(self.root / "note.txt", "old\n")
        self.git("init", "-q")
        self.commit()
        self.owner()

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args], cwd=self.root,
                              env=self.env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True).stdout

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "change")

    def owner(self, vault=None, **test_host):
        """사장 칸을 쓴다. 아무것도 주지 않으면 주소를 정하고 켠 상태다."""
        policy = {"version": 1, "decisions": {"testHost": {"enabled": True, "date": "2026-12-24", **test_host}}}
        vault = {"version": 1, "testHost": {"address": ADDRESS}} if vault is None else vault
        self.write(self.home / "owner/vault.json", json.dumps(vault))
        self.write(self.home / "owner/policy.json", json.dumps(policy))

    def stub(self, **files):
        """진짜 agent.py 대신 정한 답을 하는 설치본을 쓴다."""
        folder = self.base / "installed"
        folder.mkdir(exist_ok=True)
        shutil.copy(MODULE / "test-host.py", folder)
        for name, text in (("agent.py", STUB_AGENT), ("screen-block.sb", ""), ("screen-allow.sb", "")):
            self.write(folder / name, text)
        for name, text in files.items():
            self.write(self.fake / name, text)
        self.tool = folder / "test-host.py"

    def start(self, *args):
        def listen():  # 이 시험을 뒤에서(&, nohup) 돌리면 무시하는 신호가 물려져 도구도 그 신호로 멈추지 않는다.
            for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
                signal.signal(number, signal.SIG_DFL)
        return subprocess.Popen([PYTHON, str(self.tool), *args], cwd=self.root, env=self.env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, preexec_fn=listen)

    def finish(self, process, seconds=60):
        """끝까지 기다린다. 어떤 실행도 주소를 출력하지 않는다."""
        try:
            out, err = process.communicate(timeout=seconds)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()  # 남은 자손이 출력을 쥐고 있을 수 있어 끝까지 읽지 않는다.
        self.assertNotIn(ADDRESS, out + err)
        self.assertNotIn("example.com", out + err)
        self.assertNotIn("Traceback", err)
        return process.returncode, out, err

    def call(self, *args):
        return self.finish(self.start(*args))

    def run_tool(self, *args):
        """run으로 돌리고 (종료 코드, 마지막 줄을 뺀 출력, 마지막 줄)을 돌려준다."""
        code, out, err = self.call("run", *args)
        self.assertTrue(out.endswith("\n"), out + err)
        body, _, place = out[:-1].rpartition("\n")
        return code, body, place

    def assertHere(self, place, reason):
        self.assertTrue(place.startswith(HERE + "("), place)
        self.assertIn(reason, place)

    def ssh_calls(self):
        log = self.fake / "ssh.log"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def folders(self):
        """시험용 컴퓨터 쪽에 만들어진 임시 폴더."""
        return {Path(name) for call in self.ssh_calls() for name in re.findall(r"/tmp/paseo-test\.\w+", call["command"])}

    def assertGone(self, *folders):
        self.assertTrue(until(lambda: not any(folder.exists() for folder in folders), 15), folders)

    def interrupt(self, process, number=signal.SIGTERM, streams=False):
        """SLOW가 시작된 뒤 신호를 보내고, 프로세스와 폴더가 모두 사라졌는지 본다."""
        started = self.fake / "started"
        self.assertTrue(until(started.exists))
        *pids, work = started.read_text().split()
        pids = [int(pid) for pid in pids]
        try:
            self.assertTrue(all(running(pid) for pid in pids))
            process.send_signal(number)
            code, out, _ = self.finish(process, 20)
            self.assertEqual((code, out.replace("partial output\n", "") if streams else out), (130, ""))
            self.assertTrue(until(lambda: not any(running(pid) for pid in pids), 15), "남은 프로세스가 있음")
        finally:
            for pid in filter(running, pids):
                os.kill(pid, signal.SIGKILL)
        self.assertGone(Path(re.search(r"/tmp/paseo-test\.\w+", work)[0]), *self.folders())
        started.unlink()


class LocalTest(Case):
    """접속하지 않는 경우와 이 컴퓨터에서 도는 방식."""

    def assertStaysHere(self, reason, *args):
        code, body, place = self.run_tool(*args, "--", "echo", "done")
        self.assertEqual((code, body), (0, "done"))
        self.assertHere(place, reason)
        self.assertEqual(self.ssh_calls(), [])

    def test_no_connection_without_settings(self):
        shutil.rmtree(self.home)
        self.assertStaysHere("정하지 않음")
        self.owner(vault={"version": 1})
        self.assertStaysHere("정하지 않음")

    def test_no_connection_when_off_or_local(self):
        self.assertStaysHere("--local로 지정함", "--local")
        self.owner(enabled=False)
        self.assertStaysHere("꺼 둠")
        self.write(self.home / "owner/policy.json", '{"version": 1, "decisions": {}}')
        self.assertStaysHere("꺼 둠")

    def test_no_connection_for_screen_without_hours(self):
        self.assertStaysHere("화면을 쓸 시간을 정하지 않음", "--screen")

    def test_no_connection_with_malformed_settings(self):
        vault, policy = self.home / "owner/vault.json", self.home / "owner/policy.json"
        for file, text in ((vault, "{"), (vault, "[]"), (vault, '{"testHost": "x"}'), (vault, '{"testHost": {"address": 3}}'),
                           (policy, '{"decisions": []}'), (policy, '{"decisions": {"testHost": {"enabled": "yes"}}}'),
                           (policy, '{"decisions": {"testHost": {"enabled": true, "screenHours": "1-5"}}}')):
            with self.subTest(file=file.name, text=text):
                self.owner()
                self.write(file, text)
                self.assertStaysHere("읽을 수 없음")
        self.owner()
        vault.write_bytes(b"\xff\xfe")
        self.assertStaysHere("읽을 수 없음")
        self.owner()
        policy.chmod(0)
        self.assertStaysHere("읽을 수 없음")

    def test_wrong_address_is_a_usage_error(self):
        for address in ("-oProxyCommand=x", "user@example.com -v", "user@example.com\n"):
            with self.subTest(address=address):
                self.owner(vault={"testHost": {"address": address}})
                code, out, _ = self.call("run", "--", "true")
                self.assertEqual((code, out, self.ssh_calls()), (2, "", []))

    def test_wrong_usage(self):
        for args in ((), ("--",), ("echo",), ("--jobs", "0", "--", "true"), ("--jobs", "x", "--", "true"),
                     ("--jobs", "--", "true"), ("--unknown", "--", "true"), ("--project", str(self.base / "none"), "--", "true"),
                     ("--cwd", "..", "--", "true"), ("--cwd", "/", "--", "true"), ("--cwd", "none", "--", "true"),
                     ("--exclude", ":!x", "--", "true")):
            with self.subTest(args=args):
                code, out, _ = self.call("run", *args)
                self.assertEqual((code, out), (2, ""))
        for args in ((), ("unknown",), ("status", "x")):
            self.assertEqual(self.call(*args)[0], 2)
        self.assertEqual(self.ssh_calls(), [])

    def test_repositories_that_cannot_be_sent_stay_here(self):
        head = self.git("rev-parse", "HEAD").strip()
        self.git("update-index", "--add", "--cacheinfo", f"160000,{head},sub")
        self.assertStaysHere("하위 모듈이 있음")
        shutil.rmtree(self.root / ".git")
        self.assertStaysHere("Git 저장소가 아님")
        (self.root / "sub").mkdir()
        self.assertEqual(self.run_tool("--cwd", "sub", "--", "pwd")[:2], (0, str(self.root / "sub")))
        self.git("init", "-q")
        self.assertStaysHere("커밋이 없는 저장소임")

    def test_environment_and_steps(self):
        (self.root / "sub").mkdir()
        self.env.update(VIRTUAL_ENV="/x", TMPDIR=str(self.base) + "/")
        show = ('import json, os, sys; print(json.dumps({"env": dict(os.environ), "cwd": os.getcwd(), "args": sys.argv[1:],'
                ' "work": os.listdir(os.environ["TEST_HOST_WORK"]), "stdin": sys.stdin.read()}))')
        code, out, err = self.call("run", "--local", "--cwd", "sub", "--setup", "echo prepared; pwd > made", "--",
                                   "/usr/bin/env", PYTHON, "-c", show, "two words", "$HOME", "--")
        self.assertEqual(code, 0, err)
        self.assertIn("prepared", err)  # 준비의 출력은 시험 결과에 섞이지 않는다.
        seen = json.loads(out.splitlines()[0])
        self.assertEqual((seen["args"], seen["work"], seen["stdin"]), (["two words", "$HOME", "--"], [], ""))
        self.assertEqual(seen["cwd"], str(self.root / "sub"))
        self.assertEqual((self.root / "sub/made").read_text().strip(), seen["cwd"])
        env = seen["env"]
        self.assertEqual((env["TEST_HOST_PLACE"], env["TMPDIR"]), ("local", str(self.base) + "/"))
        self.assertEqual(env["TEST_HOST_JOBS"], str((os.cpu_count() + 1) // 2))
        self.assertEqual(env["PATH"], f"{self.env['PATH']}:{self.env['HOME']}/.local/bin:/opt/homebrew/bin:/usr/local/bin")
        self.assertNotIn("VIRTUAL_ENV", env)
        self.assertRegex(env["TEST_HOST_WORK"], r"^/tmp/paseo-test\.\w+/")
        self.assertGone(Path(env["TEST_HOST_WORK"]).parent)

    def test_exit_codes_and_last_line(self):
        for script, expected in (("printf 'no newline'; exit 7", (7, "no newline")), ("printf 'no newline'", (0, "no newline")),
                                 ("echo line", (0, "line")), ("exit 1", (1, "")), ("kill -KILL $$", (137, "")),
                                 ("cat; echo read", (0, "read")), ('echo "$TEST_HOST_JOBS"', (0, "3"))):
            with self.subTest(script=script):
                code, body, place = self.run_tool("--local", "--jobs", "3", "--", "/bin/bash", "-c", script)
                self.assertEqual((code, body), expected)
                self.assertHere(place, "--local")
        self.assertEqual(self.call("run", "--local", "--", "true")[1].count("\n"), 1)
        self.assertEqual(self.run_tool("--local", "--", "no-such-command")[0], 127)

    def test_failed_setup_is_reported(self):
        code, body, place = self.run_tool("--local", "--setup", "exit 9", "--", "echo", "never")
        self.assertEqual((code, body), (3, ""))
        self.assertHere(place, "--local")

    def test_large_output_and_a_leftover_holding_the_output(self):
        script = "head -c 300000 /dev/zero | tr '\\0' x; sleep 20 2>/dev/null & echo $! > pid"
        began = time.monotonic()
        code, body, _ = self.run_tool("--local", "--", "/bin/bash", "-c", script)
        os.kill(int((self.root / "pid").read_text()), signal.SIGKILL)
        self.assertEqual((code, body), (0, "x" * 300000))
        self.assertLess(time.monotonic() - began, 15)

    @needs_sandbox
    def test_a_sandboxed_shell_without_ps_still_runs_and_stops_tests(self):
        dead = Path(f"/tmp/paseo-test.nops{os.getpid()}")
        dead.mkdir()
        self.addCleanup(shutil.rmtree, dead, True)
        (dead / "pid").write_text("99999999")
        script = self.write(self.fake / "boxed.py", "import os, sys\nos.execv('/usr/bin/sandbox-exec', ['sandbox-exec', '-p', "
                            f"'(version 1)(allow default)', {PYTHON!r}, {str(self.tool)!r}, *sys.argv[1:]])\n")
        self.tool = script
        self.assertEqual(self.run_tool("--local", "--", "echo", "done")[:2], (0, "done"))
        process = self.start("run", "--local", "--", "/bin/bash", "-c", 'echo $$ > "$0"; exec sleep 60', str(self.fake / "pid"))
        self.assertTrue(until(lambda: (self.fake / "pid").exists() and (self.fake / "pid").read_text().strip()))
        process.terminate()
        self.assertEqual(self.finish(process, 20)[0], 130)
        self.assertFalse(running(int((self.fake / "pid").read_text())))

    def test_a_read_only_folder_is_removed_too(self):
        script = 'echo "$TEST_HOST_WORK"; mkdir "$TEST_HOST_WORK/a"; touch "$TEST_HOST_WORK/a/b"; chmod 500 "$TEST_HOST_WORK/a"'
        code, body, _ = self.run_tool("--local", "--", "/bin/bash", "-c", script)
        self.assertEqual(code, 0)
        self.assertFalse(Path(body).parent.exists())

    def test_interrupt_leaves_nothing(self):
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            with self.subTest(number=number):
                process = self.start("run", "--local", "--", PYTHON, "-c", SLOW, str(self.fake / "started"))
                self.interrupt(process, number, streams=True)  # 여기서는 출력이 바로 나온다.

    def test_status_shows_no_values(self):
        self.owner(screenHours="01:00-05:00")
        code, out, _ = self.call("status")
        self.assertEqual((code, out), (0, "시험용 컴퓨터: 정해 둠\n사용: 켜 둠\n화면을 쓸 시간: 정해 둠\n"))
        shutil.rmtree(self.home)
        self.assertEqual(self.call("status")[1], "시험용 컴퓨터: 정하지 않음\n사용: 꺼 둠\n화면을 쓸 시간: 정하지 않음\n")
        self.write(self.home / "owner/vault.json", "{")
        self.assertEqual(self.call("status")[:2], (1, ""))

    def test_on_and_off_call_the_registered_setup(self):
        self.stub()  # 저장소 밖 설치본에서 부른다.
        run_copy, called = self.base / "운영 사본", self.base / "called"
        plugin = run_copy / "plugin/role-workflow"
        plugin.mkdir(parents=True)
        setup = self.write(run_copy / "scripts/setup.py", "import json, os, sys\n"
                           f"json.dump([sys.argv[1:], os.environ['PASEO_HOME']], open({str(called)!r}, 'w'))\nsys.exit(5)\n")
        config = json.dumps({"plugins": {"role-workflow": {"path": str(plugin)}}})
        vault = {"version": 1, "paths": {"python": PYTHON}}
        self.write(self.home / "config.json", config)
        self.owner(vault=vault)
        for action in ("on", "off"):
            self.assertEqual(self.call(action)[0], 5)
            self.assertEqual(json.loads(called.read_text()), [["test-host", f"--{action}"], str(self.home)])
            called.unlink()

        def refused():
            before = {file: file.read_bytes() for file in self.home.rglob("*") if file.is_file()}
            code, out, err = self.call("on")
            self.assertEqual((code, out, called.exists()), (1, "", False))
            self.assertIn("바꾸지 않았다", err)
            self.assertEqual(before, {file: file.read_bytes() for file in self.home.rglob("*") if file.is_file()})

        self.owner(vault={"version": 1})
        refused()
        self.owner(vault={"version": 1, "paths": {"python": str(self.base / "none")}})
        refused()
        self.owner(vault=vault)
        self.write(self.home / "config.json", "{}")
        refused()
        (self.home / "config.json").unlink()
        refused()
        self.write(self.home / "config.json", config)
        setup.unlink()
        refused()


class SendingTest(Case):
    """보내는 쪽의 약속. 저쪽 답은 STUB_AGENT가 정한다."""

    def test_only_a_complete_answer_is_accepted(self):
        for result, reason in (
                ("half\n", "연결이 끊김"), ("", "연결이 끊김"), ("half\n@@test-host NAME {\"done\"", "연결이 끊김"),
                ("half\n@@test-host paseo-test.other {\"done\":0}\n", "연결이 끊김"),
                ("half@@test-host NAME {\"done\":0}\n", "연결이 끊김"),
                ("half\n@@test-host NAME {\"done\":0}\nmore\n", "연결이 끊김"),
                ("half\n@@test-host NAME {\"done\":true}\n", "답을 알 수 없음"),
                ("half\n@@test-host NAME {\"setup\":4}\n", "준비에 실패함"),
                ("half\n@@test-host NAME {\"stopped\":\"화면이 꺼져 있음\"}\n", "화면이 꺼져 있음")):
            with self.subTest(result=result):
                self.stub(result=result)
                code, body, place = self.run_tool("--", "/bin/bash", "-c", "echo here; exit 4")
                self.assertEqual((code, body), (4, "here"))
                self.assertHere(place, reason)

    def test_output_is_returned_as_it_was(self):
        for output, shown in (("", ""), ("a", "a\n"), ("a\n", "a\n"), ("a\n\n", "a\n\n"), ("x" * 100000, "x" * 100000 + "\n")):
            with self.subTest(size=len(output)):
                self.stub(result=output + "\n@@test-host NAME {\"done\":3}\n")
                code, out, _ = self.call("run", "--", "true")
                self.assertEqual((code, out), (3, shown + THERE + "\n"))

    def test_unexpected_folders_are_never_used(self):
        for answer in ("", "hello", "[]", '{"ok": 3}', '{"ok": "/tmp/paseo-test."}', '{"ok": "/tmp/paseo-test.a b"}',
                       '{"ok": "/tmp/paseo-test.a;id"}', '{"ok": "/tmp/paseo-test.a/../b"}', '{"ok": "/tmp/paseo-test.a\\n"}',
                       '{"ok": "/tmp/other.abc"}', '{"ok": "x/tmp/paseo-test.abc"}'):
            with self.subTest(answer=answer):
                self.stub(answer=answer)
                (self.fake / "ssh.log").unlink(missing_ok=True)
                code, _, place = self.run_tool("--", "true")
                self.assertEqual((code, len(self.ssh_calls())), (0, 1))
                self.assertHere(place, "답을 알 수 없음")

    def test_what_is_asked_and_how(self):
        self.stub(result="\n@@test-host NAME {\"done\":0}\n")
        self.owner(screenHours="01:00-05:00")
        command = ["echo", "it's \"한글\"", "$HOME"]
        self.assertEqual(self.run_tool("--", *command)[2], THERE)
        self.assertEqual(json.loads((self.fake / "asked").read_text()), {"screen": False, "hours": None})
        self.assertEqual(json.loads((self.fake / "job").read_text()),
                         {"cwd": "", "setup": None, "command": command, "jobs": None, "screen": False, "hours": None})
        self.run_tool("--screen", "--jobs", "4", "--setup", "make 'a b'", "--", *command)
        self.assertEqual(json.loads((self.fake / "asked").read_text()), {"screen": True, "hours": "01:00-05:00"})
        self.assertEqual(json.loads((self.fake / "job").read_text()), {
            "cwd": "", "setup": "make 'a b'", "command": command, "jobs": 4, "screen": True, "hours": "01:00-05:00"})
        calls = self.ssh_calls()
        self.assertEqual(len(calls), 8)  # 준비 하나, 전송 둘, 실행 하나. 폴더는 저쪽이 지운다.
        for call in calls:
            self.assertEqual(call["options"], SSH_OPTIONS)

    def test_no_developer_tools(self):
        self.stub()
        (self.fake / "notools").touch()
        code, _, place = self.run_tool("--", "true")
        self.assertEqual((code, len(self.ssh_calls()), (self.fake / "asked").exists()), (0, 1, False))
        self.assertHere(place, "개발 도구가 없음")

    def assertDeletedOnce(self):
        folder, = self.folders()
        self.assertEqual([call["command"] for call in self.ssh_calls() if call["command"].startswith("rm ")],
                         [f"rm -rf {folder}"])
        self.assertFalse(folder.exists())

    def test_interrupt_during_transfer_deletes_the_folder(self):
        self.stub()
        (self.fake / "stall").touch()
        process = self.start("run", "--", "true")
        self.assertTrue(until((self.fake / "stalled").exists))
        process.terminate()
        self.assertEqual(self.finish(process, 20)[:2], (130, ""))
        self.assertDeletedOnce()

    def test_failed_transfer_deletes_the_folder_and_runs_here(self):
        self.stub()
        (self.fake / "broken").touch()
        code, body, place = self.run_tool("--", "echo", "here")
        self.assertEqual((code, body), (0, "here"))
        self.assertHere(place, "파일을 보내지 못함")
        self.assertDeletedOnce()


class WakeTest(Case):
    """잠든 시험용 컴퓨터. 같은 망의 주소는 이 컴퓨터의 빈 포트로 대신하고, 그 포트에 연결이 와야 접속이 된다."""

    NEAR = "127.0.0.1"
    PUBLIC = ".".join("8888")

    def setUp(self):
        super().setUp()
        self.stub(result="\n@@test-host NAME {\"done\":0}\n")
        self.door = socket.create_server((self.NEAR, 0))
        self.addCleanup(self.door.close)
        code = self.tool.read_text()
        self.assertEqual(code.count("\nSSH_PORT = 22\n"), 1)
        self.write(self.tool, code.replace("\nSSH_PORT = 22\n", f"\nSSH_PORT = {self.door.getsockname()[1]}\n"))
        self.memory = self.home / "airport/runtime/test-host.json"
        self.visits, self.wakes = 0, True
        threading.Thread(target=self.answer_the_door, daemon=True).start()

    def answer_the_door(self):
        while True:
            try:
                self.door.accept()[0].close()
            except OSError:
                return
            self.visits += 1
            if self.wakes:
                time.sleep(1)  # 깨어나는 동안의 접속은 실패한다.
                (self.fake / "down").unlink(missing_ok=True)

    def sleep_there(self, memory=NEAR):
        (self.fake / "down").touch()
        self.write(self.memory, json.dumps({"address": memory}))
        (self.fake / "ssh.log").unlink(missing_ok=True)

    def test_a_sleeping_computer_is_woken_and_used(self):
        self.sleep_there()
        code, out, err = self.call("run", "--", "true")
        self.assertEqual((code, out, self.visits), (0, THERE + "\n", 1), err)
        self.assertIn("깨어나기를 기다린다", err)
        self.assertNotIn(self.NEAR, out + err)
        prepared = [call for call in self.ssh_calls() if "prepare" in call["command"]]
        self.assertGreater(len(prepared), 1)

    def test_a_computer_that_does_not_wake_is_given_up(self):
        self.wakes = False
        self.sleep_there()
        started = time.monotonic()
        code, body, place = self.run_tool("--", "echo", "here")
        self.assertEqual((code, body, self.visits), (0, "here", 1))
        self.assertHere(place, "접속하지 못함")
        self.assertTrue(9 < time.monotonic() - started < 20)

    def test_interrupt_while_waiting(self):
        self.wakes = False
        self.sleep_there()
        process = self.start("run", "--", "true")
        self.assertTrue(until(lambda: self.visits and len(self.ssh_calls()) > 1))
        process.terminate()
        self.assertEqual(self.finish(process, 5)[:2], (130, ""))

    def test_nobody_is_woken_without_a_reason(self):
        self.owner(screenHours="01:00-05:00")
        for args in ((), ("--screen",)):
            for memory in ("example.com", self.PUBLIC, "", 5, None) if not args else (self.NEAR,):
                with self.subTest(args=args, memory=memory):
                    self.sleep_there(memory)
                    self.assertHere(self.run_tool(*args, "--", "true")[2], "접속하지 못함")
                    self.assertEqual((len(self.ssh_calls()), self.visits), (1, 0))
        for text in ("", "[]", "{"):
            with self.subTest(text=text):
                self.sleep_there()
                self.write(self.memory, text)
                self.assertHere(self.run_tool("--", "true")[2], "접속하지 못함")
                self.assertEqual((len(self.ssh_calls()), self.visits), (1, 0))
        self.sleep_there()
        self.assertHere(self.run_tool("--local", "--", "true")[2], "--local")
        self.owner(enabled=False)
        self.assertHere(self.run_tool("--", "true")[2], "꺼 둠")
        self.assertEqual((self.ssh_calls(), self.visits), ([], 0))

    def test_only_an_address_that_can_be_reached_from_here_is_remembered(self):
        def remembered(near):
            self.write(self.fake / "near", near)
            code, out, err = self.call("run", "--", "true")
            self.assertEqual((code, out), (0, THERE + "\n"), err)
            self.assertNotIn(near or "없음", out + err)
            return json.loads(self.memory.read_text()) if self.memory.exists() else None
        for near in ("", self.PUBLIC, "example.com", "127.0.0.2"):  # 마지막은 이 컴퓨터에 없는 주소다.
            with self.subTest(near=near):
                self.assertIsNone(remembered(near))
        self.assertEqual(remembered(self.NEAR), {"address": self.NEAR})
        self.assertEqual(self.memory.stat().st_mode & 0o777, 0o600)
        self.assertEqual([file.name for file in self.memory.parent.iterdir()], [self.memory.name])
        self.assertEqual(remembered("127.0.0.2"), {"address": self.NEAR})


@needs_sandbox
class AgentTest(Case):
    """진짜 agent.py까지 이어서 돌린다."""

    def slow_there(self):
        """시험용 컴퓨터에서는 오래 걸리고 이 컴퓨터에서는 바로 끝나는 명령."""
        self.write(self.root / "slow.py", SLOW)
        return ("/bin/bash", "-c", f'[ "$TEST_HOST_PLACE" = local ] || exec {PYTHON} slow.py "$0"; echo again',
                str(self.fake / "started"))

    def test_sends_uncommitted_files_with_history(self):
        self.write(self.root / ".gitignore", "ignored/\n")
        self.write(self.root / "note.txt", "committed later\n")
        self.write(self.root / "removed.txt", "x")
        self.write(self.root / "하위/안쪽/a.txt", "a")
        self.commit()
        (self.root / "removed.txt").unlink()
        self.write(self.root / "note.txt", "not committed\n")
        subprocess.run(["/usr/bin/xattr", "-w", "user.test", "x", str(self.root / "note.txt")], check=True)
        self.write(self.root / "ignored/x", "x")
        self.write(self.root / "비밀.txt", "같은 이름이지만 보낸다")
        self.write(self.root / "하위/비밀.txt", "보내지 않는다")
        for name in ("새 파일.txt", "-dash", "@at"):
            self.write(self.root / name, name)
        self.write(self.root / "run me.sh", "#!/bin/sh\necho ran\n").chmod(0o755)
        self.write(self.root / "group.txt", "x").chmod(0o664)
        self.write(self.root / "._run me.sh", "x")
        (self.root / "link").symlink_to("새 파일.txt")
        (self.root / "folder link").symlink_to("하위")
        (self.root / "broken link").symlink_to("none")
        look = r'''
import json, os, subprocess
top = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
git = lambda *a: subprocess.check_output(["git", "-C", top, "-c", "core.quotepath=off", *a], text=True)
files = {}
for base, folders, names in os.walk(top):
    if ".git" in folders: folders.remove(".git")
    for name in names + [n for n in folders if os.path.islink(base + "/" + n)]:
        path = base + "/" + name
        files[os.path.relpath(path, top)] = os.readlink(path) if os.path.islink(path) else oct(os.stat(path).st_mode & 0o777)
print(json.dumps({"files": files, "status": git("status", "--short").splitlines(), "old": git("show", "HEAD~1:note.txt"),
                  "note": open(top + "/note.txt").read(), "cwd": os.path.relpath(os.getcwd(), top),
                  "xattr": subprocess.check_output(["/usr/bin/xattr", top + "/note.txt"], text=True),
                  "ran": subprocess.check_output([top + "/run me.sh"], text=True)}))'''
        code, body, place = self.run_tool("--project", str(self.root / "하위"), "--cwd", "안쪽", "--exclude", "비밀.txt",
                                          "--", PYTHON, "-c", look)
        self.assertEqual((code, place), (0, THERE), body)
        seen = json.loads(body)
        plain = "0o644"
        self.assertEqual(seen["files"], {
            ".gitignore": plain, "note.txt": plain, "하위/안쪽/a.txt": plain, "비밀.txt": plain, "새 파일.txt": plain,
            "-dash": plain, "._run me.sh": plain, "@at": plain, "run me.sh": "0o755", "group.txt": "0o664", "link": "새 파일.txt",
            "folder link": "하위", "broken link": "none"})
        self.assertEqual((seen["old"], seen["note"], seen["cwd"], seen["ran"]),
                         ("old\n", "not committed\n", "하위/안쪽", "ran\n"))
        self.assertNotIn("user.test", seen["xattr"])
        self.assertEqual(sorted(seen["status"]), sorted([
            " M note.txt", " D removed.txt", "?? -dash", '?? "._run me.sh"', "?? @at", '?? "broken link"', '?? "folder link"', "?? group.txt",
            "?? link", '?? "run me.sh"', "?? 비밀.txt", '?? "새 파일.txt"']))
        self.assertFalse(any(folder.exists() for folder in self.folders()))

    def test_result_there_is_the_answer(self):
        self.env["VIRTUAL_ENV"] = "/x"
        for script, expected in (("cat; printf 'no newline'; exit 7", (7, "no newline")), ("printf 'no newline'", (0, "no newline"))):
            with self.subTest(script=script):
                code, body, place = self.run_tool("--", "/bin/bash", "-c", script)
                self.assertEqual((code, body, place), (*expected, THERE))
        code, body, place = self.run_tool("--jobs", "3", "--setup", "echo 1 > made", "--", "/bin/bash", "-c",
                                          'cat made; echo "$TEST_HOST_PLACE $TEST_HOST_JOBS $PATH"')
        self.assertEqual((code, place), (0, THERE))
        self.assertEqual(body.splitlines()[-2:], ["1", f"remote 3 {self.fake}/far:/usr/bin:/bin:/usr/sbin:/sbin:"
                                                       f"{self.fake}/far home/.local/bin:/opt/homebrew/bin:/usr/local/bin"])
        self.assertFalse((self.root / "made").exists())

    def test_unreachable_host_falls_back_and_is_used_again_later(self):
        (self.fake / "down").touch()
        code, body, place = self.run_tool("--", "echo", "here")
        self.assertEqual((code, body), (0, "here"))
        self.assertHere(place, "접속하지 못함")
        (self.fake / "down").unlink()
        self.assertEqual(self.run_tool("--", "echo", "there"), (0, "there", THERE))

    def test_the_conversation_is_named_only_while_the_test_runs_there(self):
        self.env.update(PASEO_WORKSPACE_ID="wks_1", PASEO_AGENT_ID="agent-1")
        ours = lambda: [file for file in Path("/tmp").glob("paseo-test.*/there.json")
                        if "wks_1" in file.read_text(errors="ignore")]
        look = 'touch "$0.$TEST_HOST_PLACE"; until [ -e "$0" ]; do sleep 0.1; done'
        for place, args, named in (("remote", (), 1), ("local", ("--local",), 0)):
            with self.subTest(place=place):
                release = self.fake / f"release {place}"
                process = self.start("run", *args, "--", "/bin/bash", "-c", look, str(release))
                try:
                    self.assertTrue(until(self.fake.joinpath(f"{release.name}.{place}").exists))
                    files = ours()
                    self.assertEqual(len(files), named)
                    for file in files:
                        value = json.loads(file.read_text())
                        self.assertLess(abs(time.time() - value.pop("startedAt")), 60)
                        self.assertEqual(value, {"workspaceId": "wks_1", "agentId": "agent-1"})
                finally:
                    release.touch()
                self.assertEqual(self.finish(process)[0], 0)
                self.assertEqual(ours(), [])

    def test_lost_connection_discards_the_result_and_starts_over_here(self):
        (self.fake / "drop").touch()
        code, body, place = self.run_tool("--", *self.slow_there())
        self.assertEqual((code, body), (0, "again"))
        self.assertHere(place, "연결이 끊김")
        *pids, _ = (self.fake / "started").read_text().split()
        self.assertGone(*self.folders())
        self.assertFalse(any(running(int(pid)) for pid in pids))

    def test_failed_setup_there_falls_back(self):
        fail_there = '[ "$TEST_HOST_PLACE" = local ]'
        code, body, place = self.run_tool("--setup", fail_there, "--", "echo", "here")
        self.assertEqual((code, body), (0, "here"))
        self.assertHere(place, "준비에 실패함")
        self.assertFalse(any(folder.exists() for folder in self.folders()))

    def test_low_battery_keeps_tests_here(self):
        for source, percent, there in (("Battery Power", 51, True), ("Battery Power", 50, False),
                                       ("Battery Power", 9, False), ("AC Power", 9, True)):
            with self.subTest(source=source, percent=percent):
                self.write(self.fake / "power", f"Now drawing from '{source}'\n -InternalBattery-0 (id=1)\t{percent}%; "
                                                "discharging; 3:00 remaining\n")
                place = self.run_tool("--", "true")[2]
                if there:
                    self.assertEqual(place, THERE)
                else:
                    self.assertHere(place, f"배터리 {percent}%")

    def test_screen_outside_the_hours_runs_here(self):
        hour = (time.localtime().tm_hour + 12) % 24
        self.owner(screenHours=f"{hour:02}:00-{hour:02}:30")
        self.assertHere(self.run_tool("--screen", "--", "true")[2], "시간이 아님")

    def test_interrupt_leaves_nothing(self):
        self.interrupt(self.start("run", "--", *self.slow_there()))

    def test_leftovers_are_removed_but_live_runs_stay(self):
        dead, fresh, live = (Path(f"/tmp/paseo-test.{kind}{os.getpid()}") for kind in ("dead", "fresh", "live"))
        link = Path(f"/tmp/paseo-test.link{os.getpid()}")
        sleeper = subprocess.Popen(["/bin/bash", "-c", "sleep 60; :", str(live)], start_new_session=True)
        others = []
        try:
            for folder, pid in ((dead, "99999999"), (fresh, None), (live, str(sleeper.pid))):
                folder.mkdir()
                if pid:
                    (folder / "pid").write_text(pid)
            link.symlink_to(self.root)
            # 이 컴퓨터가 보내는 쪽이면서 받는 쪽인 채로 두 실행이 겹쳐도 서로 지우지 않는다.
            waiting = 'echo "$TEST_HOST_WORK" > "$0.$TEST_HOST_PLACE"; until [ -e "$0" ]; do sleep 0.1; done; ls -d "$TEST_HOST_WORK"'
            release = self.fake / "release"
            for number, args in enumerate((("--local",), ())):
                others.append(self.start("run", *args, "--", "/bin/bash", "-c", waiting, str(release)))
                self.assertTrue(until(self.fake.joinpath(f"release.{('local', 'remote')[number]}").exists))
            self.assertEqual(self.run_tool("--", "echo", "there"), (0, "there", THERE))
            self.assertEqual([path.exists() for path in (dead, fresh, live, link, self.root)], [False, True, True, True, True])
            release.touch()
            for process in others:
                code, out, err = self.finish(process)
                self.assertEqual((code, len(out.splitlines())), (0, 2), out + err)
            old = time.time() - 700
            os.utime(fresh, (old, old))
            self.assertEqual(self.run_tool("--local", "--", "true")[0], 0)
            self.assertGone(fresh)
        finally:
            for process in others:
                if process.poll() is None:
                    process.terminate()
                    process.communicate()
            os.killpg(sleeper.pid, signal.SIGKILL)
            sleeper.wait()
            link.unlink(missing_ok=True)
            for folder in (dead, fresh, live):
                shutil.rmtree(folder, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
