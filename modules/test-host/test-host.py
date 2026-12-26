#!/usr/bin/python3
"""시험을 시험용 컴퓨터에서 돌리고, 쓸 수 없으면 이 컴퓨터에서 돌린다.

  test-host.py run [--project DIR] [--cwd SUB] [--screen] [--local] [--jobs N]
                   [--exclude PATHSPEC]… [--setup 'SHELL'] -- 명령 인자…
  test-host.py status | on | off

보내는 것: 커밋하지 않은 변경을 포함한 작업 파일과 현재 커밋까지의 Git 기록. git이 무시하는 파일은 보내지 않는다.
시험용 컴퓨터가 잠들어 있으면 같은 망에서 깨우고, 시험하는 동안만 잠들지 않게 한다(전원이 연결돼 있을 때).
이 컴퓨터에서 돌리는 경우: 시험용 컴퓨터를 정하지 않았거나 껐을 때, 접속·조건·준비가 안 될 때,
도중에 끊기거나 멈췄을 때(받던 결과는 버리고 처음부터).
표준 출력의 마지막 줄에 돌린 곳과 이유를 적는다. 시험용 컴퓨터의 주소는 어디에도 출력하지 않는다.

명령이 받는 환경 변수: TEST_HOST_PLACE(remote·local), TEST_HOST_WORK(이 실행의 임시 폴더), TEST_HOST_JOBS(동시 실행 수).
종료 코드: 시험 명령의 코드 그대로. 2 사용법 오류, 3 이 컴퓨터에서도 준비 실패, 130 사용자 중단.
"""
import argparse
import errno
import glob
import ipaddress
import json
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
PREFIX = "/tmp/paseo-test"
FOLDER = re.compile(r"/tmp/paseo-test\.[A-Za-z0-9_]+")
HOURS = re.compile(r"((?:[01][0-9]|2[0-3]):[0-5][0-9])-((?:[01][0-9]|2[0-3]):[0-5][0-9])")
MORE_PATH = ":".join((f"{Path.home()}/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"))
# 5초마다 확인해 세 번 답이 없으면(약 15초) 끊긴 것으로 본다.
SSH = ("ssh -T -a -x -S none -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=5 "
       "-o ServerAliveCountMax=3 -o ClearAllForwardings=yes -o LogLevel=QUIET").split()
SSH_PORT = 22
WAKE_SECONDS = 10  # 두드린 뒤 이 시간까지는 접속을 다시 해 본다. 깨어나는 데는 2초쯤 걸린다.
# 확장 속성·ACL·잠금 표시는 보내지 않는다. macOS tar의 기본 형식은 한글 이름을 자모로 풀어 바꾸므로 쓰지 않는다.
TAR = "/usr/bin/tar --format=gnutar --no-xattrs --no-mac-metadata --no-acls --no-fflags -cf -".split()
UNTAR = "/usr/bin/tar --options '!mac-ext'"  # 이름이 ._로 시작하는 파일도 그대로 푼다.
QUIET = subprocess.DEVNULL
# /usr/bin/python3가 스스로 넣는 개발 도구 경로. 시험의 컴파일 결과를 바꾸지 않게 뺀다. 사용자가 정한 다른 값은 둔다.
SHIM_ENV = {"SDKROOT": r".*/SDKs/MacOSX\.sdk", "CPATH": "/usr/local/include", "LIBRARY_PATH": "/usr/local/lib"}
# Git 훅 안에서 불려도 다른 저장소를 보지 않게 한다.
GIT_ENV = {key: value for key, value in os.environ.items()
           if key not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR")}


class Usage(Exception):
    """사용법 오류."""


class RunHere(Exception):
    """시험용 컴퓨터를 쓸 수 없는 이유."""


class Interrupted(Exception):
    """중단 신호를 받음."""


def say(text):
    print(f"test-host: {text}", file=sys.stderr, flush=True)


# 신호는 기록만 하고, 기다리는 곳마다 check로 확인한다. 만든 자식을 놓치는 순간이 없다.
signals = []


def check():
    if signals:
        raise Interrupted


def emit(data):
    """표준 출력에 그대로 쓴다. 받는 쪽이 읽지 않아도 중단할 수 있게 조금씩 쓴다."""
    while data:
        check()
        if select.select([], [1], [], 0.1)[1]:
            data = data[os.write(1, data[:512]):]


# ---- 설정

def paseo_home():
    return Path(os.environ.get("PASEO_HOME") or Path.home() / ".paseo").expanduser()


def read_section(file, *keys):
    """JSON 파일의 한 칸. 파일이나 칸이 없으면 빈 칸이고, 읽을 수 없으면 ValueError다."""
    try:
        value = json.loads(file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except OSError as error:
        raise ValueError("읽을 수 없음") from error
    for key in (*keys, None):
        if not isinstance(value, dict):
            raise ValueError("형식이 다름")
        if key is not None:
            value = value.get(key, {})
    return value


def settings():
    """(주소, 사용 여부, 화면을 쓸 시간)"""
    owner = paseo_home() / "owner"
    address = read_section(owner / "vault.json", "testHost").get("address", "")
    policy = read_section(owner / "policy.json", "decisions", "testHost")
    enabled, hours = policy.get("enabled", False), policy.get("screenHours")
    if not isinstance(address, str) or not isinstance(enabled, bool):
        raise ValueError("형식이 다름")
    if hours is not None:
        match = HOURS.fullmatch(hours) if isinstance(hours, str) else None
        if not match or match[1] == match[2]:
            raise ValueError("형식이 다름")
    return address, enabled, hours


def choose_host(options):
    """접속할 주소와 화면을 쓸 시간. 접속하지 않을 때는 RunHere다."""
    if options.here:
        raise RunHere("--local로 지정함")
    try:
        address, enabled, hours = settings()
    except ValueError:
        raise RunHere("시험용 컴퓨터 설정을 읽을 수 없음") from None
    if not address:
        raise RunHere("시험용 컴퓨터를 정하지 않음")
    if address.startswith("-") or re.search(r"\s", address):
        raise Usage("시험용 컴퓨터 주소가 올바르지 않다.")
    if not enabled:
        raise RunHere("시험용 컴퓨터 사용을 꺼 둠")
    if options.screen and not hours:
        raise RunHere("화면을 쓸 시간을 정하지 않음")
    return address, hours if options.screen else None


def status():
    try:
        address, enabled, hours = settings()
    except ValueError:
        say("시험용 컴퓨터 설정을 읽을 수 없다.")
        return 1
    print(f"시험용 컴퓨터: {'정해 둠' if address else '정하지 않음'}")
    print(f"사용: {'켜 둠' if enabled else '꺼 둠'}")
    print(f"화면을 쓸 시간: {'정해 둠' if hours else '정하지 않음'}")
    return 0


def switch(action):
    """등록된 운영 사본의 setup.py에 맡긴다. 이 도구는 사장 칸을 쓰지 않는다."""
    home = paseo_home()
    try:
        plugin = read_section(home / "config.json", "plugins", "role-workflow").get("path")
        python = read_section(home / "owner" / "vault.json", "paths").get("python")
    except ValueError:
        plugin = python = None
    if not isinstance(plugin, str) or not isinstance(python, str):
        say("등록된 role-workflow 경로나 금고의 paths.python을 찾을 수 없어 바꾸지 않았다.")
        return 1
    setup = Path(plugin).resolve().parent.parent / "scripts" / "setup.py"
    if not setup.is_file() or not os.access(python, os.X_OK):
        say("setup.py나 금고의 파이썬이 그 자리에 없어 바꾸지 않았다.")
        return 1
    return subprocess.run([python, str(setup), "test-host", f"--{action}"], stdin=QUIET,
                          env={**os.environ, "PASEO_HOME": str(home)}).returncode


# ---- 깨우기

def nearby_file():
    return paseo_home() / "airport" / "runtime" / "test-host.json"


def nearby():
    """시험용 컴퓨터가 같은 망에서 쓰던 주소. 접속하는 주소(VPN 등)로는 잠든 Mac이 깨지 않아 따로 기억한다."""
    try:
        return private_address(read_section(nearby_file()).get("address"))
    except ValueError:
        return None


def private_address(value):
    try:
        return value if isinstance(value, str) and ipaddress.IPv4Address(value).is_private else None
    except ValueError:
        return None


def remember(address):
    """시험용 컴퓨터가 알려 준 주소를 기억한다. 여기서 바로 닿을 때만 적어, 밖에서 쓰는 주소로 덮지 않는다."""
    if not private_address(address) or address == nearby():
        return
    file = nearby_file()
    fresh = file.with_name(f"{file.name}.{os.getpid()}")
    try:
        socket.create_connection((address, SSH_PORT), timeout=1).close()
        file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with open(os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as output:
            json.dump({"address": address}, output)
        os.replace(fresh, file)
    except OSError:
        pass  # 다음 접속 때 다시 적는다.


def knock(address):
    """SSH 포트에 연결을 걸기만 한다. 잠든 Mac은 이것을 받으면 깬다. 보낼 수 없으면 None."""
    call = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    call.setblocking(False)
    if call.connect_ex((address, SSH_PORT)) in (0, errno.EINPROGRESS):
        return call
    call.close()
    return None


# ---- 보낼 것

def git(folder, *args):
    return subprocess.run(["git", "-C", folder, *args], stdin=QUIET, stdout=subprocess.PIPE,
                          stderr=QUIET, env=GIT_ENV, start_new_session=True)


class Project:
    def __init__(self, folder, sub, exclude):
        self.folder = os.path.abspath(folder)
        self.cwd = os.path.join(self.folder, sub)
        self.exclude = []
        for spec in exclude:
            if spec.startswith(":") and not spec.startswith(":("):
                raise Usage("--exclude의 줄인 표시는 :(top)처럼 풀어서 적는다.")
            self.exclude.append(f":(exclude,{spec[2:]}" if spec.startswith(":(") else f":(exclude){spec}")
        if not os.path.isdir(self.cwd):
            raise Usage("--project나 --cwd의 폴더가 없다.")
        self.top = None
        if git(self.folder, "rev-parse", "--is-inside-work-tree").stdout != b"true\n":
            return  # 보낼 기록이 없다. files()가 이 컴퓨터에서 돌리게 한다.
        self.top, prefix = self.locate(self.folder, "--project가 Git 작업 폴더가 아니다.")
        top, self.prefix = self.locate(self.cwd, "--cwd가 프로젝트 안의 폴더가 아니다.")
        if top != self.top or not self.prefix.startswith(prefix):
            raise Usage("--cwd가 프로젝트 안의 폴더가 아니다.")

    @staticmethod
    def locate(folder, message):
        """(저장소 최상위 폴더, 거기서 본 위치). 위치는 빈 글자이거나 /로 끝난다."""
        found = git(folder, "rev-parse", "--show-toplevel", "--show-prefix") if os.path.isdir(folder) else None
        if not found or found.returncode:
            raise Usage(message)
        top, prefix = os.fsdecode(found.stdout).split("\n")[:2]
        return top, prefix

    def files(self):
        """보낼 파일 이름. 지운 파일은 목록에 남아 있으므로 실제로 있는 것만 고른다."""
        if not self.top:
            raise RunHere("Git 저장소가 아님")
        if git(self.top, "rev-parse", "--quiet", "--verify", "HEAD").returncode:
            raise RunHere("커밋이 없는 저장소임")
        index = git(self.top, "ls-files", "-s", "-z").stdout.split(b"\0")
        if any(entry.startswith(b"160000 ") for entry in index):
            raise RunHere("하위 모듈이 있음")
        listed = git(self.folder, "ls-files", "-z", "--full-name", "--cached", "--others", "--exclude-standard",
                     "--", ":(top)", *self.exclude)
        if listed.returncode:
            raise Usage("--exclude를 해석할 수 없다.")
        names = []
        for name in sorted(set(listed.stdout.split(b"\0")) - {b""}):
            path = os.path.join(os.fsencode(self.top), name)
            if os.path.islink(path) or (os.path.exists(path) and not os.path.isdir(path)):
                names.append(b"./" + name + b"\0")
        return b"".join(names)


# ---- 정리

def remove(folder):
    shutil.rmtree(folder, ignore_errors=True)
    if os.path.isdir(folder) and not os.path.islink(folder):  # 시험이 쓰기를 막아 둔 폴더가 있으면 풀고 다시 지운다.
        for base, names, _ in os.walk(folder):
            for name in names:
                if not os.path.islink(f"{base}/{name}"):
                    os.chmod(f"{base}/{name}", 0o700)
        shutil.rmtree(folder, ignore_errors=True)


def clean_stale():
    """앞선 실행이 지우지 못한 임시 폴더를 지운다. 실행 중인 것은 남긴다."""
    for name in glob.glob(PREFIX + ".*"):
        folder = Path(name)
        try:
            info = folder.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
                continue
            if (folder / "agent.py").exists() or (folder / "mark").exists():
                continue  # 이 컴퓨터가 시험을 받은 폴더다. 남은 프로세스까지 끝낼 수 있는 agent.py가 치운다.
            pid = (folder / "pid").read_text().strip() if (folder / "pid").exists() else ""
        except (OSError, ValueError):
            continue
        # pid가 아직 없으면 폴더에 파일을 받고 있는 프로세스를 찾는다.
        which = ["-p", pid] if re.fullmatch("[0-9]+", pid) else ["-ax"]
        try:
            commands = subprocess.run(["/bin/ps", "-ww", "-o", "command=", *which], stdin=QUIET,
                                      stdout=subprocess.PIPE, stderr=QUIET).stdout
            if name.encode() in commands or which == ["-ax"] and time.time() - info.st_mtime < 600:
                continue
            remove(name)
        except OSError:  # 샌드박스 안이라 ps를 쓸 수 없거나, 동시에 도는 다른 실행이 먼저 치웠다.
            continue


def send_signal(kill, target, number):
    try:
        kill(target, number)
    except (ProcessLookupError, PermissionError):
        pass


def family(known):
    """known과 그 자손, 그리고 그들이 만든 프로세스 그룹에서 아직 살아 있는 것."""
    try:
        listing = subprocess.run(["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat="], stdin=QUIET,
                                 stdout=subprocess.PIPE).stdout.decode()
    except OSError:  # 샌드박스 안이라 ps를 쓸 수 없다. end_children이 시험의 프로세스 그룹만 끝낸다.
        return set()
    rows = [line.split() for line in listing.splitlines()]
    rows = [(int(pid), int(parent), int(group)) for pid, parent, group, state in rows if not state.startswith("Z")]
    found, size = set(known), -1
    while size != len(found):
        size = len(found)
        found |= {pid for pid, parent, group in rows if parent in found or group in found}
    if os.getpid() in found:  # 이 도구는 자손일 수 없다. 판정이 틀렸으므로 아무것도 끝내지 않는다.
        return set()
    return found & {row[0] for row in rows}


def end_family(process):
    """직접 돌린 시험과 그 자손을 끝낸다. 정리할 틈을 3초 준다."""
    known = {process.pid}
    for number, seconds in ((signal.SIGTERM, 3), (signal.SIGKILL, 5)):
        # 세는 동안 새로 생기지 않게 모두 멈춘 뒤 한꺼번에 신호를 보낸다.
        frozen = set()
        while True:
            new = family(known) - frozen
            if not new:
                break
            for pid in new:
                send_signal(os.kill, pid, signal.SIGSTOP)
            frozen |= new
            known |= new
        for each in (number, signal.SIGCONT):
            for pid in frozen:
                send_signal(os.kill, pid, each)
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            process.poll()
            alive = family(known)
            if not alive:
                return
            known |= alive
            time.sleep(0.05)


# ---- 실행

class Run:
    def __init__(self, options, command, project):
        self.options, self.command, self.project = options, command, project
        self.address = self.folder = self.testing = None
        self.children = []
        clean_stale()
        made = subprocess.run(["/usr/bin/mktemp", "-d", PREFIX + ".XXXXXX"], stdin=QUIET, stdout=subprocess.PIPE,
                              start_new_session=True, check=True)
        self.work = Path(made.stdout.decode().strip())
        self.shown = self.work / "there.json"
        # 살아 있는 실행은 pid의 명령줄에 폴더 이름이 있는지로 가려낸다(agent.py도 같다). 이 도구의 명령줄에는
        # 폴더 이름이 없으므로, 이 도구가 죽으면 입력이 끊겨 함께 끝나는 자식을 대신 세운다.
        self.sign = subprocess.Popen(["/bin/sh", "-c", "read end", str(self.work)], stdin=subprocess.PIPE,
                                     stdout=QUIET, stderr=QUIET, start_new_session=True)
        (self.work / "pid").write_text(str(self.sign.pid))

    def start(self, args, **streams):
        check()
        process = subprocess.Popen(args, **{"stdin": QUIET, "start_new_session": True, **streams})
        self.children.append(process)
        return process

    def ssh(self, command, **streams):
        return self.start([*SSH, self.address, command], **streams)

    def wait(self, *processes):
        """모두 0으로 끝나면 참. 하나라도 실패하면 바로 돌아온다."""
        while True:
            check()
            codes = [process.poll() for process in processes]
            if any(codes) or None not in codes:
                return not any(codes)
            time.sleep(0.05)

    def end_children(self):
        for number in (signal.SIGTERM, signal.SIGKILL):
            alive = [process for process in self.children if process.poll() is None]
            for process in alive:
                send_signal(os.killpg, process.pid, number)
            deadline = time.monotonic() + 2
            while any([process.poll() is None for process in alive]) and time.monotonic() < deadline:
                time.sleep(0.05)
        self.children = []

    def finish(self):
        """돌던 것을 끝내고 임시 폴더를 지운다. 이 동안 온 신호는 기록만 된다."""
        if self.testing and self.testing.poll() is None:
            end_family(self.testing)
        self.end_children()
        self.delete_folder()
        try:
            remove(self.work)
        except OSError:
            pass  # 남은 것은 다음 실행이 치운다.
        self.sign.stdin.close()
        self.sign.wait()

    def delete_folder(self):
        """시험용 컴퓨터의 폴더를 한 번 지운다. agent.py run이 시작된 뒤에는 agent.py가 지운다."""
        folder, self.folder = self.folder, None
        if folder:
            try:
                subprocess.run([*SSH, self.address, f"rm -rf {folder}"], stdin=QUIET, stdout=QUIET, stderr=QUIET,
                               timeout=20, start_new_session=True)
            except (OSError, subprocess.TimeoutExpired):
                pass  # 못 지운 것은 다음 실행의 준비 단계가 지운다.

    def go(self):
        try:
            self.address, hours = choose_host(self.options)
            files = self.project.files()
            try:
                return self.run_there(files, hours)
            except BrokenPipeError:
                raise
            except OSError:
                raise RunHere("시험용 컴퓨터로 보낼 준비에 실패함") from None
        except RunHere as reason:
            self.end_children()
            self.delete_folder()
            return self.run_here(f"이 컴퓨터에서 돌림({reason})")

    def run_there(self, files, hours):
        say("시험용 컴퓨터에 접속한다.")
        self.prepare(hours)
        self.send(files, hours)
        say("시험용 컴퓨터에서 돌린다.")
        self.show()
        try:
            code, length = self.collect()
        finally:
            self.shown.unlink(missing_ok=True)
        last = b"\n"
        with open(self.work / "output", "rb") as output:
            while length:
                last = output.read(min(length, 65536))
                length -= len(last)
                emit(last)
        self.close(last, "시험용 컴퓨터에서 돌림")
        return code

    def show(self):
        """어느 Paseo 대화의 시험이 저쪽에서 도는지 적는다. 플러그인이 읽어 화면에 표시한다. 못 적어도 시험은 돈다."""
        who = {"workspaceId": os.environ.get("PASEO_WORKSPACE_ID"), "agentId": os.environ.get("PASEO_AGENT_ID")}
        if all(who.values()):
            try:
                self.shown.write_text(json.dumps({**who, "startedAt": time.time()}))
            except OSError:
                pass

    def prepare(self, hours):
        """시험용 컴퓨터의 조건을 확인하고 임시 폴더를 받는다."""
        asked = shlex.quote(json.dumps({"screen": self.options.screen, "hours": hours}))
        # 개발 도구가 없는 Mac에서는 python3과 git이 설치 창을 띄우므로 먼저 확인한다.
        command = ("/usr/bin/xcode-select -p >/dev/null 2>&1 || "
                   "{ echo '{\"no\": \"개발 도구가 없음\"}'; exit 0; }; "
                   f"exec /usr/bin/python3 - prepare {asked}")
        connected, answer = self.connect(command)
        try:
            value = json.loads(answer.splitlines()[-1])
            folder, refused, near = value.get("ok"), value.get("no"), value.get("near")
        except (IndexError, ValueError, AttributeError):
            folder = refused = near = None
        if isinstance(refused, str):
            raise RunHere("시험용 컴퓨터: " + " ".join(refused.split()))
        if isinstance(folder, str) and FOLDER.fullmatch(folder):
            self.folder = folder
            remember(near)
        elif connected:
            raise RunHere("시험용 컴퓨터의 답을 알 수 없음")
        else:
            raise RunHere("시험용 컴퓨터에 접속하지 못함")

    def connect(self, command):
        """준비 명령을 돌려 (성공 여부, 출력)을 준다. 잠들어 있을 수 있으면 두드려 깨우며 잠시 되풀이한다."""
        address = None if self.options.screen else nearby()  # 잠든 Mac은 화면이 꺼져 있어 화면 시험을 돌릴 수 없다.
        call = knock(address) if address else None
        deadline = time.monotonic() + (WAKE_SECONDS if call else 0)
        answer = self.work / "answer"
        try:
            while True:
                with open(HERE / "agent.py", "rb") as agent, open(answer, "wb") as output:
                    connected = self.wait(self.ssh(command, stdin=agent, stdout=output, stderr=QUIET))
                if connected or answer.stat().st_size or time.monotonic() >= deadline:
                    return connected, answer.read_bytes()
                say("시험용 컴퓨터가 깨어나기를 기다린다.")
                time.sleep(0.5)
        finally:
            if call:
                call.close()

    def send(self, files, hours):
        """작업 파일과 나머지를 두 접속으로 동시에 보낸다."""
        (self.work / "files").write_bytes(files)
        (self.work / "job.json").write_text(json.dumps({
            "cwd": self.project.prefix.rstrip("/"), "setup": self.options.setup, "command": self.command,
            "jobs": self.options.jobs, "screen": self.options.screen, "hours": hours}))
        waiting = self.pipe([*TAR, "-z", "-n", "-C", self.project.top, "--null", "-T", str(self.work / "files")],
                            f"mkdir -p {self.folder}/repo && {UNTAR} -xzpf - -C {self.folder}/repo")
        bundle = self.start(["git", "-C", self.project.top, "bundle", "create", "--quiet",
                             str(self.work / "history"), "HEAD"], stdout=QUIET, stderr=QUIET, env=GIT_ENV)
        if not self.wait(bundle):
            raise RunHere("보낼 Git 기록을 만들지 못함")
        waiting += self.pipe([*TAR, "-C", str(HERE), "agent.py", "screen-block.sb", "screen-allow.sb",
                              "-C", str(self.work), "job.json", "history"], f"tar -xf - -C {self.folder}")
        if not self.wait(*waiting):
            raise RunHere("시험용 컴퓨터에 파일을 보내지 못함")

    def pipe(self, pack, unpack):
        packing = self.start(pack, stdout=subprocess.PIPE, stderr=QUIET, env={**os.environ, "COPYFILE_DISABLE": "1"})
        with packing.stdout:
            return [packing, self.ssh(unpack, stdin=packing.stdout, stdout=QUIET, stderr=QUIET)]

    def collect(self):
        """시험을 돌리고 (종료 코드, 출력 길이)를 돌려준다. 끝 표시가 와야만 결과로 인정한다."""
        folder = self.folder
        with open(self.work / "output", "wb") as output:
            running = self.ssh(f"/usr/bin/python3 {folder}/agent.py run {folder}", stdin=subprocess.PIPE,
                               stdout=output, stderr=QUIET, bufsize=0)  # 끊기면 ssh가 주소를 적는다.
        self.folder = None
        beat = 0
        with running.stdin as heart:
            while running.poll() is None:
                check()
                if time.monotonic() >= beat:
                    try:
                        heart.write(b"\n")
                    except BrokenPipeError:
                        pass
                    beat = time.monotonic() + 5
                time.sleep(0.05)
        with open(self.work / "output", "rb") as output:
            size = output.seek(0, os.SEEK_END)
            start = output.seek(max(0, size - 8192))
            tail = output.read()
        body, newline, last = tail[:-1].rpartition(b"\n") if tail.endswith(b"\n") else tail.rpartition(b"\n")
        name, _, value = last.partition(b" {")
        try:
            value = json.loads(b"{" + value) if newline else None
        except ValueError:
            value = None
        if name != f"@@test-host {os.path.basename(folder)}".encode() or not isinstance(value, dict):
            raise RunHere("시험 도중 시험용 컴퓨터와 연결이 끊김")
        if "setup" in value:
            raise RunHere("시험용 컴퓨터에서 시험 준비에 실패함")
        if "stopped" in value:
            raise RunHere("시험용 컴퓨터: " + " ".join(str(value["stopped"]).split()))
        if type(value.get("done")) is not int:
            raise RunHere("시험용 컴퓨터의 답을 알 수 없음")
        return value["done"], start + len(body)

    def run_here(self, place):
        say(place)
        work = self.work / "run"
        work.mkdir()
        env = {**os.environ, "PATH": f"{os.environ.get('PATH', os.defpath)}:{MORE_PATH}", "TEST_HOST_PLACE": "local",
               "TEST_HOST_WORK": str(work), "TEST_HOST_JOBS": str(self.options.jobs or (os.cpu_count() + 1) // 2)}
        env.pop("VIRTUAL_ENV", None)
        for key, value in SHIM_ENV.items():
            if re.fullmatch(value, env.get(key, "")):
                del env[key]
        code, last = 0, b"\n"
        if self.options.setup is not None:
            code, _ = self.test(["/bin/bash", "-c", self.options.setup], env, sys.stderr)
            if code:
                say(f"시험 준비에 실패했다(종료 코드 {code}).")
                code = 3
        if not code:
            code, last = self.test(self.command, env, subprocess.PIPE)
        self.close(last, place)
        return code

    def test(self, args, env, stdout):
        """이 컴퓨터에서 한 단계를 돌리고 (종료 코드, 마지막 출력)을 돌려준다."""
        check()
        try:
            process = self.testing = subprocess.Popen(args, cwd=self.project.cwd, env=env, stdin=QUIET, stdout=stdout,
                                                      start_new_session=True)
            self.children.append(process)
        except OSError as error:
            say(f"{args[0]}: {error.strerror}")
            return 127 if isinstance(error, FileNotFoundError) else 126, b"\n"
        last, open_ = b"\n", process.stdout is not None
        while True:
            check()
            # 끝난 것을 먼저 확인하므로 그 뒤의 한 번으로 남은 출력을 모두 읽는다.
            # 시험이 남긴 프로세스가 출력을 쥐고 있어도 기다리지 않는다.
            ended = process.poll() is not None
            if not open_:
                time.sleep(0 if ended else 0.05)
            elif select.select([process.stdout], [], [], 0 if ended else 0.1)[0]:
                chunk = os.read(process.stdout.fileno(), 1 << 20)
                emit(chunk)
                last, open_ = chunk or last, bool(chunk)
            if ended:
                break
        if process.stdout:
            process.stdout.close()
        return process.returncode if process.returncode >= 0 else 128 - process.returncode, last

    @staticmethod
    def close(last, place):
        emit((b"" if last.endswith(b"\n") else b"\n") + place.encode() + b"\n")


def main():
    argv, command = sys.argv[1:], []
    if argv[:1] == ["run"] and "--" in argv:
        cut = argv.index("--")
        argv, command = argv[:cut], argv[cut + 1:]
    parser = argparse.ArgumentParser(prog="test-host.py", description=__doc__, allow_abbrev=False,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    actions = parser.add_subparsers(dest="action", required=True, metavar="run|status|on|off")
    run = actions.add_parser("run", allow_abbrev=False, usage="test-host.py run [선택 항목…] -- 명령 인자…")
    run.add_argument("--project", default=".", metavar="DIR", help="Git 작업 폴더(기본: 지금 폴더)")
    run.add_argument("--cwd", default="", metavar="SUB", help="명령을 돌릴 폴더. 프로젝트 기준")
    run.add_argument("--screen", action="store_true", help="화면을 쓰는 시험")
    run.add_argument("--local", dest="here", action="store_true", help="이번만 이 컴퓨터에서 돌린다")
    run.add_argument("--jobs", metavar="N", help="동시 실행 수")
    run.add_argument("--exclude", action="append", default=[], metavar="PATHSPEC", help="보내는 작업 파일에서 뺄 것. 커밋한 내용은 Git 기록에 담겨 간다")
    run.add_argument("--setup", metavar="SHELL", help="명령 앞에 bash로 돌릴 준비")
    for name, text in (("status", "지금 설정"), ("on", "시험용 컴퓨터를 쓴다"), ("off", "쓰지 않는다")):
        actions.add_parser(name, help=text, allow_abbrev=False)
    options = parser.parse_args(argv)
    if options.action == "status":
        return status()
    if options.action != "run":
        return switch(options.action)
    if not command:
        parser.error("-- 뒤에 돌릴 명령을 적는다.")
    if options.jobs is not None:
        if not re.fullmatch("[1-9][0-9]*", options.jobs):
            parser.error("--jobs에는 1 이상의 정수를 적는다.")
        options.jobs = int(options.jobs)

    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        if signal.getsignal(number) != signal.SIG_IGN:  # nohup처럼 무시하도록 띄운 것은 그대로 둔다.
            signal.signal(number, lambda received, _: signals.append(received))
    work = None
    try:
        work = Run(options, command, Project(options.project, options.cwd, options.exclude))
        return work.go()
    except Usage as error:
        say(error)
        return 2
    except (Interrupted, BrokenPipeError):  # 출력을 받던 쪽이 사라진 것도 중단이다.
        return 130
    finally:
        if work:
            work.finish()


if __name__ == "__main__":
    sys.exit(main())
