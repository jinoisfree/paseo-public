"""Installer contracts through isolated HOME, real subprocesses and product command doubles."""
import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
sys.path.insert(0, str(Path(__file__).resolve().parent))
from owner_store import read_owner, save_owner
spec = importlib.util.spec_from_file_location('public_setup', Path(__file__).with_name('setup.py'))
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)

FAKE = '''import json, os, sys
from pathlib import Path
args=sys.argv[1:]
home=Path(os.environ['PASEO_HOME'])
file=home/'config.json'
with Path(os.environ['FIXTURE_EVENTS']).open('a') as out: out.write(json.dumps([Path(sys.argv[0]).name,*args])+'\\n')
if '--version' in args: print('v26.0.0' if Path(sys.argv[0]).name=='node' else '0.15.3'); sys.exit(0)
if Path(sys.argv[0]).name=='launchctl':
 # Remember booted-out labels so callers that wait for launchd teardown see it finish.
 state=home.parent/'launchd-unloaded.json'; unloaded=set(json.loads(state.read_text())) if state.exists() else set()
 if args[:1]==['bootout']: unloaded.add(args[-1].rsplit('/',1)[-1]); state.write_text(json.dumps(sorted(unloaded)))
 if args[:1]==['print'] and args[-1].rsplit('/',1)[-1] in unloaded: sys.exit(113)
 if args[:1]==['bootstrap']:
  import plistlib
  spec=plistlib.loads(Path(args[-1]).read_bytes())
  if any(not Path(spec[key]).parent.is_dir() for key in ('StandardOutPath','StandardErrorPath') if key in spec): sys.exit(1)
  unloaded.discard(spec.get('Label','')); state.write_text(json.dumps(sorted(unloaded)))
if args[:3]==['daemon','config','set']:
 data=json.loads(file.read_text()); data[args[3]]=json.loads(args[4]); file.write_text(json.dumps(data));sys.exit(0)
if args[:2]==['plugin','ls']:
 data=json.loads(file.read_text()); plugin_id=args[2] if len(args)>2 and not args[2].startswith('-') else 'role-workflow'; entry=data.get('plugins',{}).get(plugin_id)
 print(json.dumps([{'id':plugin_id,'enabled':entry['enabled'],'status':'running','path':entry['path']}] if entry else []));sys.exit(0)
sys.exit(0)
'''


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.home = self.base/'account'; self.home.mkdir()
        self.paseo_home = self.home/'custom-paseo'; self.paseo_home.mkdir()
        self.root = self.base/'checkout'; self.root.mkdir()
        original = Path(__file__).resolve().parents[1]
        for directory in ('launchd', 'modules', 'plugin/role-workflow/shared/presets'):
            shutil.copytree(original/directory, self.root/directory)
        (self.root/'plugin/claude-usage').mkdir()
        shutil.copy(original/'plugin/claude-usage/paseo-plugin.json', self.root/'plugin/claude-usage/paseo-plugin.json')
        (self.root/'plugin/role-workflow/server').mkdir()
        shutil.copy(original/'plugin/role-workflow/server/rules-content.ts', self.root/'plugin/role-workflow/server/rules-content.ts')
        (self.root/'package-lock.json').write_text('{}')
        (self.root/'node_modules/.bin').mkdir(parents=True)
        (self.root/'node_modules/.bin/tsx').write_text('fixture')
        self.bin = self.base/'bin'; self.bin.mkdir()
        for name in ('node', 'npm', 'launchctl', 'security'):
            file=self.bin/name; file.write_text('#!'+sys.executable+'\n'+FAKE); file.chmod(0o755)
        self.app = self.home/'Applications/Paseo.app'
        self.cli = self.app/'Contents/Resources/bin/paseo'; self.cli.parent.mkdir(parents=True)
        self.cli.write_text('#!'+sys.executable+'\n'+FAKE); self.cli.chmod(0o755)
        (self.app/'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString':'0.15.3'}))
        self.events = self.base/'events.jsonl'
        self.legacy = self.home/'.config/paseo-public/config.json'; self.legacy.parent.mkdir(parents=True)
        self.legacy.write_text(json.dumps({'profiles': {str(self.root): {'app':str(self.app), 'node':str(self.bin/'node'), 'python':sys.executable}}, 'phoneNotifications':False}))
        self.legacy_before=self.legacy.read_bytes()
        self.config = self.paseo_home/'config.json'
        self.config.write_text(json.dumps({'agents':{'providers':{'codex':{'env':{'PRIVATE_TOKEN':'do-not-print-fixture'}}}},'plugins':{'unrelated':{'enabled':True}}}))
        (self.paseo_home/'paseo.pid').write_text(json.dumps({'pid':os.getpid()}))
        self.env = mock.patch.dict(os.environ, {'HOME':str(self.home), 'PASEO_HOME':str(self.paseo_home), 'PASEO_APP':str(self.app), 'PASEO_PUBLIC_CONFIG':str(self.legacy), 'PASEO_PUBLIC_NODE':str(self.bin/'node'), 'FIXTURE_EVENTS':str(self.events)})
        self.env.start(); self.addCleanup(self.env.stop)
        # A Paseo-launched shell exports the real staff homes; fixtures must not inherit them.
        for name in ('CLAUDE_CONFIG_DIR', 'CODEX_HOME'): os.environ.pop(name, None)
        self.root_patch=mock.patch.object(setup,'ROOT',self.root); self.root_patch.start();self.addCleanup(self.root_patch.stop)
        self.load_patch=mock.patch.object(setup,'load_config',side_effect=self.load_config);self.load_patch.start();self.addCleanup(self.load_patch.stop)
        # Only macOS service utilities are redirected. Paseo is a real fake executable subprocess.
        actual_run=setup.run
        def invoke(command,home,**kwargs):
            command=list(command)
            if str(command[0]) in ('/bin/launchctl','/usr/bin/security'):
                command[0]=self.bin/Path(command[0]).name
            if str(command[0])=='/usr/bin/osascript':
                return subprocess.CompletedProcess(command,0,stdout='',stderr='')
            return actual_run(command,home,**kwargs)
        patch=mock.patch.object(setup,'run',side_effect=invoke);patch.start();self.addCleanup(patch.stop)
        # The fake launchd already owns the fixture daemon; C37 adoption is exercised explicitly.
        for name in ('agent_pid','daemon_parent'):
            owned=mock.patch.object(setup,name,return_value=4242);owned.start();self.addCleanup(owned.stop)

    def load_config(self):
        old=json.loads(self.legacy.read_text()) if self.legacy.exists() else {}
        return {**old, **old.get('profiles',{}).get(str(self.root),{}), **read_owner(self.paseo_home/'owner/vault.json','vault').get('paths',{})}

    def execute(self,*args):
        if args and args[0]=='install' and '--profile' not in args:
            args=(*args,'--profile','desktop')
        with contextlib.redirect_stdout(io.StringIO()) as out:
            code=setup.main(args)
        return code,json.loads(out.getvalue())

    def calls(self):
        return [json.loads(row) for row in self.events.read_text().splitlines()] if self.events.exists() else []

    def snapshot(self):
        return {str(p.relative_to(self.home)): p.read_bytes() for p in self.home.rglob('*') if p.is_file()}

    def test_install_check_refresh_uninstall_and_idempotence(self):
        self.assertEqual(self.execute('install','--with-auto-update')[0],0)
        self.assertEqual(self.execute('check','--json')[0],0)
        owner=read_owner(self.paseo_home/'owner/policy.json','policy')
        before=self.config.read_bytes(); self.events.unlink()
        self.assertEqual(self.execute('install','--with-auto-update')[0],0)
        self.assertEqual(read_owner(self.paseo_home/'owner/policy.json','policy'),owner)
        self.assertFalse(any('restart' in c or 'set' in c for c in self.calls()))
        self.assertEqual(self.execute('refresh')[0],0)
        self.assertEqual(self.config.read_bytes(),before)
        self.assertEqual(self.legacy.read_bytes(),self.legacy_before)
        self.assertEqual(self.execute('uninstall')[0],0)
        self.assertEqual(self.execute('uninstall')[0],0)
        self.assertTrue((self.paseo_home/'owner/policy.json').exists())
        self.assertIn('unrelated',json.loads(self.config.read_text())['plugins'])
        self.assertFalse(any('remove' in c for c in self.calls()))

    def test_dry_runs_and_readonly_probes_do_not_write(self):
        before=self.snapshot()
        for action in ('install','refresh','uninstall','check','doctor'):
            self.assertEqual(self.execute(action,'--dry-run')[0],0)
        self.assertEqual(self.snapshot(),before)
        self.execute('check','--json'); self.execute('doctor')
        # Version probes write only the fake external command event sink outside HOME.
        self.assertEqual(self.snapshot(),before)
        self.assertFalse(any('set' in c or 'restart' in c or 'bootstrap' in c for c in self.calls()))

    def brew_doctor(self, prefix, app_version='0.15.3'):
        before = {str(p): (p.read_bytes(), p.stat().st_mtime_ns) for p in prefix.rglob('*') if p.is_file()}
        home_before = self.snapshot()
        actual_run = setup.run
        def readonly_run(command, home, **kwargs):
            self.assertNotEqual(Path(command[0]).name, 'brew', 'doctor must not run brew')
            return actual_run(command, home, **kwargs)
        with mock.patch.object(setup.Airport, 'versions', return_value={'app':app_version, 'claude':None, 'codex':None}), \
             mock.patch.object(setup, 'run', side_effect=readonly_run):
            result = setup.Airport().doctor(caskroom_prefixes=(prefix,))
        self.assertEqual({str(p): (p.read_bytes(), p.stat().st_mtime_ns) for p in prefix.rglob('*') if p.is_file()}, before)
        self.assertEqual(self.snapshot(), home_before)
        return result, next((row for row in result['checks'] if row['key'] == 'brew.cask'), None)

    def test_brew_cask_ac1_homebrew7_empty_cask_uses_receipt_and_metadata_version(self):
        prefix = self.base/'brew'; metadata = prefix/'Caskroom/paseo/.metadata'
        cask = metadata/'0.15.3/stamp/Casks/paseo.json'; cask.parent.mkdir(parents=True); cask.write_text('{}')
        (metadata/'INSTALL_RECEIPT.json').write_text(json.dumps({'source':{'version':'0.15.3'}}))
        _, row = self.brew_doctor(prefix)
        self.assertTrue(row['ok'])

    def test_brew_cask_ac2_mismatched_app_version_still_blocks(self):
        prefix = self.base/'brew'; metadata = prefix/'Caskroom/paseo/.metadata'
        cask = metadata/'0.15.3/stamp/Casks/paseo.json'; cask.parent.mkdir(parents=True); cask.write_text('{}')
        (metadata/'INSTALL_RECEIPT.json').write_text(json.dumps({'source':{'version':'0.15.3'}}))
        result, row = self.brew_doctor(prefix, '0.15.4')
        self.assertFalse(row['ok']); self.assertTrue(row['blocking'])
        # Isolate this actual check from unrelated fixture failures to exercise the CLI exit.
        with mock.patch.object(setup.Airport, 'doctor', return_value={**result, 'checks':[row]}):
            self.assertEqual(self.execute('doctor')[0], 1)

    def test_brew_cask_ac3_legacy_cask_json_version_remains_supported(self):
        prefix = self.base/'brew'
        # No matching directory name or receipt: only the legacy JSON carries 0.15.3.
        cask = prefix/'Caskroom/paseo/.metadata/legacy/stamp/Casks/paseo.json'
        cask.parent.mkdir(parents=True); cask.write_text(json.dumps({'version':'0.15.3'}))
        _, row = self.brew_doctor(prefix)
        self.assertTrue(row['ok'])

    def test_brew_cask_ac4_unknown_version_warns_without_failing_doctor(self):
        prefix = self.base/'brew'; metadata = prefix/'Caskroom/paseo/.metadata'; metadata.mkdir(parents=True)
        (metadata/'0.15.3').write_text('a file is not a version directory')
        for receipt in ('{}', '{"source":{"version":null}}', '{"source":{"version":""}}', '{broken'):
            with self.subTest(receipt=receipt):
                (metadata/'INSTALL_RECEIPT.json').write_text(receipt)
                result, row = self.brew_doctor(prefix)
                self.assertFalse(row['ok']); self.assertFalse(row['blocking'])
                self.assertEqual(row['severity'], 'warning')
                self.assertIn('Homebrew 기록에서 앱 버전을 확인할 수 없습니다', row['instruction'])
                with mock.patch.object(setup.Airport, 'doctor', return_value={**result, 'checks':[row]}):
                    self.assertEqual(self.execute('doctor')[0], 0)

    def test_brew_cask_ac5_absent_caskroom_adds_no_check(self):
        _, row = self.brew_doctor(self.base/'no-brew')
        self.assertIsNone(row)

    def test_brew_cask_req1_unions_independent_record_sources(self):
        prefix = self.base/'brew'; metadata = prefix/'Caskroom/paseo/.metadata'
        cask = metadata/'0.15.1/stamp/Casks/paseo.json'; cask.parent.mkdir(parents=True)
        cask.write_text(json.dumps({'version':'0.15.2'}))
        (metadata/'INSTALL_RECEIPT.json').write_text(json.dumps({'source':{'version':'0.15.3'}}))
        for app_version in ('0.15.1', '0.15.2', '0.15.3'):
            with self.subTest(app_version=app_version):
                _, row = self.brew_doctor(prefix, app_version)
                self.assertTrue(row['ok'])

    def test_uninstall_with_stopped_daemon_and_provider_restore(self):
        self.execute('install')
        a=setup.Airport(); a.record['providerCommands']={'codex':'original-command'}
        generated=self.paseo_home/'airport/modules/codex/launcher.py'; generated.parent.mkdir(parents=True);generated.write_text('fixture')
        a.record['generatedFiles']=[str(generated)];setup.atomic_json(a.record_file,a.record)
        data=json.loads(self.config.read_text());data['agents']['providers']['codex']['command']=str(generated);setup.atomic_json(self.config,data)
        (self.paseo_home/'paseo.pid').unlink();self.events.unlink()
        self.assertEqual(self.execute('uninstall')[0],0)
        self.assertEqual(json.loads(self.config.read_text())['agents']['providers']['codex']['command'],'original-command')
        self.assertFalse(generated.exists());self.assertFalse(any('restart' in c or 'set' in c for c in self.calls()))
        self.assertTrue((self.paseo_home/'owner/vault.json').exists())

    def test_owner_defaults_only_for_missing_files(self):
        owner = self.paseo_home/'owner'
        owner.mkdir()
        for kind in ('policy', 'vault'):
            with self.subTest(kind=kind):
                file = owner/f'{kind}.json'
                self.assertEqual(read_owner(file, kind)['revision'], 0)
                self.assertFalse(file.exists())
                for content in ('{"secret":"private-fixture"', '{"revision":"private-fixture"}'):
                    file.write_text(content)
                    with self.assertRaises(RuntimeError) as caught:
                        read_owner(file, kind)
                    self.assertIn(str(file), str(caught.exception))
                    self.assertNotIn('private-fixture', str(caught.exception))
                    self.assertEqual(file.read_text(), content)

    def test_missing_owner_schema_stops_install_before_changes(self):
        self.execute('install')
        before, calls = self.snapshot(), self.calls()
        schemas = self.root/'plugin/role-workflow/shared/presets/schemas'
        with mock.patch('airport_schema.SCHEMAS', schemas):
            for kind in ('policy', 'vault'):
                with self.subTest(kind=kind):
                    file = self.paseo_home/f'owner/{kind}.json'
                    expected = json.loads(file.read_text())
                    self.assertGreater(expected['revision'], 0)
                    schema = schemas/f'{kind}.schema.json'
                    original = schema.read_bytes()
                    schema.unlink()
                    try:
                        with self.assertRaises(RuntimeError) as caught:
                            self.execute('install')
                        self.assertIn(str(file), str(caught.exception))
                        self.assertIn(str(schema), str(caught.exception))
                        self.assertIsInstance(caught.exception.__cause__, FileNotFoundError)
                        self.assertEqual(self.snapshot(), before)
                        self.assertEqual(self.calls(), calls)
                        schema.write_text('{"secret":"private-fixture"')
                        with self.assertRaisesRegex(RuntimeError, '스키마 JSON') as malformed:
                            read_owner(file, kind)
                        self.assertNotIn('private-fixture', str(malformed.exception))
                    finally:
                        schema.write_bytes(original)
                    self.assertEqual(read_owner(file, kind), expected)

    def test_revision_conflict_preserves_newer_policy(self):
        self.execute('install');a=setup.Airport();old=copy.deepcopy(a.policy)
        newer=copy.deepcopy(old);newer['notifications']['phoneNotifications']=True
        save_owner(a.policy_file,'policy',newer,old['revision'])
        with self.assertRaisesRegex(RuntimeError,'revision 충돌'):
            save_owner(a.policy_file,'policy',old,old['revision'])
        self.assertTrue(read_owner(a.policy_file,'policy')['notifications']['phoneNotifications'])
        self.assertEqual(a.policy_file.stat().st_mode & 0o777,0o600)

    def test_refresh_does_not_enable_or_reconcile_and_logs_skip(self):
        self.execute('install');data=json.loads(self.config.read_text());data['plugins']['role-workflow']['enabled']=False
        data['daemon']['relay']['enabled']=False;setup.atomic_json(self.config,data)
        a=setup.Airport();policy=read_owner(a.policy_file,'policy');policy['decisions']['core']={'date':'2026-01-01','value':{'daemon':{'relay':{'enabled':True}}}};save_owner(a.policy_file,'policy',policy,policy['revision'])
        before=self.config.read_bytes();owner=a.policy_file.read_bytes();self.events.unlink()
        self.assertEqual(self.execute('refresh')[0],0)
        self.assertEqual(self.config.read_bytes(),before);self.assertEqual(a.policy_file.read_bytes(),owner)
        self.assertFalse(any('reload' in c or 'set' in c for c in self.calls()))
        self.assertIn('skipped',(self.paseo_home/'airport/logs/refresh.jsonl').read_text())

    def test_secret_redaction_and_stable_launchd_path(self):
        self.execute('install','--with-auto-update')
        with mock.patch.dict(os.environ,{'PATH':'/temporary/agent/bin:/usr/bin'}):
            a=setup.Airport();generated=setup.launch_plist(a.config,str(self.bin/'node'),self.home)
            self.assertNotIn('/temporary',generated['EnvironmentVariables']['PATH'])
            self.assertEqual(generated['EnvironmentVariables']['PASEO_HOME'],str(self.paseo_home))
        code,result=self.execute('check','--json');self.assertEqual(code,0)
        self.assertNotIn('do-not-print-fixture',json.dumps(result))
        self.assertEqual(json.loads(self.config.read_text())['agents']['providers']['codex']['env']['PRIVATE_TOKEN'],'do-not-print-fixture')
        rows=setup.differences({'env':{'TOKEN':'private-a'}},{'env':{'TOKEN':'private-b'}},'지시서')
        self.assertNotIn('private-',json.dumps(rows))
        file=self.home/'Library/LaunchAgents'/(setup.AUTO_UPDATE_LABEL+'.plist')
        value=plistlib.loads(file.read_bytes());value['KeepAlive']=True;file.write_bytes(plistlib.dumps(value))
        self.assertEqual(self.execute('check')[0],1)

    def test_modules_from_manifest_and_uninstall_generated_only(self):
        self.execute('install');a=setup.Airport();p=copy.deepcopy(a.policy)
        p['decisions']['modules']={'claude-launcher':{'enabled':True,'date':'2026-01-01'}}
        save_owner(a.policy_file,'policy',p,p['revision']);self.execute('install')
        launcher=self.paseo_home/'airport/modules/claude-launcher/launcher.py'
        self.assertTrue(launcher.is_file());self.assertEqual(self.execute('check')[0],0)
        launcher.chmod(0o600);self.assertEqual(self.execute('check')[0],1)
        self.execute('refresh');self.assertEqual(self.execute('check')[0],0)
        keep=self.paseo_home/'claude-home/auth.json';keep.parent.mkdir();keep.write_text('keep')
        self.execute('uninstall');self.assertFalse(launcher.exists());self.assertEqual(keep.read_text(),'keep')

    def test_profile_respects_policy_and_preserves_top_level_siblings(self):
        self.execute('install','--profile','desktop');self.execute('install','--profile','server')
        a=setup.Airport();self.assertEqual(a.profile(),'desktop')
        desktop=json.loads(setup.desktop_file(self.home).read_text())
        self.assertTrue(desktop['settings']['daemon']['manageBuiltInDaemon'])
        self.assertIn('providers',json.loads(self.config.read_text())['agents'])
        self.assertEqual(json.loads(self.legacy.read_text()),json.loads(self.legacy_before))

    def test_busy_registration_is_refused_and_backup_precedes_owner_creation(self):
        folder=self.paseo_home/'role-workflow';folder.mkdir();(folder/'state.json').write_text(json.dumps({'workflows':[{'status':'active','number':7,'pending':{'stage':'sending'}}]}))
        before=self.snapshot()
        with self.assertRaisesRegex(RuntimeError,'진행 중'):self.execute('install')
        self.assertEqual(self.snapshot(),before)
        (folder/'state.json').write_text('{"workflows":[]}');self.execute('install')
        backups=list((self.home/'Library/Application Support/paseo-public/backups').glob('install-*'))
        self.assertEqual(len(backups),1);self.assertTrue((backups[0]/'config.json').exists());self.assertFalse((backups[0]/'owner').exists())

    def test_purge_owner_requires_explicit_option_and_backup(self):
        self.execute('install');before=len(list((self.home/'Library/Application Support/paseo-public/backups').iterdir()))
        self.execute('uninstall','--purge-owner');self.assertFalse((self.paseo_home/'owner').exists())
        backups=list((self.home/'Library/Application Support/paseo-public/backups').iterdir());self.assertEqual(len(backups),before+1)
        self.assertTrue(any((p/'owner/policy.json').exists() for p in backups))

    def test_generated_cleanup_preserves_current_and_live_references(self):
        folder=self.paseo_home/'role-workflow';(folder/'rules').mkdir(parents=True);(folder/'guides').mkdir()
        current='98db81136f1d'
        (self.root/'plugin/role-workflow/server/rules-content.ts').write_text('export const RULES_VERSION = "'+current+'";')
        for name in (current,'old-live','old-dead'):(folder/'rules'/name).mkdir()
        guide=folder/'guides/live.txt';guide.write_text('fixture');dead=folder/'guides/dead.txt';dead.write_text('fixture')
        (folder/'state.json').write_text(json.dumps({'workflows':[{'status':'active','rules':str(folder/'rules/old-live')}]}))
        agents=self.paseo_home/'agents';agents.mkdir();(agents/'a.json').write_text(json.dumps({'prompt':str(guide)}))
        rows=setup.generated_cleanup(self.home)
        self.assertEqual(set(rows),{folder/'rules/old-dead',dead})
        (agents/'a.json').write_text('broken')
        self.assertEqual(setup.generated_cleanup(self.home),[])

    def test_doctor_security_only_checks_item_presence_and_never_value(self):
        self.execute('install');a=setup.Airport();vault=copy.deepcopy(a.vault)
        vault['keychain']={'claude':{'service':'fixture-service','account':'fixture-account'}}
        save_owner(a.vault_file,'vault',vault,vault['revision']);self.events.unlink()
        self.execute('doctor')
        security=[c for c in self.calls() if c[0]=='security'];self.assertEqual(len(security),1);self.assertNotIn('-w',security[0])
        self.assertNotIn('-g',security[0])

    def test_foreign_registration_requires_explicit_flag_and_never_remove(self):
        data=json.loads(self.config.read_text());data['plugins']['role-workflow']={'source':'directory','path':'/fixture/foreign','enabled':True};setup.atomic_json(self.config,data)
        before=self.snapshot()
        with self.assertRaisesRegex(RuntimeError,'이미 등록'):self.execute('install')
        self.assertEqual(self.snapshot(),before)
        self.execute('install','--replace-registration')
        self.assertFalse(any('remove' in c or 'plugin' in c and 'install' in c for c in self.calls()))
        self.assertTrue(any('plugins' in c and 'set' in c for c in self.calls()))

    def test_invalid_policy_refresh_logs_failure_without_repair(self):
        self.execute('install');file=self.paseo_home/'owner/policy.json';file.write_text('{broken')
        with self.assertRaisesRegex(RuntimeError,'사장 칸 오류'):self.execute('refresh')
        self.assertEqual(file.read_text(),'{broken')
        self.assertIn('failed',(self.paseo_home/'airport/logs/refresh.jsonl').read_text())

    def test_launchagent_template_is_rendered_checked_and_refreshed_from_manifest(self):
        label='io.github.jinoisfree.paseo-public.fixture'
        folder=self.root/'modules/fixture';folder.mkdir()
        template=plistlib.dumps({'Label':label,'EnvironmentVariables':{'PATH':'__PATH__','PASEO_HOME':'__PASEO_HOME__'},'ProgramArguments':['__PYTHON__','__INSTALL_ROOT__/fixture.py']})
        (folder/'job.plist.in').write_bytes(template)
        (folder/'module.json').write_text(json.dumps({'id':'fixture','description':'fixture','requires':[], 'installationImpact':[], 'installs':[{'source':'modules/fixture/job.plist.in','target':'$LAUNCH_AGENTS/'+label+'.plist'}], 'vaultKeys':[], 'policyKeys':[]}))
        self.execute('install');a=setup.Airport();p=copy.deepcopy(a.policy)
        p['decisions']['modules']={'fixture':{'enabled':True,'date':'2026-01-01'}};save_owner(a.policy_file,'policy',p,p['revision'])
        self.execute('install');file=self.home/'Library/LaunchAgents'/(label+'.plist')
        self.assertTrue(file.is_file());self.assertEqual(self.execute('check')[0],0)
        self.assertTrue(any('bootstrap' in c and str(file) in c for c in self.calls()))
        file.write_text('broken');self.assertEqual(self.execute('check')[0],1)
        self.execute('refresh');self.assertEqual(self.execute('check')[0],0)
        self.execute('uninstall');self.assertFalse(file.exists())

    def test_foreign_updater_is_preserved_before_any_install_write(self):
        file=self.home/'Library/LaunchAgents'/(setup.AUTO_UPDATE_LABEL+'.plist');file.parent.mkdir(parents=True)
        file.write_bytes(plistlib.dumps({'ProgramArguments':['python','/other/scripts/auto-update.py']}))
        before=self.snapshot()
        with self.assertRaisesRegex(RuntimeError,'다른 저장소'):self.execute('install','--with-auto-update')
        self.assertEqual(self.snapshot(),before)

    def test_version_reads_real_node_and_product_formats(self):
        # Real Node prints "v26.10.0"; a leading word boundary rejected it on the first live install.
        original=setup.run
        try:
            for output,expected in [('v26.10.0\n','26.10.0'),('0.15.3\n','0.15.3'),('2.1.287 (Claude Code)\n','2.1.287'),('codex-cli 0.163.0\n','0.163.0'),('v1.2.3.4\n',None)]:
                setup.run=lambda command,home,check=True,capture=True,output=output:subprocess.CompletedProcess(command,0,output,'')
                self.assertEqual(setup.version(['node','--version'],self.home),expected,output)
        finally: setup.run=original

    def test_unsupported_node_stops_before_owner_or_backup_write(self):
        # C30: app versions outside 0.15.x warn and proceed; Node's minimum remains mandatory.
        for executable,version in [(self.bin/'node','v20.0.0')]:
            original=executable.read_text();executable.write_text('#!'+sys.executable+'\nprint("'+version+'")\n')
            before=self.snapshot()
            with self.assertRaisesRegex(RuntimeError,'22 이상'):self.execute('install')
            self.assertEqual(self.snapshot(),before)
            executable.write_text(original)

    def test_install_command_failure_retains_backup_and_owner(self):
        original=setup.run
        def fail(command,home,**kwargs):
            if 'set' in command: raise RuntimeError('fixture config failure')
            return original(command,home,**kwargs)
        before=self.config.read_bytes()
        with mock.patch.object(setup,'run',side_effect=fail):
            with self.assertRaisesRegex(RuntimeError,'fixture config failure'):self.execute('install')
        self.assertEqual(self.config.read_bytes(),before)
        self.assertTrue((self.paseo_home/'owner/policy.json').exists())
        backups=list((self.home/'Library/Application Support/paseo-public/backups').glob('install-*'))
        self.assertEqual((backups[0]/'config.json').read_bytes(),before)

    def test_legacy_auto_update_only_uninstall_preserves_registration(self):
        self.execute('install','--with-auto-update');before=self.config.read_bytes()
        self.execute('uninstall','--with-auto-update')
        self.assertEqual(self.config.read_bytes(),before)
        self.assertFalse((self.home/'Library/LaunchAgents'/(setup.AUTO_UPDATE_LABEL+'.plist')).exists())
        self.assertTrue((self.paseo_home/'owner/policy.json').exists())

    def test_C20_old_updater_install_refuses_every_legacy_trace_without_writing(self):
        source=Path(__file__).with_name('setup.py')
        for trace in ('registration','state','legacy','agent'):
            with self.subTest(trace=trace),tempfile.TemporaryDirectory() as directory:
                home=Path(directory);ph=home/'paseo';ph.mkdir()
                if trace=='registration': (ph/'config.json').write_text(json.dumps({'plugins':{'role-workflow':{'enabled':True}}}))
                if trace=='state':
                    (ph/'role-workflow').mkdir();(ph/'role-workflow/state.json').write_text('{}')
                if trace=='legacy':
                    file=home/'.config/paseo-public/config.json';file.parent.mkdir(parents=True);file.write_text('{}')
                if trace=='agent':
                    file=home/'Library/LaunchAgents/io.github.jinoisfree.paseo-public.fixture.plist';file.parent.mkdir(parents=True);file.write_bytes(plistlib.dumps({}))
                before={str(p):(p.read_bytes(),p.stat().st_mtime_ns,p.stat().st_ino) for p in home.rglob('*') if p.is_file()}
                env={**os.environ,'HOME':str(home),'PASEO_HOME':str(ph),'PASEO_PUBLIC_CONFIG':str(home/'.config/paseo-public/config.json')}
                result=subprocess.run([sys.executable,'-B',str(source),'install'],env=env,capture_output=True,text=True)
                self.assertEqual(result.returncode,2,result.stderr);self.assertIn('--profile server|desktop',result.stdout)
                self.assertEqual({str(p):(p.read_bytes(),p.stat().st_mtime_ns,p.stat().st_ino) for p in home.rglob('*') if p.is_file()},before)
                self.assertEqual(self.calls(),[])  # Includes fake npm: no dependency install or CLI probe.
                self.assertFalse((ph/'owner').exists())
                self.assertFalse((ph/'airport').exists())

    def test_C20_only_new_home_defaults_to_desktop(self):
        a=setup.Airport();self.legacy.unlink();self.config.write_text('{}')
        self.assertEqual(a.profile(installing=True),'desktop')
        self.assertEqual(a.profile('server',installing=True),'server')

    def test_same_path_new_commit_install_activates_once_for_policy_migration(self):
        actual_version=setup.version;head=['a'*40]
        def version(command,home,**kwargs):
            return head[0] if command[0]=='git' else actual_version(command,home,**kwargs)
        with mock.patch.object(setup,'version',side_effect=version):
            self.execute('install');self.events.unlink()
            head[0]='b'*40
            self.assertEqual(self.execute('check')[0],1)
            self.execute('install')
            self.assertEqual(sum(c[1:3]==['plugin','reload'] for c in self.calls()),1)
            self.assertEqual(self.execute('check')[0],0)
            self.events.unlink();self.execute('install')
            self.assertFalse(any(c[1:3]==['plugin','reload'] for c in self.calls()))


    def test_c37_dry_run_reports_every_install_refusal_without_writing(self):
        (self.paseo_home/'paseo.pid').unlink()
        agent=self.home/'Library/LaunchAgents'/(setup.AUTO_UPDATE_LABEL+'.plist');agent.parent.mkdir(parents=True,exist_ok=True)
        agent.write_bytes(plistlib.dumps({'Label':setup.AUTO_UPDATE_LABEL,'ProgramArguments':['python3','/other/scripts/auto-update.py']}))
        before=self.snapshot()
        code,result=self.execute('install','--with-auto-update','--dry-run')
        self.assertEqual(code,2)
        self.assertEqual({b['key'] for b in result['blockers']},{'daemon','autoUpdate'})
        self.assertEqual(self.snapshot(),before)
        with self.assertRaisesRegex(RuntimeError,'Paseo를 먼저 실행'):
            self.execute('install','--with-auto-update')

    def test_c37_replace_registration_takes_over_a_foreign_auto_update_and_keeps_it_in_the_backup(self):
        agent=self.home/'Library/LaunchAgents'/(setup.AUTO_UPDATE_LABEL+'.plist');agent.parent.mkdir(parents=True,exist_ok=True)
        foreign=plistlib.dumps({'Label':setup.AUTO_UPDATE_LABEL,'ProgramArguments':['python3','/other/scripts/auto-update.py']})
        agent.write_bytes(foreign)
        with self.assertRaisesRegex(RuntimeError,'--replace-registration'):
            self.execute('install','--with-auto-update')
        self.assertEqual(agent.read_bytes(),foreign)
        code,result=self.execute('install','--with-auto-update','--replace-registration')
        self.assertEqual(code,0,result)
        self.assertEqual(setup.auto_update_agent_state(self.home,self.root),'installed')
        self.assertEqual((Path(result['backup'])/'LaunchAgents'/agent.name).read_bytes(),foreign)

    def test_c37_continuing_owner_is_told_which_equipment_is_not_granted(self):
        code,result=self.execute('install')
        self.assertEqual(code,0)
        self.assertTrue(any('자동 허가하지 않았습니다' in n and 'codex-launcher' in n for n in result['notices']))
        grants=next(c for c in self.execute('doctor','--json')[1]['checks'] if c['key']=='equipment.grants')
        self.assertFalse(grants['ok']);self.assertFalse(grants['blocking'])

    def test_c37_install_creates_the_codex_home_it_points_the_provider_at(self):
        self.execute('enable','codex-launcher')
        code,result=self.execute('install')
        self.assertEqual(code,0,result)
        codex_home=Path(json.loads(self.config.read_text())['agents']['providers']['codex']['env']['CODEX_HOME'])
        self.assertTrue(codex_home.is_dir());self.assertEqual(codex_home.stat().st_mode&0o777,0o700)

    def test_c37_variant_b_adopts_a_daemon_started_outside_launchd(self):
        a=setup.Airport();a.module_config=lambda:{'moduleVariants':{'daemon-service':'B'}}
        samples=iter([None,None,41]);owned={'parent':7}
        def stop(*args,**kwargs): owned['parent']=41
        with mock.patch.object(setup,'agent_pid',side_effect=lambda *_:next(samples,41)), \
             mock.patch.object(setup,'daemon_parent',side_effect=lambda *_:owned['parent']), \
             mock.patch.object(setup,'daemon_running',return_value=True), \
             mock.patch.object(setup.time,'sleep'), mock.patch.object(a,'command',side_effect=stop) as command:
            a.adopt_daemon(['daemon-service'])
        command.assert_called_once_with('daemon','stop')
        with mock.patch.object(setup,'agent_pid',return_value=41), mock.patch.object(setup,'daemon_parent',return_value=41), \
             mock.patch.object(setup,'daemon_running',return_value=True), mock.patch.object(a,'command') as command:
            a.adopt_daemon(['daemon-service'])
        command.assert_not_called()

    ADDRESS='user@example.com'

    def owner_files(self):
        return {kind:(self.paseo_home/f'owner/{kind}.json').read_bytes() if (self.paseo_home/f'owner/{kind}.json').exists() else None for kind in ('vault','policy')}

    def host_values(self):
        policy=read_owner(self.paseo_home/'owner/policy.json','policy')['decisions']
        return (read_owner(self.paseo_home/'owner/vault.json','vault').get('testHost'),policy.get('testHost'),policy.get('modules',{}).get('test-host'))

    def host_command(self,*args):
        """Everything a user could see: usage errors, refusals and results. None of it may hold the address."""
        with contextlib.redirect_stdout(io.StringIO()) as out,contextlib.redirect_stderr(io.StringIO()) as err:
            try: code=setup.main(('test-host',*args))
            except SystemExit as error: code=error.code
            except RuntimeError as error: code=1;print(error)
        text=out.getvalue()+err.getvalue()
        for private in ('user@','example.com'): self.assertNotIn(private,text)
        return code,text

    def assert_refused(self,args,code,message):
        before=self.owner_files()
        actual,text=self.host_command(*args)
        self.assertEqual(actual,code,text);self.assertIn(message,text)
        self.assertEqual(self.owner_files(),before,args)

    def test_test_host_first_address_turns_it_on_and_later_calls_change_only_given_items(self):
        today=setup.today()
        code,text=self.host_command('--address',self.ADDRESS)
        self.assertEqual((code,json.loads(text)),(0,{'testHost':{'enabled':True,'date':today},'addressSaved':True,'dryRun':False}))
        self.assertEqual(self.host_values(),({'address':self.ADDRESS},{'enabled':True,'date':today},None))
        vault=self.owner_files()['vault']
        self.assertEqual(self.host_command('--screen-hours','23:00-05:00')[0],0)
        self.assertEqual(self.host_command('--off')[0],0)
        self.assertEqual(self.host_values()[1],{'enabled':False,'screenHours':'23:00-05:00','date':today})
        self.assertEqual(self.owner_files()['vault'],vault)
        policy=self.owner_files()['policy']
        self.assertEqual(self.host_command('--address','other.'+self.ADDRESS)[0],0)
        self.assertEqual(self.host_values()[0],{'address':'other.'+self.ADDRESS})
        self.assertEqual(self.owner_files()['policy'],policy)  # A replaced address does not turn it back on.
        self.assertEqual(self.host_command('--on')[0],0)
        self.assertEqual(self.host_values()[1],{'enabled':True,'screenHours':'23:00-05:00','date':today})

    def test_test_host_first_address_with_off_and_an_unfinished_first_setup(self):
        self.assertEqual(self.host_command('--address',self.ADDRESS,'--screen-hours','01:00-05:00','--off')[0],0)
        self.assertEqual(self.host_values()[1],{'enabled':False,'screenHours':'01:00-05:00','date':setup.today()})
        a=setup.Airport();policy=copy.deepcopy(a.policy);del policy['decisions']['testHost']
        save_owner(a.policy_file,'policy',policy,policy['revision'])
        self.assertEqual(self.host_command('--address',self.ADDRESS)[0],0)
        self.assertEqual(self.host_values()[1],{'enabled':True,'date':setup.today()})

    def test_test_host_first_setup_that_stops_between_the_writes_is_finished_by_repeating_it(self):
        self.host_command('--screen-hours','01:00-05:00')
        actual=setup.save_owner
        def stop_second(*args):
            if len(done)==1: raise RuntimeError('stopped')
            done.append(args[1]);return actual(*args)
        done=[]
        with mock.patch.object(setup,'save_owner',side_effect=stop_second):
            self.assertEqual(self.host_command('--address',self.ADDRESS)[0],1)
        self.assertEqual((done,self.host_values()[0]),(['policy'],None))
        self.assertEqual(self.host_command('--address',self.ADDRESS)[0],0)
        self.assertEqual(self.host_values()[:2],({'address':self.ADDRESS},{'enabled':True,'screenHours':'01:00-05:00','date':setup.today()}))

    def test_test_host_refusals_leave_both_owner_files_unchanged(self):
        self.assert_refused(('--on',),1,'주소가 없습니다')
        self.assertEqual(self.owner_files(),{'vault':None,'policy':None})
        self.host_command('--address',self.ADDRESS)
        for address in ('-oProxyCommand=user@example.com','user@example.com ls','user@example.com\n','user@example.com\t',''):
            self.assert_refused(('--address='+address,'--screen-hours','01:00-05:00'),1,'$.testHost.address')
        # A good address beside a refused time must not reach the vault either.
        for hours in ('24:00-05:00','01:60-05:00','1:00-5:00','01:00','01:00-05:00\n','٠1:00-05:00',''):
            self.assert_refused(('--address','new.'+self.ADDRESS,'--screen-hours='+hours),1,'$.decisions.testHost.screenHours')
        self.assert_refused(('--address','new.'+self.ADDRESS,'--screen-hours','05:00-05:00'),1,'시작과 끝이 같습니다')

    def test_test_host_usage_errors_and_options_of_other_actions(self):
        self.host_command('--address',self.ADDRESS)
        for args in ((),('--dry-run',),('--on','--off'),('--remove','--on'),('--remove','--address',self.ADDRESS),
                     ('--remove','--screen-hours','01:00-05:00'),('--on','--root','/fixture'),('--on','--variant','A'),
                     ('--on','--profile','server'),('--on','--with-auto-update'),('--on','--purge-owner'),('module','--on')):
            self.assert_refused(args,2,'usage:')
        for option in (('--address',self.ADDRESS),('--screen-hours','01:00-05:00'),('--on',),('--off',),('--remove',)):
            for action in (('archive',),('install',),('enable','test-host')):
                with contextlib.redirect_stderr(io.StringIO()) as err,self.assertRaises(SystemExit) as caught:
                    setup.main((*action,*option))
                self.assertEqual(caught.exception.code,2);self.assertIn('test-host 전용',err.getvalue())

    def test_test_host_dry_run_and_stale_revision_write_nothing(self):
        before=self.snapshot()
        code,text=self.host_command('--address',self.ADDRESS,'--dry-run')
        self.assertEqual(code,0);self.assertTrue(json.loads(text)['dryRun']);self.assertEqual(self.snapshot(),before)
        self.host_command('--address',self.ADDRESS);before=self.snapshot()
        self.assertEqual(self.host_command('--remove','--dry-run')[0],0);self.assertEqual(self.snapshot(),before)
        stale=setup.Airport()
        policy=copy.deepcopy(stale.policy);policy['notifications']['phoneNotifications']=True
        save_owner(stale.policy_file,'policy',policy,policy['revision']);before=self.snapshot()
        with self.assertRaisesRegex(RuntimeError,'revision 충돌'):
            stale.set_test_host('new.'+self.ADDRESS,'01:00-05:00')
        self.assertEqual(self.snapshot(),before)

    def test_test_host_writes_the_first_address_last_and_removes_it_first(self):
        actual,kinds=setup.save_owner,[]
        def record(file,kind,*args): kinds.append(kind);return actual(file,kind,*args)
        with mock.patch.object(setup,'save_owner',side_effect=record):
            self.host_command('--address',self.ADDRESS);self.host_command('--remove')
        self.assertEqual(kinds,['policy','vault','vault','policy'])

    def test_test_host_remove_refuses_enabled_module_and_finishes_a_partial_removal(self):
        self.host_command('--address',self.ADDRESS);self.execute('enable','test-host')
        self.assert_refused(('--remove',),1,'disable test-host')
        self.execute('disable','test-host')
        full=self.owner_files()
        everything=['vault.testHost','decisions.testHost','decisions.modules.test-host']
        code,text=self.host_command('--remove')
        self.assertEqual((code,json.loads(text)['removed']),(0,everything))
        self.assertEqual(self.host_values(),(None,None,None))
        after=self.owner_files()
        self.assertEqual(json.loads(self.host_command('--remove')[1])['removed'],[]);self.assertEqual(self.owner_files(),after)
        for left in everything:
            with self.subTest(left=left):
                for kind,content in full.items():
                    value=json.loads(content)
                    if left!='vault.testHost': value.pop('testHost',None)
                    if kind=='policy':
                        if left!='decisions.testHost': del value['decisions']['testHost']
                        if left!='decisions.modules.test-host': del value['decisions']['modules']
                    setup.atomic_json(self.paseo_home/f'owner/{kind}.json',value)
                self.assertEqual(json.loads(self.host_command('--remove')[1])['removed'],[left])
                self.assertEqual(self.host_values(),(None,None,None))

    def test_test_host_equipment_installs_checks_clean_and_disable_removes_every_file(self):
        self.host_command('--address',self.ADDRESS,'--screen-hours','01:00-05:00')
        self.execute('enable','test-host')
        code,result=self.execute('install');self.assertEqual(code,0,result)
        folder=self.paseo_home/'airport/modules/test-host';source=self.root/'modules/test-host'
        self.assertEqual({f.name:f.stat().st_mode&0o777 for f in folder.iterdir()},
                         {'test-host.py':0o700,'agent.py':0o700,'screen-block.sb':0o600,'screen-allow.sb':0o600})
        for file in folder.iterdir(): self.assertEqual(file.read_bytes(),(source/file.name).read_bytes())
        code,result=self.execute('check');self.assertEqual((code,result['differences']),(0,[]))
        address,decision,_=self.host_values()
        self.execute('disable','test-host')
        # Dropping the grant now would leave the files behind with nothing that deletes them.
        self.assert_refused(('--remove',),1,'install을 먼저')
        self.assertEqual(self.execute('install')[0],0)
        self.assertEqual([f for f in folder.rglob('*') if f.is_file()],[])
        self.assertFalse(any('test-host' in name for name in setup.Airport().record['generatedFiles']))
        self.assertEqual(self.host_values(),(address,decision,{'enabled':False,'date':setup.today()}))
        self.assertEqual(self.execute('check')[1]['differences'],[])
        self.assertEqual(self.host_command('--remove')[0],0)
        self.assertEqual(self.execute('install')[0],0);self.assertEqual(self.execute('check')[1]['differences'],[])

    def test_ungranted_test_host_changes_no_plan_check_or_doctor_result(self):
        def results(): return [self.execute(*args) for args in (('install','--dry-run'),('check',),('doctor',))]
        for installed in (False,True):
            with self.subTest(installed=installed):
                if installed: self.execute('install')
                present=results();self.assertNotIn('test-host',json.dumps(present))
                (self.root/'modules/test-host').rename(self.base/'without')
                try: self.assertEqual(results(),present)
                finally: (self.base/'without').rename(self.root/'modules/test-host')
        self.assertFalse((self.paseo_home/'airport/modules/test-host').exists())


class NoBrowserScriptTests(unittest.TestCase):
    """The npm script picks files by content; a stub node records what it would run."""
    def select(self,files):
        package=json.loads((Path(__file__).resolve().parents[1]/'plugin/role-workflow/package.json').read_text())['scripts']
        with tempfile.TemporaryDirectory() as directory:
            base=Path(directory);(base/'tests').mkdir();(base/'bin').mkdir()
            for name,content in files.items(): (base/'tests'/name).write_text(content)
            node=base/'bin/node';node.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > ran\nexit 7\n');node.chmod(0o755)
            env={**os.environ,'PATH':str(base/'bin')+':/usr/bin:/bin'}
            result=subprocess.run(['/bin/sh','-c',package['test:no-browser']],cwd=base,env=env,capture_output=True,text=True)
            ran=(base/'ran').read_text().splitlines() if (base/'ran').exists() else None
        return result.returncode,ran,package['test']

    def test_only_browser_files_are_left_out_and_the_result_is_kept(self):
        code,ran,full=self.select({'a.test.mjs':'one','b.test.mjs':"import 'playwright'",'c.test.mjs':'two','helper.mjs':''})
        self.assertEqual(code,7)
        self.assertEqual(ran,full.removeprefix('node ').replace('tests/*.test.mjs','tests/a.test.mjs tests/c.test.mjs').split())

    def test_an_empty_selection_fails_without_running(self):
        for files in ({},{'b.test.mjs':"import 'playwright'"}):
            code,ran,_=self.select(files)
            self.assertNotEqual(code,0);self.assertIsNone(ran)

if __name__=='__main__':
    unittest.main()
