import copy
import json
from pathlib import Path
import unittest
from airport_schema import validate_owner, validate_schema, SCHEMAS

ROOT = Path(__file__).resolve().parents[1]
PRESETS = SCHEMAS.parent


class OwnerSchemaTests(unittest.TestCase):
    def test_examples_follow_shared_schemas(self):
        for kind in ('vault', 'policy'):
            validate_owner(kind, json.loads((PRESETS / 'examples' / f'{kind}.example.json').read_text()))

    def test_version_revision_unknown_keys_and_real_dates_are_checked(self):
        policy = json.loads((PRESETS / 'examples/policy.example.json').read_text())
        for field, invalid in [('version', 2), ('version', True), ('revision', -1), ('revision', False), ('extra', 'secret')]:
            value = copy.deepcopy(policy); value[field] = invalid
            with self.assertRaises(ValueError):
                validate_owner('policy', value)
        for invalid in [None, '2026-02-30', '20260101', 'secret']:
            value = copy.deepcopy(policy)
            decision = value['decisions']['profile']
            if invalid is None:
                del decision['date']
            else:
                decision['date'] = invalid
            with self.assertRaisesRegex(ValueError, '필수|날짜') as error:
                validate_owner('policy', value)
            self.assertNotIn('secret', str(error.exception))
        value = copy.deepcopy(policy); del value['revision']
        with self.assertRaisesRegex(ValueError, '필수'):
            validate_owner('policy', value)

    def test_vault_and_policy_do_not_accept_each_others_fields(self):
        with self.assertRaises(ValueError):
            validate_owner('vault', {'version': 1, 'revision': 0, 'decisions': {}})
        with self.assertRaises(ValueError):
            validate_owner('policy', {'version': 1, 'revision': 0, 'keychain': {}})

    def test_policy_workflow_values_use_the_generated_shared_contract(self):
        policy = json.loads((PRESETS / 'examples/policy.example.json').read_text())
        for values in [{'maxTurns': 0}, {'threshold': 1}, {'folderRoots': ['relative']},
                       {'claudeCompression': {'threshold': 0.55, 'oneMillionTokenLimit': 0}},
                       {'unknown': True}]:
            value = copy.deepcopy(policy); value['roleWorkflow'] = values
            with self.assertRaises(ValueError):
                validate_owner('policy', value)
        value = copy.deepcopy(policy); value['roleWorkflow'] = {'claudeCompression': None}
        validate_owner('policy', value)

    def test_policy_threshold_bounds_and_private_errors(self):
        policy = json.loads((PRESETS / 'examples/policy.example.json').read_text())
        valid = (0.05, 0.9)
        invalid = (10**400, -(10**400), True, False, float('inf'), float('-inf'),
                   float('nan'), 0.049, 0.901)
        for threshold in valid + invalid:
            for field, settings in (
                ('threshold', {'threshold': threshold}),
                ('claudeCompression', {'claudeCompression': {
                    'threshold': threshold, 'oneMillionTokenLimit': 1000000}}),
            ):
                with self.subTest(field=field, threshold=threshold):
                    policy['roleWorkflow'] = settings
                    if threshold in valid:
                        validate_owner('policy', policy)
                    else:
                        with self.assertRaises(ValueError) as error:
                            validate_owner('policy', policy)
                        self.assertTrue(str(error.exception).startswith(f'$.roleWorkflow.{field}:'))
                        self.assertNotIn(str(threshold), str(error.exception))

    def test_test_host_address_and_hours_are_checked_without_leaking_values(self):
        vault = json.loads((PRESETS / 'examples/vault.example.json').read_text())
        policy = json.loads((PRESETS / 'examples/policy.example.json').read_text())
        date = {'date': '2026-01-01'}
        def check(kind, value):
            owner = copy.deepcopy(vault if kind == 'vault' else policy)
            (owner if kind == 'vault' else owner['decisions'])['testHost'] = value
            validate_owner(kind, owner)
        for value in ('fixture', 'user@example.com', 'user@test-host', 'a'):
            check('vault', {'address': value})
        for hours in ('00:00-23:59', '23:00-05:00', '19:30-20:00'):
            check('policy', {'enabled': True, 'screenHours': hours, **date})
        check('policy', {'enabled': False, **date})
        for value in [{}, {'address': None}, {'address': 'fixture', 'port': 22},
                      *({'address': text} for text in ('', '-fixture', ' fixture', 'fixture ', 'fixture host', 'fixture\n', '\nfixture', 'fixture\tx', '-'))]:
            with self.subTest(value=value), self.assertRaises(ValueError) as error:
                check('vault', value)
            self.assertNotIn('fixture', str(error.exception))
        for value in [{'enabled': True}, date, {'enabled': 1, **date}, {'enabled': True, 'date': '2026-02-30'},
                      {'enabled': True, 'address': 'fixture', **date},
                      *({'enabled': True, 'screenHours': text, **date} for text in (
                          '', '24:00-05:00', '01:60-05:00', '1:00-05:00', '01:00-05:00\n', ' 01:00-05:00', '01:00-24:00', '01:00', '٠1:00-05:00', None))]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                check('policy', value)

    def test_number_preserves_integer_precision_for_range_checks(self):
        limit = 10**400
        schema = {'type': 'number', 'maximum': limit}
        validate_schema(limit, schema)
        with self.assertRaisesRegex(ValueError, '최댓값'):
            validate_schema(limit + 1, schema)

    def test_schema_dialect_does_not_silently_ignore_constraints(self):
        with self.assertRaisesRegex(ValueError, '지원하지 않는'):
            validate_schema('x', {'unsupported': True})

    def test_modules_have_valid_manifests_and_real_template_sources(self):
        schema = json.loads((SCHEMAS / 'module.schema.json').read_text())
        manifests = sorted((ROOT / 'modules').glob('*/module.json'))
        self.assertEqual(len(manifests), 11)
        for file in manifests:
            value = json.loads(file.read_text()); validate_schema(value, schema)
            self.assertEqual(value['id'], file.parent.name)
            for item in value['installs']:
                self.assertTrue((ROOT / item['source']).is_file())
            for key in schema['required']:
                broken = dict(value); del broken[key]
                with self.assertRaises(ValueError):
                    validate_schema(broken, schema)

    def test_ownership_table_covers_all_slots_and_inventory_baseline(self):
        ownership = json.loads((PRESETS / 'ownership.json').read_text())
        slots = {x['id'] for x in ownership['slots']}
        self.assertEqual(len(slots), 20)
        for section in ['paseoHome','config','publicConfig','desktopSettings']:
            for item in ownership[section].values():
                self.assertIn(item['slot'], slots)
                for slot in item.get('children', {}).values():
                    self.assertIn(slot, slots)
        baseline = '''agent-requests agents analysis backups ck-captures claude-provider.sh cli-client-id
codex-accounts codex-home config.json creations daemon-keypair.json daemon.log desktop-attachments
local-credential logs paseo.pid pipeline plugin-mirror projects push-tokens.json role-workflow
role-workflow-backups runtime schedules server-id task-artifacts task-logs terminal-worker
terminal-worker.log uploads verification worktree-archives'''.split()
        self.assertFalse(set(baseline) - ownership['paseoHome'].keys())
        self.assertIn('daemon.agentProfiles', ownership['config'])
        self.assertIn('settings.daemon.keepRunningAfterQuit', ownership['desktopSettings'])
