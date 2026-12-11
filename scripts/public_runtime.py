"""Portable paths for the public distribution; no state is created on import."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil

ROOT = Path(__file__).resolve().parents[1]
AUTO_UPDATE_LABEL = 'io.github.jinoisfree.paseo-public.auto-update'


def config_path():
    return Path(os.environ.get('PASEO_PUBLIC_CONFIG', Path.home()/'.config/paseo-public/config.json')).expanduser()


def paseo_home(home=None):
    return Path(os.environ.get('PASEO_HOME', Path(home or Path.home())/'.paseo')).expanduser()


def load_config():
    # Legacy file is a read-only migration source. Owner paths win once installed.
    file = config_path()
    value = json.loads(file.read_text()) if file.exists() else {}
    if not isinstance(value, dict):
        raise ValueError('The paseo-public configuration must be a JSON object')
    profile = value.get('profiles', {}).get(str(ROOT), {})
    if not isinstance(profile, dict):
        raise ValueError('The repository runtime profile must be an object')
    from owner_store import read_owner
    vault = read_owner(paseo_home()/'owner/vault.json', 'vault')
    return {**value, **profile, **vault.get('paths', {})}


def data_root(config=None):
    config = load_config() if config is None else config
    return Path(config.get('dataDir', paseo_home()/'airport')).expanduser()


def logs_root(config=None):
    config = load_config() if config is None else config
    return Path(config.get('logsDir', paseo_home()/'airport/logs')).expanduser()


def auto_update_data(config=None):
    return data_root(config)/'auto-update'


def auto_update_logs(config=None):
    return logs_root(config)/'auto-update'


def node_executable(config=None):
    config = load_config() if config is None else config
    value = os.environ.get('PASEO_PUBLIC_NODE') or config.get('node') or shutil.which('node')
    value = str(Path(value).expanduser()) if value else value
    if value and not Path(value).is_absolute():
        value = shutil.which(value)
    if not value or not Path(value).is_file() or not os.access(value, os.X_OK):
        raise RuntimeError('node was not found; put it on PATH or set node in the user configuration')
    return str(Path(value).absolute())


def app_path(config=None):
    config = load_config() if config is None else config
    if config.get('app'):
        return Path(config['app']).expanduser()
    local = Path.home()/'Applications/Paseo.app'
    return local if local.exists() else Path('/Applications/Paseo.app')


def backup_root(config=None):
    config = load_config() if config is None else config
    return Path(config.get('backupDir', data_root(config)/'backups')).expanduser()


def protected_result_delivery(directory, workflow):
    """Read the current result-delivery generation selected by the workflow row.

    Returns False without a pointer, otherwise the validated generation record (always truthy).
    """
    detail = workflow.get('detail')
    prefix = '[result-delivery:'
    if not isinstance(detail, str) or prefix not in detail:
        return False
    marker = re.search(r'\[result-delivery:v1:([1-9][0-9]*):([0-9a-f]{64})\]\Z', detail)
    owner = workflow.get('id')
    if (not marker or detail.index(prefix) != marker.start()
            or not isinstance(owner, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', owner)
            or len(marker[1]) > 16 or int(marker[1]) > (1 << 53) - 1):
        raise ValueError('Invalid result-delivery pointer; update refused')
    plan = workflow.get('plan')
    if not isinstance(plan, dict) or plan.get('id') != f'rollback-guard:{owner}:plan':
        raise ValueError('Invalid result-delivery guard; update refused')
    record_path = directory/'result-delivery'/owner/f'{marker[1]}.json'
    try:
        raw = record_path.read_bytes()
    except OSError as error:
        raise ValueError(f'Cannot read result-delivery generation {marker[1]}; update refused') from error
    if sha256(raw).hexdigest() != marker[2]:
        raise ValueError('Result-delivery fingerprint mismatch; update refused')
    try:
        record = json.loads(raw.decode('utf-8'))
    except (UnicodeError, ValueError) as error:
        raise ValueError('Invalid result-delivery data; update refused') from error
    if (not isinstance(record, dict) or type(record.get('format')) is not int or record['format'] != 1
            or record.get('workflowId') != owner or type(record.get('generation')) is not int
            or record['generation'] != int(marker[1])
            or record.get('phase') not in ('awaiting', 'captured', 'forwarding') or record.get('ended')
            or any(not isinstance(record.get(key), str) or not record[key] for key in ('agentId', 'deliveryId'))):
        raise ValueError('Invalid result-delivery generation; update refused')
    inner = record.get('workflow')
    executor = inner.get('execute') if isinstance(inner, dict) and inner.get('id') == owner else None
    if not isinstance(executor, dict) or executor.get('id') != record['agentId']:
        raise ValueError('Invalid result-delivery workflow; update refused')
    return record


# The engine's stopped states: a user pause and the result-wait limit. `error` may auto-resume, so it stays busy.
STOPPED_RESULT_WAIT = ('paused', 'needs_input')


def result_delivery_holds_update(record):
    """A stopped workflow still awaiting its executor's result does not hold an update back."""
    # The state row is always a safe wait; the workflow's real status is the snapshot inside the generation.
    status = record['workflow'].get('status')
    return not (record['phase'] == 'awaiting' and isinstance(status, str) and status in STOPPED_RESULT_WAIT)


def busy_workflows(home):
    """Workflows holding a delivery, sending an instruction or compacting."""
    file = paseo_home(home)/'role-workflow/state.json'
    if not file.exists():
        return []
    data = json.loads(file.read_text())
    workflows = data['workflows']
    if not isinstance(workflows, list):
        raise ValueError('Invalid workflow state; update refused')
    blocked = []

    def inspect(w, number):
        if not isinstance(w, dict):
            raise ValueError('Invalid workflow; update refused')
        if w.get('status') != 'active':
            return
        roles = ('plan', 'execute', 'reviewer')
        if any(w.get(key) is not None and not isinstance(w[key], dict) for key in ('pending', *roles)):
            raise ValueError('Invalid workflow member; update refused')
        if ((w.get('pending') or {}).get('stage') == 'sending' or
                any((w.get(role) or {}).get('compaction') for role in roles)):
            if number not in blocked:
                blocked.append(number)

    def inspect_follow_up(w, number):
        """A running follow-up review shows only a safe wait in the main file; its real state sits beside it."""
        marker = re.search(r'\[후속검토:(\d+)\]', str(w.get('detail', '')))
        if w.get('followUp') is not None or not marker or not isinstance(w.get('id'), str):
            return
        if not re.fullmatch(r'[a-zA-Z0-9_-]+', w['id']):
            raise ValueError('Invalid follow-up owner; update refused')
        record = file.parent/'follow-up'/f"{w['id']}.json"
        if not record.exists():
            return
        data = json.loads(record.read_text())
        runtime = data.get('runtime') if isinstance(data, dict) else None
        if not isinstance(runtime, dict) or data.get('id') != w['id']:
            raise ValueError('Invalid follow-up state; update refused')
        pending = runtime.get('pending') or {}
        follow = runtime.get('followUp') or {}
        if (pending.get('stage') == 'sending' or (follow.get('pending') or {}).get('stage') == 'sending' or
                any((w.get(role) or {}).get('compaction') for role in ('plan', 'execute', 'reviewer'))):
            if number not in blocked:
                blocked.append(number)

    for w in workflows:
        if not isinstance(w, dict):
            raise ValueError('Invalid workflow; update refused')
        family_id = w.get('id')
        number = w.get('number', family_id or '번호 미확인')
        plan = w.get('plan')
        delivery = protected_result_delivery(file.parent, w)
        if delivery:
            if result_delivery_holds_update(delivery) and number not in blocked:
                blocked.append(number)
            continue
        # A contract 8·9 parallel task is retired: it is kept read-only, never driven, and never holds an update back.
        if isinstance(family_id, str) and isinstance(plan, dict) and plan.get('id') == f'rollback-guard:{family_id}:plan':
            continue
        inspect(w, number)
        inspect_follow_up(w, number)
    return blocked


def verify_plugin_entries(entries, root, after='reload', plugin_id='role-workflow'):
    """Check `plugin ls role-workflow --json` output for a clean registration from root."""
    if not isinstance(entries, list) or len(entries) != 1 or not isinstance(entries[0], dict):
        raise RuntimeError(f'Expected one {plugin_id} plugin after {after}')
    entry = entries[0]
    if (entry.get('id') != plugin_id or entry.get('enabled') is not True or
            entry.get('status') != 'running' or entry.get('error') or
            Path(entry.get('path', '')).resolve() != (root/'plugin'/plugin_id).resolve()):
        raise RuntimeError(f'{plugin_id} is not running cleanly from this checkout')


def auto_update_agent_state(home, root):
    """'installed' for this checkout's LaunchAgent, 'foreign' for another checkout's, else 'missing'."""
    import plistlib
    plist = Path(home)/'Library/LaunchAgents'/(AUTO_UPDATE_LABEL+'.plist')
    try:
        arguments = plistlib.loads(plist.read_bytes()).get('ProgramArguments', [])
    except (OSError, ValueError, AttributeError):
        return 'missing'
    return 'installed' if str(Path(root)/'scripts/auto-update.py') in arguments else 'foreign'


def auto_update_agent_installed(home, root):
    return auto_update_agent_state(home, root) == 'installed'
