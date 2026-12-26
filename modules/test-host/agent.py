#!/usr/bin/env python3
"""시험용 컴퓨터 쪽 실행기. 보내는 쪽(test-host.py)이 SSH로 부른다. 설치하지 않는다.

  python3 - prepare '{"screen": false, "hours": null}'   이 파일을 표준 입력으로 받아 임시 폴더를 만든다.
                                                         마지막 줄: {"ok": 폴더, "near": 주소} 또는 {"no": 이유}
  python3 DIR/agent.py run DIR                           준비와 시험을 차단 안에서 돌리고 DIR을 지운다.
                                                         마지막 줄: @@test-host <폴더 이름> <결과 JSON>

run의 표준 입력으로는 보내는 쪽이 5초마다 한 줄을 보낸다. 끊기거나 30초 조용하면 스스로 멈춘다.
macOS에 들어 있는 파이썬 3.9와 표준 라이브러리만 쓴다.
"""
import ctypes
import fcntl
import glob
import json
import os
import plistlib
import re
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time

# /tmp는 심볼릭 링크다. 차단 규칙과 표식은 실제 경로로만 맞는다.
PREFIX = "/private/tmp/paseo-test."
MIN_BATTERY = 50
IDLE_SECONDS = 600
# 준비가 끝난 뒤 파일을 받는 동안. run이 pid를 쓰거나 보내는 쪽이 폴더를 지우면 끝난다. 둘 다 없으면 2분이다.
RECEIVING = 'n=0; while [ -d "$1" ] && [ ! -e "$1/pid" ] && [ $n -lt 120 ]; do sleep 1; n=$((n + 1)); done'
CHECK_EVERY, CHECK_LIMIT, SILENCE_LIMIT, KILL_LIMIT = 5, 3, 30, 5

# 화면 차단 안에서 거부되어야 하는 통로: 화면 서버, 클립보드, 앱 실행, AppleScript, 알림, 소리.
SCREEN_CHANNELS = (
    "com.apple.windowserver.active", "com.apple.windowserver", "com.apple.pasteboard.1",
    "com.apple.coreservices.launchservicesd", "com.apple.coreservices.appleevents",
    "com.apple.usernotifications.usernotificationservice", "com.apple.UNCUserNotification",
    "com.apple.audio.coreaudiod", "com.apple.audio.audiohald",
)
LOOKUP_DENIED = 1100

libc = ctypes.CDLL(None)
libc.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
PATH_CHECK = 1 | ctypes.c_int.in_dll(libc, "SANDBOX_CHECK_NO_REPORT").value


def clock() -> float:
    return time.clock_gettime(time.CLOCK_MONOTONIC)  # 잠자는 동안에도 흐른다.


def test_environment() -> dict:
    env = dict(os.environ)
    # 뒤의 넷은 /usr/bin/python3가 스스로 넣는 개발 도구 경로다. 시험의 컴파일 결과를 바꾸지 않게 뺀다.
    for name in ("VIRTUAL_ENV", "SDKROOT", "CPATH", "LIBRARY_PATH", "MANPATH"):
        env.pop(name, None)
    path = env.get("PATH") or "/usr/bin:/bin:/usr/sbin:/sbin"
    env["PATH"] = f"{path}:{os.path.expanduser('~')}/.local/bin:/opt/homebrew/bin:/usr/local/bin"
    return env


def stay_awake(*until: str) -> None:
    """caffeinate에 준 명령이나 프로세스가 끝날 때까지 잠들지 않게 한다. 전원이 연결된 동안만 듣고 화면은 켜지 않는다.

    덮개를 닫은 Mac은 연결을 받아 깨어나도 10초쯤 뒤에 다시 잠든다. 차단 안에서는 걸 수 없으므로 여기서 건다."""
    env = test_environment()
    env["PATH"] += ":/usr/bin"
    try:
        subprocess.Popen(["caffeinate", "-s", *until], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        pass  # 못 걸어도 시험은 돈다. 도중에 잠들면 보내는 쪽이 끊긴 것으로 보고 처음부터 돌린다.


def own_address() -> str:
    """이 컴퓨터가 지금 망에서 쓰는 주소. 어느 주소로 나갈지만 물어보고 아무것도 보내지 않는다."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
        route.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        try:
            route.connect(("<broadcast>", 9))
        except OSError:
            return ""
        return route.getsockname()[0]


# ── 화면 조건 ────────────────────────────────────────────────────────────────

ASLEEP = """import ctypes
screen = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
display = screen.CGMainDisplayID()
print(screen.CGDisplayIsAsleep(display) if display else "none")"""
STATUS_COMMANDS = (["pmset", "-g", "batt"], ["python3", "-c", ASLEEP],
                   ["ioreg", "-n", "Root", "-d1", "-a"], ["ioreg", "-c", "IOHIDSystem", "-d", "4"])


def read_status(commands=STATUS_COMMANDS) -> list:
    """명령을 한꺼번에 돌려 출력을 모은다. 전체 제한은 3초이고, 실패한 것은 빈 값이다."""
    deadline = clock() + CHECK_LIMIT
    env = test_environment()
    env["PATH"] += ":/usr/bin:/usr/sbin"
    processes = []
    for command in commands:
        try:
            processes.append(subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                              stderr=subprocess.DEVNULL))
        except OSError:
            processes.append(None)
    outputs = []
    for process in processes:
        output = b""
        if process:
            try:
                output = process.communicate(timeout=max(0, deadline - clock()))[0]
            except subprocess.TimeoutExpired:
                process.kill()
        outputs.append(output if process and process.returncode == 0 else b"")
    return outputs


def in_hours(hours, minute: int) -> bool:
    """시작 포함, 끝 제외. 시작이 끝보다 늦으면 자정을 넘긴다. minute은 그날 0시부터의 분이다."""
    found = re.fullmatch(r"([01][0-9]|2[0-3]):([0-5][0-9])-([01][0-9]|2[0-3]):([0-5][0-9])", hours or "")
    if not found:
        return False
    a, b, c, d = map(int, found.groups())
    start, end = a * 60 + b, c * 60 + d
    return start <= minute < end if start < end else start != end and (minute >= start or minute < end)


def judge(hours, minute: int, uid: int, power: bytes, asleep: bytes, root: bytes, hid: bytes) -> str:
    """화면 시험을 돌려도 되면 빈 문자열, 아니면 어긋난 조건. 읽지 못한 값은 어긋난 것으로 본다."""
    if not in_hours(hours, minute):
        return "화면을 쓸 수 있는 시간이 아님"
    if b"'AC Power'" not in power:
        return "전원에 연결되어 있지 않음"
    if asleep.strip() != b"0":
        return "화면이 꺼져 있음" if asleep.strip() == b"1" else "화면이 켜져 있는지 읽지 못함"
    try:
        state = plistlib.loads(root)
        users = [user for user in state["IOConsoleUsers"] if user.get("kCGSSessionOnConsoleKey") is True]
        locked = state["IOConsoleLocked"] is not False or any(user.get("CGSSessionScreenIsLocked") for user in users)
        same_user = [user.get("kCGSSessionUserIDKey") for user in users] == [uid]
    except Exception:  # 형식이 깨진 plist는 여러 예외를 낸다.
        return "화면 잠금 상태를 읽지 못함"
    if locked:
        return "화면이 잠겨 있음"
    if not same_user:
        return "화면을 쓰는 사용자가 접속한 계정과 다름"
    idle = re.search(rb'"HIDIdleTime" = ([0-9]+)', hid)
    if not idle:
        return "입력이 없던 시간을 읽지 못함"
    return "" if int(idle[1]) >= IDLE_SECONDS * 10**9 else "최근 10분 안에 입력이 있었음"


class Check(threading.Thread):
    """화면 조건을 뒤에서 한 번 확인한다. 답이 없는 동안 reason은 None이다."""

    def __init__(self, hours):
        super().__init__()
        self.hours, self.started, self.reason = hours, clock(), None
        self.start()

    def run(self):
        try:
            now = time.localtime()
            self.reason = judge(self.hours, now.tm_hour * 60 + now.tm_min, os.getuid(), *read_status())
        except Exception:
            self.reason = "화면 조건을 읽지 못함"

    def answer(self):
        if self.reason is None and clock() - self.started >= CHECK_LIMIT:
            return "화면 조건을 3초 안에 읽지 못함"
        return self.reason


# ── 자손 찾기와 정리 ─────────────────────────────────────────────────────────

def ask(pid: int, folder: str, name: str) -> int:
    """이 프로세스가 표식 폴더의 파일을 읽지 못하면 1. 파일이나 프로세스가 없어도 1이다."""
    path = ctypes.c_char_p(os.fsencode(f"{folder}/{name}"))
    return libc.sandbox_check(pid, b"file-read-data", PATH_CHECK, path)


def belongs(pid: int, folder: str) -> bool:
    """이 실행의 자손인가. 차단 안에 있고 표식만 읽지 못한다. 옆 파일까지 못 읽으면 남의 샌드박스 앱이다.

    옆 파일을 처음과 끝에 묻는다. 둘 다 0이면 그동안 계속 살아 있던 프로세스의 답이다. 한 번만 물으면 도중에 태어나거나
    끝난 남의 프로세스가 "없음"의 1과 섞여 자손으로 보인다."""
    return (pid > 1 and pid != os.getpid() and ask(pid, folder, "sibling") == 0
            and libc.sandbox_check(pid, None, 0) == 1 and ask(pid, folder, "mark") == 1
            and ask(pid, folder, "sibling") == 0)


def end_marked(folder: str) -> bool:
    """표식이 있는 프로세스를 모두 끝낸다. 제한 시간 안에 다 끝내지 못했거나 판정을 믿을 수 없으면 거짓."""
    deadline, clean = clock() + KILL_LIMIT, 0
    try:  # 둘 중 하나라도 없으면 판정이 틀린다. 실행이 만들기 전에 멈췄거나 폴더째 사라졌을 수 있다.
        os.makedirs(folder, 0o700, exist_ok=True)
        if os.path.islink(folder):  # 시험이 폴더를 링크로 바꿨다. 링크 너머는 남의 폴더다.
            return False
        for name in ("mark", "sibling"):
            open(f"{folder}/{name}", "a").close()
    except OSError:
        return False
    while clean < 2:
        if clock() > deadline:
            return False
        try:
            ps = subprocess.Popen(["/bin/ps", "-axo", "pid=,uid=,stat="], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, text=True)
            rows = [line.split() for line in ps.communicate(timeout=KILL_LIMIT)[0].splitlines()]
        except (OSError, subprocess.TimeoutExpired):  # 프로세스가 가득 차면 ps도 뜨지 못한다.
            time.sleep(0.05)
            continue
        pids = [int(pid) for pid, uid, state in rows if int(uid) == os.getuid() and state[0] != "Z"]
        # fork하고 바로 사라지기를 되풀이하면 ps 목록에 잡히지 않는다. 방금 나온 번호 뒤를 직접 확인한다.
        pids += [(ps.pid + step) % 100000 for step in range(1, 3000)]
        clean = clean + 1 if rows else 0
        for pid in pids:
            if belongs(pid, folder):
                clean = 0
                # 차단 밖에 있는 나까지 못 읽으면 그사이 파일이 사라진 것이다. 아무것도 끝내지 않는다.
                if ask(os.getpid(), folder, "mark") or ask(os.getpid(), folder, "sibling"):
                    return False
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
    return True


def own_folder(folder: str) -> bool:
    """지워도 되는 폴더인가: 정해진 접두어, 심볼릭 링크가 아닌 실제 폴더, 본인 소유."""
    if not re.fullmatch(re.escape(PREFIX) + "[A-Za-z0-9]+", folder):
        return False
    try:
        info = os.lstat(folder)
    except OSError:
        return False
    return stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()


def remove(folder: str) -> None:
    shutil.rmtree(folder, ignore_errors=True)
    if os.path.lexists(folder):  # 시험이 쓰기를 막아 둔 폴더가 있으면 풀고 다시 지운다.
        os.chmod(folder, 0o700)
        for base, names, _ in os.walk(folder):
            for name in names:
                if not os.path.islink(f"{base}/{name}"):
                    os.chmod(f"{base}/{name}", 0o700)
        shutil.rmtree(folder, ignore_errors=True)


def alive(folder: str, pid: str) -> bool:
    """명령줄에 폴더가 있으면 도는 중이다. pid가 아직 없으면 폴더에 파일을 받고 있는 프로세스를 찾는다."""
    commands = subprocess.run(["/bin/ps", "-ww", "-o", "command=", *(["-p", pid] if pid else ["-ax"])],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    name = re.escape(os.path.basename(folder).encode())
    return bool(re.search(rb"/tmp/" + name + rb"(?![A-Za-z0-9])", commands))


def clean_leftovers() -> None:
    """앞선 실행이 지우지 못한 폴더와 거기서 남은 프로세스를 치운다. 도는 중인 것은 남긴다."""
    # 한 번에 하나만 치운다. 겹치면 표식이 지워졌다 다시 생기는 사이에 남을 자손으로 볼 수 있다. 끝나면 저절로 풀린다.
    lock = os.open(os.path.dirname(PREFIX), os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        clean_each()
    finally:
        os.close(lock)


def clean_each() -> None:
    for folder in glob.glob(PREFIX + "*"):
        try:
            if not own_folder(folder):
                continue
            pid = ""
            if os.path.exists(f"{folder}/pid"):
                with open(f"{folder}/pid") as file:
                    pid = file.read().strip()
            if alive(folder, pid) or not pid and time.time() - os.stat(folder).st_mtime < 600:
                continue
            if end_marked(folder):
                remove(folder)
        except OSError:  # 동시에 도는 다른 준비가 먼저 치웠을 수 있다.
            continue


# ── 준비 ─────────────────────────────────────────────────────────────────────

def refusal(request: dict) -> str:
    power = read_status([["pmset", "-g", "batt"]])[0].decode(errors="replace")
    if "'Battery Power'" in power:
        percent = re.search(r"([0-9]+)%", power)
        if not percent or int(percent[1]) <= MIN_BATTERY:
            return f"배터리 {percent[1] if percent else '?'}%"
    if not shutil.which("git", path=test_environment()["PATH"]):
        return "git이 없음"
    if request["screen"]:
        check = Check(request["hours"])
        check.join(CHECK_LIMIT)
        return check.answer() or ""
    return ""


def prepare(request: dict) -> dict:
    clean_leftovers()
    reason = refusal(request)
    if reason:
        return {"no": reason}
    made = subprocess.run(["/usr/bin/mktemp", "-d", "/tmp/paseo-test.XXXXXX"], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, text=True)
    folder = made.stdout.strip()
    if made.returncode or not folder:
        return {"no": "임시 폴더를 만들지 못함"}
    stay_awake("/bin/sh", "-c", RECEIVING, "receiving", folder)
    os.mkdir(f"{folder}/repo")
    return {"ok": folder, "near": own_address()}


# ── 실행 ─────────────────────────────────────────────────────────────────────

class Stopped(Exception):
    pass


class Watch:
    """멈춰야 할 이유를 살핀다. 무엇을 기다리든 tick을 되풀이해 부른다."""

    def __init__(self):
        self.heard, self.signalled = clock(), False
        self.screen, self.hours, self.check = False, None, None
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(number, self.on_signal)

    def on_signal(self, *_):
        self.signalled = True

    def tick(self) -> None:
        if select.select([0], [], [], 0.05)[0]:
            if not os.read(0, 4096):
                raise Stopped("보내는 쪽과 연결이 끊김")
            self.heard = clock()
        if self.signalled:
            raise Stopped("중단 신호를 받음")
        if clock() - self.heard >= SILENCE_LIMIT:
            raise Stopped("보내는 쪽에서 30초 동안 소식이 없음")
        if self.screen:
            # 다음 확인은 앞 확인이 끝난 때가 아니라 시작한 때부터 5초 뒤다.
            if self.check is None or (self.check.answer() == "" and clock() - self.check.started >= CHECK_EVERY):
                self.check = Check(self.hours)
            if self.check.answer():
                raise Stopped(self.check.answer())

    def recheck(self) -> None:
        """화면 조건을 지금 새로 확인하고 답을 기다린다."""
        self.check = None
        self.tick()
        while self.screen and self.check.answer() is None:
            self.tick()


RESTORE = """git -c init.defaultBranch=main init --quiet
git -c gc.auto=0 -c maintenance.auto=false fetch --quiet "$1" HEAD
git update-ref HEAD FETCH_HEAD
git read-tree HEAD
git update-index -q --refresh || true"""
# 명령을 찾지 못했거나 실행할 수 없으면 표시 파일을 남긴다. 명령이 스스로 127로 끝난 것과 구분한다.
LAUNCH = 'shopt -s execfail; missing=$1; shift; exec -- "$@"; : > "$missing"; exit 127'


class Run:
    def __init__(self, folder: str, watch: Watch):
        self.folder, self.watch = folder, watch
        with open(f"{folder}/job.json", encoding="utf-8") as file:
            self.job = json.load(file)
        watch.screen, watch.hours = self.job["screen"], self.job["hours"]
        profile = "screen-allow.sb" if self.job["screen"] else "screen-block.sb"
        home = os.path.realpath(os.path.expanduser("~"))
        self.sandbox = ["/usr/bin/sandbox-exec", "-D", f"MARK={folder}/mark", "-D", f"SIBLING={folder}/sibling",
                        "-D", f"HOME={home}", "-f", f"{folder}/{profile}"]
        jobs = self.job["jobs"] or os.cpu_count()  # nice로 띄우므로 주인이 쓰는 일이 먼저 돈다.
        self.env = {**test_environment(), "TEST_HOST_PLACE": "remote", "TEST_HOST_WORK": f"{folder}/w",
                    "TEST_HOST_JOBS": str(jobs), "TMPDIR": f"{folder}/t/"}

    def blocked(self) -> bool:
        """실제로 쓸 규칙 안에서 자식을 띄워, 표식으로 찾아지고 화면 통로가 거부되는지 본다."""
        probe = subprocess.Popen([*self.sandbox, sys.executable, f"{self.folder}/agent.py", "probe"], env=self.env,
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        deadline = clock() + 20
        while not select.select([probe.stdout], [], [], 0)[0]:
            self.watch.tick()
            if clock() > deadline:
                return False
        try:
            answers = json.loads(probe.stdout.readline())
        except ValueError:
            return False
        found = belongs(probe.pid, self.folder)
        probe.stdin.close()
        return found and (self.job["screen"] or set(answers) == {LOOKUP_DENIED})

    def launch(self, command: list, cwd: str) -> int:
        """차단 안에서 끝까지 돌리고 종료 코드를 준다. 신호로 끝났으면 128을 더한다."""
        try:
            process = subprocess.Popen(
                ["/usr/bin/nice", "-n", "10", *self.sandbox, "/bin/bash", "-c", LAUNCH, "test-host",
                 f"{self.folder}/missing", *command],
                cwd=cwd, env=self.env, stdin=subprocess.DEVNULL, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError:  # 작업 폴더가 없다.
            self.mark_missing()
            return 127
        while process.poll() is None:
            self.watch.tick()
        return process.returncode if process.returncode >= 0 else 128 - process.returncode

    def mark_missing(self) -> None:
        open(f"{self.folder}/missing", "w").close()

    def work(self) -> dict:
        for name in ("mark", "sibling"):
            open(f"{self.folder}/{name}", "w").close()
        for name in ("w", "t"):
            os.mkdir(f"{self.folder}/{name}")
        if not self.blocked():
            raise Stopped("화면 차단을 걸 수 없음")
        repo = f"{self.folder}/repo"
        cwd = os.path.join(repo, self.job["cwd"])
        code = self.launch(["/bin/bash", "-ec", RESTORE, "restore", f"{self.folder}/history"], repo)
        if not code and self.job["setup"]:
            code = self.launch(["/bin/bash", "-c", self.job["setup"]], cwd)
        if code:
            return {"setup": code}
        self.watch.recheck()
        code = self.launch(self.job["command"], cwd)
        self.watch.recheck()  # 마지막 확인 뒤에 조건이 깨져 실패했을 수 있다.
        return {"setup": 127} if os.path.exists(f"{self.folder}/missing") else {"done": code}


def run(argument: str) -> None:
    parent, name = os.path.split(os.path.abspath(argument))
    folder = os.path.join(os.path.realpath(parent), name)
    if not own_folder(folder):
        sys.exit("agent.py: 시험용 임시 폴더가 아니다.")
    watch = Watch()
    stay_awake("-w", str(os.getpid()))
    try:
        with open(f"{folder}/pid", "w") as file:
            file.write(str(os.getpid()))
        result = Run(folder, watch).work()
    except Stopped as stop:
        result = {"stopped": str(stop)}
    except Exception as error:
        result = {"stopped": f"실행기 오류({type(error).__name__})"}
    try:  # 남은 것은 다음 준비 때 치운다. 프로세스가 남았으면 다시 찾을 수 있게 폴더도 남긴다.
        if end_marked(folder):
            remove(folder)
        else:
            result = {"stopped": "남은 프로세스를 끝내지 못함"}
    except OSError:
        pass
    # 앞 출력이 줄바꿈 없이 끝났어도 표지가 새 줄에서 시작하게 한다. 보낸 쪽이 이 줄바꿈 하나를 뺀다.
    line = f"\n@@test-host {name} {json.dumps(result, separators=(',', ':'))}\n"
    try:
        os.write(1, line.encode())
    except OSError:
        pass  # 받을 쪽이 이미 없다.


def probe() -> None:
    """차단 안에서 불린다. 통로별 조회 결과를 쓰고, 부모가 표식을 확인할 때까지 기다린다."""
    bootstrap = ctypes.c_uint.in_dll(libc, "bootstrap_port")
    port = ctypes.c_uint()
    print(json.dumps([libc.bootstrap_look_up(bootstrap, name.encode(), ctypes.byref(port))
                      for name in SCREEN_CHANNELS]), flush=True)
    sys.stdin.read()


if __name__ == "__main__":
    if sys.argv[1:2] == ["prepare"] and len(sys.argv) == 3:
        print(json.dumps(prepare(json.loads(sys.argv[2]))))
    elif sys.argv[1:2] == ["run"] and len(sys.argv) == 3:
        run(sys.argv[2])
    elif sys.argv[1:] == ["probe"]:
        probe()
    else:
        sys.exit(__doc__)
