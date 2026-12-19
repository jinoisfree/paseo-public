"""Claude usage acceptance boundary with synthetic logins and isolated state."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid

import test_equipment
import claude_usage_runtime as usage
import launcher_runtime as launcher


class ClaudeUsageStateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.state = self.home.joinpath(*usage.STATE_PATH)
        self.vault = self.home/'owner/vault.json'
        self.vault.parent.mkdir()
        self.run = str(uuid.uuid4())
        self.token = 'fixture-oauth-token-A'
        # Never read this machine's real CLI login from tests.
        self.real_default_login = usage.default_cli_login
        default_login = patch.object(usage, 'default_cli_login', return_value=None)
        self.default_login = default_login.start()
        self.addCleanup(default_login.stop)

    def lookup(self, env=None, run_id=None, **kwargs):
        return usage.lookup({'PASEO_HOME': str(self.home), **(env or {})}, run_id, self.home, **kwargs)

    def set_vault(self, **selector):
        self.vault.write_text(json.dumps({'keychain': {'claude': selector}}))

    def test_T1_real_launcher_and_usage_share_fieldwise_precedence_and_the_same_snapshot(self):
        env = {'PASEO_HOME': str(self.home), 'PASEO_CLAUDE_KEYCHAIN_SERVICE': 'env-service',
               'PASEO_CLAUDE_KEYCHAIN_ACCOUNT': 'env-account', 'PASEO_AIRPORT_CLAUDE_RUN_ID': self.run}
        options = ['--input-format', 'stream-json']
        fixtures = [
            ({'service': 'vault-service', 'account': 'vault-account'}, ('vault-service', 'vault-account')),
            ({'service': 'vault-service'}, ('vault-service', 'env-account')),
            ({'account': 'vault-account'}, ('env-service', 'vault-account')),
            ({}, ('env-service', 'env-account')),
        ]
        for selector, expected in fixtures:
            with self.subTest(selector=selector):
                self.set_vault(**selector)
                env['PASEO_AIRPORT_CLAUDE_RUN_ID'] = run_id = str(uuid.uuid4())
                with (patch.dict(os.environ, env, clear=True),
                      patch.object(launcher, 'find_cli', return_value='/fixture/bin/claude'),
                      patch.object(usage, 'installed_home', return_value=self.home),
                      patch.object(launcher, 'claude_keychain_password', return_value=self.token) as keychain,
                      patch.object(launcher.os, 'execve') as execute):
                    launcher.launch('claude', options)
                    self.assertEqual(self.lookup(env, run_id)['token'], execute.call_args.args[2]['CLAUDE_CODE_OAUTH_TOKEN'])
                    self.assertEqual([call.args for call in keychain.call_args_list], [expected, expected])
                    self.assertNotIn('PASEO_AIRPORT_CLAUDE_RUN_ID', execute.call_args.args[2])

    def test_T1_replacing_the_same_item_or_key_cannot_verify_the_original_session(self):
        self.set_vault(service='fixture-service', account='fixture-account')
        usage.record_launch(self.run, self.token, home=self.home)
        with patch.object(launcher, 'claude_keychain_password', return_value='fixture-oauth-token-B'):
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})
            self.assertEqual(self.lookup()['token'], 'fixture-oauth-token-B')
        path = self.state/'key'
        path.unlink()
        with patch.object(launcher, 'claude_keychain_password', return_value=self.token):
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})
            self.assertFalse(path.exists())
            usage.record_launch(str(uuid.uuid4()), self.token, home=self.home)
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})

    def test_T2_file_fallback_after_44_or_empty_and_no_unverified_session_lookup(self):
        self.set_vault(service='fixture-service', account='fixture-account')
        home = self.home/'claude-home'
        home.mkdir()
        (home/'.credentials.json').write_text(json.dumps({'claudeAiOauth': {'accessToken': self.token, 'expiresAt': 7}}))
        for reply in [subprocess.CompletedProcess([], 44, stdout=''), subprocess.CompletedProcess([], 0, stdout='\n')]:
            with (patch.object(launcher.subprocess, 'run', return_value=reply) as security,
                  patch.object(usage, 'cli_login', wraps=usage.cli_login) as cli_login):
                result = self.lookup()
                self.assertEqual((result['status'], result['token'], result['expires']), ('ready', self.token, 7))
                self.assertEqual(security.call_args_list[0].args[0][2:], ['-s', 'fixture-service', '-a', 'fixture-account', '-w'])
                cli_login.assert_called_once()
                reads = security.call_count
                self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})
                self.assertEqual(security.call_count, reads)

    def test_T8_vault_setup_token_reads_usage_through_the_default_cli_login(self):
        self.set_vault(service='fixture-service', account='fixture-account')
        cli = {'status': 'ready', 'token': 'fixture-cli-token', 'expires': 9, 'accountKey': 'c' * 64}
        self.default_login.return_value = cli
        usage.record_launch(self.run, self.token, home=self.home)
        with patch.object(launcher, 'claude_keychain_password', return_value=self.token):
            self.assertEqual(self.lookup(), cli)
            # The session is still proven by the vault token it launched with.
            self.assertEqual(self.lookup(run_id=self.run), cli)
        with patch.object(launcher, 'claude_keychain_password', return_value='fixture-oauth-token-B'):
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})
        for missing in [None, ValueError('bad login')]:
            with self.subTest(missing=missing):
                self.default_login.return_value, self.default_login.side_effect = (
                    (None, missing) if isinstance(missing, Exception) else (missing, None))
                with patch.object(launcher, 'claude_keychain_password', return_value=self.token):
                    self.assertEqual(self.lookup()['token'], self.token)

    def test_T8_default_cli_login_uses_the_unsuffixed_stock_service(self):
        seen = []
        def read(service, account, **_):
            seen.append(service)
            return json.dumps({'claudeAiOauth': {'accessToken': self.token, 'expiresAt': 5}})
        with patch.object(usage.sys, 'platform', 'darwin'):
            self.assertEqual(self.real_default_login(keychain=read, home=self.home)['token'], self.token)
        self.assertEqual(seen, ['Claude Code-credentials'])
        with patch.object(usage.sys, 'platform', 'linux'):
            (self.home/'.claude').mkdir()
            (self.home/'.claude/.credentials.json').write_text(
                json.dumps({'claudeAiOauth': {'accessToken': 'fixture-file-token', 'expiresAt': 5}}))
            self.assertEqual(self.real_default_login(keychain=read, home=self.home)['token'], 'fixture-file-token')

    def test_T2_denied_selected_keychain_does_not_fall_back(self):
        self.set_vault(service='fixture-service', account='fixture-account')
        with (patch.object(launcher.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, stdout='')),
              patch.object(usage, 'cli_login') as cli_login):
            self.assertEqual(self.lookup(), {'status': 'denied'})
            cli_login.assert_not_called()

    def test_T2_cli_keychain_service_follows_default_override_and_explicit_empty(self):
        home, override = str(self.home/'claude-home'), str(self.home/'secure')
        # The service naming contract is independent of the implementation's hash function.
        from hashlib import sha256
        fixtures = [
            ({}, 'Claude Code-credentials-' + sha256(home.encode()).hexdigest()[:8]),
            ({'CLAUDE_SECURESTORAGE_CONFIG_DIR': override}, 'Claude Code-credentials-' + sha256(override.encode()).hexdigest()[:8]),
            ({'CLAUDE_SECURESTORAGE_CONFIG_DIR': ''}, 'Claude Code-credentials'),
        ]
        with patch.object(usage.sys, 'platform', 'darwin'):
            for env, service in fixtures:
                with self.subTest(env=env):
                    seen = []
                    def read(service, account, **_):
                        seen.append((service, account))
                        return json.dumps({'claudeAiOauth': {'accessToken': self.token}})
                    launch_env = {'PASEO_HOME': str(self.home), 'USER': 'fixture-user', **env}
                    self.assertEqual(usage.cli_login(launch_env, keychain=read)['token'], self.token)
                    self.assertEqual(seen, [(service, 'fixture-user')])

    def test_T2_split_home_keychain_uses_launcher_spelling_for_aliases(self):
        from hashlib import sha256

        account_home = self.home/'account'
        account_home.mkdir()
        default_alias = account_home/'.paseo'
        default_alias.symlink_to(self.home, target_is_directory=True)
        alias = self.home/'paseo-alias'
        alias.symlink_to(self.home, target_is_directory=True)
        paths = [self.home/'claude-home', alias/'claude-home', default_alias/'claude-home']
        services = {str(path): 'Claude Code-credentials-' + sha256(str(path).encode()).hexdigest()[:8]
                    for path in paths}
        plain = 'Claude Code-credentials'
        tokens = {service: f'fixture-alias-token-{i}' for i, service in enumerate([*services.values(), plain])}
        cases = [
            ({'PASEO_HOME': str(alias)}, services[str(paths[1])]),
            ({}, services[str(paths[2])]),
            ({'PASEO_HOME': str(alias), 'CLAUDE_CONFIG_DIR': str(paths[0])}, services[str(paths[0])]),
            ({'CLAUDE_CONFIG_DIR': str(paths[1])}, services[str(paths[1])]),
            ({'PASEO_HOME': str(alias), 'CLAUDE_SECURESTORAGE_CONFIG_DIR': str(paths[0])}, services[str(paths[0])]),
            ({'PASEO_HOME': str(alias), 'CLAUDE_SECURESTORAGE_CONFIG_DIR': ''}, plain),
        ]
        for extras, expected in cases:
            env = {'HOME': str(account_home), 'USER': 'fixture-user', **extras}
            with self.subTest(extras=list(extras)), patch.dict(os.environ, env, clear=True):
                with (patch.object(launcher, 'find_cli', return_value='/fixture/claude'),
                      patch.object(launcher.os, 'execve') as execute,
                      patch('builtins.print')):
                    launcher.launch('claude', [])
                child = execute.call_args.args[2]
                secure_dir = child.get('CLAUDE_SECURESTORAGE_CONFIG_DIR', child['CLAUDE_CONFIG_DIR'])
                self.assertEqual(services[secure_dir] if secure_dir else plain, expected)

                def security(command, **_):
                    service = command[command.index('-s')+1]
                    if service not in tokens:
                        return subprocess.CompletedProcess(command, 44, stdout='')
                    payload = json.dumps({'claudeAiOauth': {'accessToken': tokens[service]}})
                    return subprocess.CompletedProcess(command, 0, stdout=payload)

                with (patch.object(usage.sys, 'platform', 'darwin'),
                      patch.object(launcher.subprocess, 'run', side_effect=security) as reads):
                    result = usage.lookup(env, None, self.home)
                    self.assertEqual(result.get('token'), tokens[expected])
                    self.assertEqual([call.args[0][3] for call in reads.call_args_list], [expected])
                    self.assertEqual(usage.lookup(env, self.run, self.home), {'status': 'unverified'})
                    self.assertEqual(reads.call_count, 1)
        self.assertFalse(self.state.exists())

    def test_T2_alias_to_another_install_cannot_select_credentials_or_read_its_proof(self):
        self.set_vault(service='fixture-service', account='fixture-account')
        usage.record_launch(self.run, self.token, home=self.home)
        other = self.home/'other'
        other.mkdir()
        alias = self.home/'moved-alias'
        alias.symlink_to(other, target_is_directory=True)
        with patch.object(launcher, 'claude_keychain_password') as reads:
            self.assertEqual(self.lookup({'PASEO_HOME': str(alias)}), {'status': 'denied'})
            self.assertEqual(self.lookup({'PASEO_HOME': str(alias)}, self.run), {'status': 'unverified'})
            reads.assert_not_called()

    def test_T6_parallel_first_launch_no_overwrite_and_private_modes(self):
        ids = [str(uuid.uuid4()) for _ in range(8)]
        with ThreadPoolExecutor() as pool:
            list(pool.map(lambda run_id: usage.record_launch(run_id, self.token, home=self.home), ids))
        self.assertEqual(len(list(self.state.iterdir())), len(ids) + 1)
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.state/'key').stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.state/'key').stat().st_size, 32)
        for run_id in ids:
            path = self.state/(run_id + '.json')
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(self.token, path.read_text())
            with patch.object(launcher, 'claude_keychain_password', return_value=self.token):
                self.set_vault(service='fixture-service', account='fixture-account')
                self.assertEqual(self.lookup(run_id=run_id)['status'], 'ready')
        original = (self.state/(ids[0]+'.json')).read_bytes()
        usage.record_launch(ids[0], 'fixture-oauth-token-B', home=self.home)
        self.assertEqual((self.state/(ids[0]+'.json')).read_bytes(), original)
        with patch.object(launcher, 'claude_keychain_password') as security:
            self.assertEqual(self.lookup(run_id=ids[0]), {'status': 'unverified'})
            security.assert_not_called()

    def test_T6_fallback_launch_with_reused_id_cannot_inherit_a_token_proof(self):
        usage.record_launch(self.run, self.token, home=self.home)
        usage.record_launch(self.run, None, home=self.home)
        with patch.object(launcher, 'claude_keychain_password') as security:
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})
            security.assert_not_called()

    def test_T6_session_is_rechecked_if_the_id_is_invalidated_during_keychain_lookup(self):
        self.set_vault(service='fixture-service', account='fixture-account')
        usage.record_launch(self.run, self.token, home=self.home)

        def replace(*_args, **_kwargs):
            usage.record_launch(self.run, None, home=self.home)
            return self.token

        with patch.object(launcher, 'claude_keychain_password', side_effect=replace):
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})

    def test_T6_malformed_expired_and_symlink_state_fails_closed_and_old_rows_are_pruned(self):
        self.set_vault(service='fixture-service', account='fixture-account')
        usage.record_launch(self.run, self.token, home=self.home)
        path = self.state/(self.run+'.json')
        now = json.loads(path.read_bytes())['createdAt']
        with patch.object(launcher, 'claude_keychain_password', return_value=self.token) as security:
            self.assertEqual(self.lookup(run_id=self.run, now=now+usage.MAX_AGE), {'status': 'unverified'})
            self.assertEqual(self.lookup(run_id='../escape'), {'status': 'unverified'})
            path.chmod(0o644)
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})
            path.chmod(0o600)
            os.utime(path, (now-usage.MAX_AGE, now-usage.MAX_AGE))
            usage.record_launch(str(uuid.uuid4()), self.token, home=self.home)
            self.assertFalse(path.exists())
            other = self.home/'private'
            other.write_text('fixture')
            other.chmod(0o600)
            path.symlink_to(other)
            self.assertEqual(self.lookup(run_id=self.run), {'status': 'unverified'})
            security.assert_not_called()

    def test_T6_state_failure_does_not_stop_launch_and_version_does_not_claim_the_id(self):
        with (patch.dict(os.environ, {'PASEO_AIRPORT_CLAUDE_RUN_ID': self.run}, clear=True),
              patch.object(launcher, 'find_cli', return_value='/fixture/claude'),
              patch.object(launcher, 'selected_claude_token', return_value=self.token),
              patch.object(usage, 'record_launch', side_effect=OSError('fixture')) as record,
              patch.object(launcher.os, 'execve') as execute):
            launcher.launch('claude', ['--version'])
            record.assert_not_called()
            launcher.launch('claude', ['--input-format', 'stream-json'])
            record.assert_called_once_with(self.run, self.token)
            self.assertEqual(execute.call_count, 2)


class ClaudeUsageInstallationTests(unittest.TestCase):
    setUp = test_equipment.EquipmentTests.setUp
    load_config = test_equipment.EquipmentTests.load_config
    execute = test_equipment.EquipmentTests.execute
    calls = test_equipment.EquipmentTests.calls
    snapshot = test_equipment.EquipmentTests.snapshot

    def test_T7_repeated_install_refresh_disable_and_uninstall_preserve_login(self):
        (self.app/'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString': '0.18.2'}))
        for module in ['claude-launcher', 'claude-usage', 'codex-usage']:
            self.assertEqual(self.execute('enable', module)[0], 0)
        for action in ['install', 'refresh', 'install', 'refresh']:
            self.assertEqual(self.execute(action)[0], 0)
        plugins = json.loads(self.config.read_text())['plugins']
        self.assertEqual(sorted(plugins), ['claude-usage', 'codex-usage', 'role-workflow', 'unrelated'])
        login = self.paseo_home/'claude-home/.credentials.json'
        login.parent.mkdir(exist_ok=True)
        login.write_text('fixture-login')
        state = self.paseo_home.joinpath(*usage.STATE_PATH)
        usage.record_launch(str(uuid.uuid4()), 'fixture-token', home=self.paseo_home)
        self.assertEqual(self.execute('disable', 'claude-usage')[0], 0)
        self.assertEqual(self.execute('install')[0], 0)
        self.assertNotIn('claude-usage', json.loads(self.config.read_text())['plugins'])
        self.assertIn('codex-usage', json.loads(self.config.read_text())['plugins'])
        self.assertFalse(state.exists())
        self.assertFalse((self.paseo_home/'airport/modules/claude_usage_runtime.py').exists())
        self.assertTrue((self.paseo_home/'airport/modules/claude-launcher/launcher.py').exists())
        self.assertEqual(self.execute('enable', 'claude-usage')[0], 0)
        self.assertEqual(self.execute('install')[0], 0)
        usage.record_launch(str(uuid.uuid4()), 'fixture-token', home=self.paseo_home)
        self.assertEqual(self.execute('uninstall')[0], 0)
        self.assertNotIn('claude-usage', json.loads(self.config.read_text())['plugins'])
        self.assertFalse(state.exists())
        self.assertEqual(login.read_text(), 'fixture-login')

    def test_T7_version_and_foreign_registration_gates_preserve_other_plugins(self):
        for module in ['claude-launcher', 'claude-usage']:
            self.assertEqual(self.execute('enable', module)[0], 0)
        self.assertEqual(self.execute('install')[0], 0)
        self.assertNotIn('claude-usage', json.loads(self.config.read_text())['plugins'])

        (self.app/'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString': '0.18.2'}))
        data = json.loads(self.config.read_text())
        data['plugins']['claude-usage'] = {'source': 'directory', 'path': '/fixture/external', 'enabled': True}
        self.config.write_text(json.dumps(data))
        self.assertEqual(self.execute('install')[0], 0)
        self.assertEqual(json.loads(self.config.read_text())['plugins']['claude-usage']['path'], '/fixture/external')
