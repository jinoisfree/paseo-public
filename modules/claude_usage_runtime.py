"""Private state and read-only credential selection for the airport Claude usage source."""
from contextlib import contextmanager
import hashlib
import hmac
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import stat
import sys
import time
import unicodedata

import launcher_runtime

STATE_PATH = ('airport', 'runtime', 'claude-usage')
MAX_AGE = 7 * 24 * 60 * 60
RUN_ID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
RECORD_KIND = 'keychain-token'
KEY_FILE = 'key'


def installed_home():
    return Path(__file__).resolve().parents[2]


@contextmanager
def state_directory(home, *, create=False):
    # The configured Paseo home may be a symlink. Every component below it is pinned and checked.
    descriptors = [os.open(Path(home).resolve(), DIRECTORY_FLAGS)]
    try:
        for component in STATE_PATH:
            if create:
                try:
                    os.mkdir(component, mode=0o700, dir_fd=descriptors[-1])
                except FileExistsError:
                    pass
            descriptors.append(os.open(component, DIRECTORY_FLAGS, dir_fd=descriptors[-1]))
            meta = os.fstat(descriptors[-1])
            if meta.st_uid != os.getuid() or (
                component == STATE_PATH[-1] and stat.S_IMODE(meta.st_mode) != 0o700
            ):
                raise PermissionError('Invalid Claude usage directory')
        yield descriptors[-1]
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def read_private(directory, name, limit):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), 'rb') as file:
        meta = os.fstat(file.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or stat.S_IMODE(meta.st_mode) != 0o600:
            raise PermissionError('Invalid Claude usage file')
        data = file.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Invalid Claude usage file size')
    return data


def publish(directory, name, data):
    temporary = '.new-' + secrets.token_hex(16)
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(descriptor, 'wb') as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        os.unlink(temporary, dir_fd=directory)


def state_key(directory, *, create=False):
    try:
        key = read_private(directory, KEY_FILE, 32)
    except FileNotFoundError:
        if not create:
            raise
        try:
            publish(directory, KEY_FILE, secrets.token_bytes(32))
        except FileExistsError:
            pass
        key = read_private(directory, KEY_FILE, 32)
    if len(key) != 32:
        raise ValueError('Invalid Claude usage key')
    return key


def proof(key, run_id, token):
    data = b'paseo-airport/claude-usage/v1/keychain-token\0' + run_id.encode('ascii') + b'\0' + token.encode('utf-8')
    return hmac.digest(key, data, 'sha256').hex()


def prune(directory, now):
    for name in os.listdir(directory):
        run, _, extension = name.rpartition('.')
        if not (extension in ('json', 'unverified') and RUN_ID.fullmatch(run)) and not re.fullmatch(r'\.new-[0-9a-f]{32}', name):
            continue
        try:
            meta = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if stat.S_ISREG(meta.st_mode) and meta.st_uid == os.getuid() and now - meta.st_mtime >= MAX_AGE:
                os.unlink(name, dir_fd=directory)
        except FileNotFoundError:
            pass


def mark_unverified(directory, run_id):
    # Keep any original receipt immutable. A second process or a fallback under the same
    # open ID must never inherit that receipt.
    try:
        publish(directory, run_id + '.unverified', b'')
    except FileExistsError:
        pass


def record_launch(run_id, token, *, home=None):
    if not RUN_ID.fullmatch(run_id):
        return
    with state_directory(installed_home() if home is None else home, create=True) as directory:
        now = time.time()
        prune(directory, now)
        if token is None:
            mark_unverified(directory, run_id)
            return
        key = state_key(directory, create=True)
        row = {'version': 1, 'runId': run_id, 'createdAt': int(now), 'kind': RECORD_KIND,
               'proof': proof(key, run_id, token)}
        try:
            publish(directory, run_id + '.json', json.dumps(row).encode('ascii'))
        except FileExistsError:
            mark_unverified(directory, run_id)


def session_proof(directory, run_id, now):
    if not RUN_ID.fullmatch(run_id):
        raise ValueError('Invalid Claude usage run')
    try:
        os.stat(run_id + '.unverified', dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise ValueError('Claude usage run could not be attributed')
    row = json.loads(read_private(directory, run_id + '.json', 1024))
    if (not isinstance(row, dict) or row.keys() != {'version', 'runId', 'createdAt', 'kind', 'proof'}
            or type(row['version']) is not int or row['version'] != 1 or row['runId'] != run_id
            or row['kind'] != RECORD_KIND or type(row['createdAt']) is not int
            or not 0 <= now - row['createdAt'] < MAX_AGE
            or not isinstance(row['proof'], str) or not re.fullmatch(r'[0-9a-f]{64}', row['proof'])):
        raise ValueError('Invalid Claude usage run')
    return row['proof']


def route_key(*parts):
    # The public report identity is stable for a login store. It is not a credential proof.
    return hashlib.sha256(json.dumps(parts, separators=(',', ':')).encode()).hexdigest()


def cli_login(env, *, keychain=launcher_runtime.claude_keychain_password):
    config_dir = launcher_runtime.claude_config_dir(env)
    secure_dir = env.get('CLAUDE_SECURESTORAGE_CONFIG_DIR', config_dir)
    if not Path(config_dir).is_absolute() or (secure_dir and not Path(secure_dir).is_absolute()):
        return None
    suffix = '-' + hashlib.sha256(unicodedata.normalize('NFC', secure_dir).encode()).hexdigest()[:8] if secure_dir else ''
    account = env.get('USER') or pwd.getpwuid(os.getuid()).pw_name
    if not re.fullmatch(r'[a-zA-Z0-9._-]+', account):
        account = 'claude-code-user'
    service = 'Claude Code-credentials' + suffix
    raw = keychain(service, account, timeout=3) if sys.platform == 'darwin' else None
    if raw is not None:
        # A malformed or denied Keychain item is ambiguous and must not select another login.
        return oauth_record(json.loads(raw), route_key('cli-keychain', service, account))
    path = Path(config_dir)/'.credentials.json'
    try:
        with path.open(encoding='utf-8') as file:
            return oauth_record(json.load(file), route_key('cli-file', str(path.resolve())))
    except FileNotFoundError:
        return None


def oauth_record(raw, account_key):
    oauth = raw.get('claudeAiOauth') if isinstance(raw, dict) else None
    if not isinstance(oauth, dict) or not isinstance(oauth.get('accessToken'), str) or not oauth['accessToken']:
        raise ValueError('Invalid Claude login')
    expires = oauth.get('expiresAt')
    if expires is not None and (type(expires) not in (int, float) or not 0 <= expires <= 8_640_000_000_000_000):
        raise ValueError('Invalid Claude expiry')
    return {'status': 'ready', 'token': oauth['accessToken'], 'expires': expires, 'accountKey': account_key}


def default_cli_login(*, keychain=None, home=None):
    # The stock CLI login (no CLAUDE_CONFIG_DIR) keeps its Keychain service unsuffixed.
    user = os.environ.get('USER') or pwd.getpwuid(os.getuid()).pw_name
    env = {'CLAUDE_CONFIG_DIR': str(Path(home or Path.home())/'.claude'), 'CLAUDE_SECURESTORAGE_CONFIG_DIR': '',
           'USER': user}
    return cli_login(env, keychain=keychain or launcher_runtime.claude_keychain_password)


def usage_credential(result):
    # A vault setup-token never expires and carries only user:inference; the usage API needs
    # user:profile. The owner chose (2026-12-19) to read usage from the stock CLI login instead.
    if result.get('expires') is not None:
        return result
    try:
        return default_cli_login() or result
    except (OSError, ValueError, AttributeError, TypeError, KeyError):
        return result


def lookup(env, run_id, home, *, now=None):
    # The launcher spelling determines the CLI service only after it is bound to this install.
    # Vault and receipt access below stays anchored to the helper's canonical installation home.
    denied = {'status': 'unverified' if run_id is not None else 'denied'}
    try:
        launch_home = launcher_runtime.paseo_home(env)
        if not launch_home.is_absolute() or launch_home.resolve(strict=True) != home.resolve(strict=True):
            return denied
    except (OSError, RuntimeError):
        return denied

    def selected():
        selector = launcher_runtime.claude_keychain_selector(env, home=home)
        if selector:
            token = launcher_runtime.claude_keychain_password(*selector, timeout=3)
            if token:
                return {'status': 'ready', 'token': token, 'expires': None,
                        'accountKey': route_key('vault-keychain', *selector)}
        return None

    if run_id is not None:
        try:
            with state_directory(home) as directory:
                def current_proof():
                    return session_proof(directory, run_id, time.time() if now is None else now)

                expected = current_proof()
                key = state_key(directory)
                try:
                    result = selected()
                except (OSError, ValueError, AttributeError, TypeError):
                    return {'status': 'denied'}
                if (not result or not hmac.compare_digest(expected, proof(key, run_id, result['token']))
                        or current_proof() != expected or state_key(directory) != key):
                    return {'status': 'unverified'}
                return usage_credential(result)
        except (OSError, ValueError):
            return {'status': 'unverified'}
    try:
        vault = selected()
        if vault:
            return usage_credential(vault)
        return cli_login(env) or {'status': 'missing'}
    except (OSError, ValueError, AttributeError, TypeError):
        return {'status': 'denied'}


if __name__ == '__main__':
    # This private pipe connects the installed helper to the daemon-side usage source only.
    try:
        request = json.load(sys.stdin)
        print(json.dumps(lookup(request['env'], request['runId'], installed_home())))
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        print('{"status":"denied"}')
