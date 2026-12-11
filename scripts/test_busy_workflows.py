from hashlib import sha256
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import public_runtime


ABSENT = object()


def protected_fixture(directory, generation=1, phase='awaiting', status=ABSENT):
    owner = 'protected'
    executor = {'id':'executor'}
    inner = {'id':owner,'execute':executor}
    if status is not ABSENT:
        inner['status'] = status
    record = {'format':1,'workflowId':owner,'generation':generation,'agentId':executor['id'],
              'deliveryId':'instruction','phase':phase,'workflow':inner}
    raw = json.dumps(record).encode()
    path = directory/'result-delivery'/owner/f'{generation}.json'
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_bytes(raw)
    row = {'id':owner,'number':45,'status':'needs_input','plan':{'id':f'rollback-guard:{owner}:plan'},
           'detail':f'보호 상태 [result-delivery:v1:{generation}:{sha256(raw).hexdigest()}]'}
    return row, path


class BusyWorkflowsTests(unittest.TestCase):
    def test_result_delivery_is_classified_in_the_existing_locker(self):
        preset = public_runtime.ROOT/'plugin/role-workflow/shared/presets/ownership.json'
        ownership = json.loads(preset.read_text())
        self.assertEqual(ownership['paseoHome']['role-workflow']['children']['result-delivery'], 'lockers')
        self.assertEqual(ownership['locations']['$PASEO_HOME/role-workflow/result-delivery/'], 'lockers')
        self.assertIn('사물함을 보존', (public_runtime.ROOT/'docs/ARCHITECTURE.md').read_text())

    def test_result_delivery_uses_referenced_generation_before_retired_guard(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            retired = {'id':'retired','number':43,'plan':{'id':'rollback-guard:retired:plan'}}
            sending = {'id':'sending','number':44,'status':'active','pending':{'stage':'sending'}}
            follow = {'id':'follow','number':46,'status':'needs_input','detail':'[후속검토:1]'}
            (directory/'follow-up').mkdir(parents=True)
            (directory/'follow-up/follow.json').write_text(json.dumps({'id':'follow','runtime':{'pending':{'stage':'sending'}}}))
            protected_fixture(directory, 99)[1].write_text('orphan')
            for generation, phase in enumerate(('awaiting','captured','forwarding'),1):
                row, path = protected_fixture(directory, generation, phase)
                previous = state.read_bytes() if state.exists() else None
                if previous:
                    self.assertEqual(public_runtime.busy_workflows(temporary),[45,44,46])
                state.write_text(json.dumps({'workflows':[row,retired,sending,follow]}))
                self.assertEqual(public_runtime.busy_workflows(temporary),[45,44,46])
                self.assertEqual(json.loads(path.read_bytes())['phase'],phase)
            state.write_text(json.dumps({'workflows':[retired,sending,follow]}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[44,46])

    def test_result_delivery_corruption_refuses_update(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            def check(row, reason):
                state.write_text(json.dumps({'workflows':[row]}))
                with self.assertRaisesRegex(ValueError, reason):
                    public_runtime.busy_workflows(temporary)

            row, path = protected_fixture(directory)
            check({**row,'detail':row['detail']+' trailing'}, 'Invalid result-delivery pointer')
            check({**row,'id':'../protected'}, 'Invalid result-delivery pointer')
            check({**row,'plan':None}, 'Invalid result-delivery guard')
            raw = path.read_bytes()
            path.write_bytes(raw+b' ')
            check(row, 'fingerprint mismatch')
            path.unlink()
            check(row, 'Cannot read result-delivery generation')
            changed = json.loads(raw)
            changed['generation'] = 2
            raw = json.dumps(changed).encode()
            path.write_bytes(raw)
            check({**row,'detail':f'[result-delivery:v1:1:{sha256(raw).hexdigest()}]'}, 'Invalid result-delivery generation')

    def test_stopped_awaiting_delivery_does_not_hold_update(self):
        """T04-1 / REQ-E14C-04 AC-01: only an awaiting record whose workflow is paused or needs_input is released."""
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            sending = {'id':'sending','number':44,'status':'active','pending':{'stage':'sending'}}
            for status in ('paused', 'needs_input'):
                with self.subTest(status=status):
                    row, _ = protected_fixture(directory, status=status)
                    state.write_text(json.dumps({'workflows':[row]}))
                    self.assertEqual(public_runtime.busy_workflows(temporary), [])
                    # Other workflows are still judged as before.
                    state.write_text(json.dumps({'workflows':[row,sending]}))
                    self.assertEqual(public_runtime.busy_workflows(temporary), [44])

    def test_running_or_unknown_awaiting_delivery_holds_update(self):
        """T04-1 / REQ-E14C-04 AC-02: any other status, including none or a non-string, stays busy."""
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            for status in ('active', 'error', 'completed', '', 'stopped', 'Paused', ' paused', ABSENT, None, 3, ['paused']):
                with self.subTest(status=status):
                    row, _ = protected_fixture(directory, status=status)
                    state.write_text(json.dumps({'workflows':[row]}))
                    self.assertEqual(public_runtime.busy_workflows(temporary), [45])

    def test_captured_or_forwarding_delivery_holds_update_whatever_the_status(self):
        """T04-1 / REQ-E14C-04 AC-02: a captured result or one being forwarded is busy even when stopped."""
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            for phase in ('captured', 'forwarding'):
                for status in ('paused', 'needs_input'):
                    with self.subTest(phase=phase, status=status):
                        row, _ = protected_fixture(directory, phase=phase, status=status)
                        state.write_text(json.dumps({'workflows':[row]}))
                        self.assertEqual(public_runtime.busy_workflows(temporary), [45])

    def test_stopped_delivery_corruption_still_refuses_update(self):
        """T04-1 / REQ-E14C-04 AC-03: every existing refusal holds even when the stored workflow is stopped."""
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            def check(row, reason):
                state.write_text(json.dumps({'workflows':[row]}))
                with self.assertRaisesRegex(ValueError, reason):
                    public_runtime.busy_workflows(temporary)

            for status in ('paused', 'needs_input'):
                with self.subTest(status=status):
                    row, path = protected_fixture(directory, status=status)
                    check({**row,'detail':row['detail']+' trailing'}, 'Invalid result-delivery pointer; update refused')
                    check({**row,'id':'../protected'}, 'Invalid result-delivery pointer; update refused')
                    check({**row,'plan':None}, 'Invalid result-delivery guard; update refused')
                    raw = path.read_bytes()
                    record = json.loads(raw)
                    for key, value in (('phase','ended'), ('ended',True), ('workflowId','other')):
                        changed = json.dumps({**record, key:value}).encode()
                        path.write_bytes(changed)
                        check({**row,'detail':f'[result-delivery:v1:1:{sha256(changed).hexdigest()}]'},
                              'Invalid result-delivery generation; update refused')
                    changed = json.dumps({**record,'workflow':{**record['workflow'],'execute':{'id':'stranger'}}}).encode()
                    path.write_bytes(changed)
                    check({**row,'detail':f'[result-delivery:v1:1:{sha256(changed).hexdigest()}]'},
                          'Invalid result-delivery workflow; update refused')
                    path.write_bytes(raw+b' ')
                    check(row, 'fingerprint mismatch; update refused')
                    undecodable = b'\xff'
                    path.write_bytes(undecodable)
                    check({**row,'detail':f'[result-delivery:v1:1:{sha256(undecodable).hexdigest()}]'},
                          'Invalid result-delivery data; update refused')
                    path.unlink()
                    check(row, 'Cannot read result-delivery generation 1; update refused')

    def test_unprotected_judgement_is_unchanged_beside_a_stopped_delivery(self):
        """T04-1 / REQ-E14C-04 AC-04: active sends, follow-up review and retired families are judged as before."""
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            row, _ = protected_fixture(directory, status='paused')
            retired = {'id':'retired','number':43,'status':'active','pending':{'stage':'sending'},
                       'plan':{'id':'rollback-guard:retired:plan'}}
            sending = {'id':'sending','number':44,'status':'active','pending':{'stage':'sending'}}
            paused = {'id':'paused','number':47,'status':'paused','pending':{'stage':'sending'}}
            follow = {'id':'follow','number':46,'status':'needs_input','detail':'[후속검토:1]'}
            (directory/'follow-up').mkdir(parents=True)
            (directory/'follow-up/follow.json').write_text(json.dumps({'id':'follow','runtime':{'pending':{'stage':'sending'}}}))
            state.write_text(json.dumps({'workflows':[row,retired,sending,paused,follow]}))
            self.assertEqual(public_runtime.busy_workflows(temporary), [44,46])

    def test_reader_with_old_pointer_refuses_update_after_generation_cleanup(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            state = directory/'state.json'
            old, old_file = protected_fixture(directory)
            new, new_file = protected_fixture(directory, 2, 'captured')
            state.write_text(json.dumps({'workflows':[old]}))
            replacement = directory/'state.new'
            replacement.write_text(json.dumps({'workflows':[new]}))
            read_bytes = Path.read_bytes

            def replace_before_read(path):
                if path == old_file:
                    replacement.replace(state)
                    old_file.unlink()
                return read_bytes(path)

            with mock.patch.object(Path, 'read_bytes', replace_before_read):
                with self.assertRaisesRegex(ValueError, 'Cannot read result-delivery generation 1; update refused'):
                    public_runtime.busy_workflows(temporary)
            self.assertTrue(new_file.exists())
            self.assertEqual(public_runtime.busy_workflows(temporary), [45])

    def test_retired_parallel_family_never_blocks_or_refuses_an_update(self):
        """A contract 8·9 parallel task is kept read-only; whatever its files hold, it neither blocks nor fails an update."""
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            (directory/'parallel-v3').mkdir(parents=True)
            guard = {'id':'family','status':'needs_input','number':43,'plan':{'id':'rollback-guard:family:plan'}}
            parent = {'id':'family','status':'active','parallel':{'enabled':True,'runtimeVersion':3}}
            child = {'id':'child','parentId':'family','status':'active','pending':{'stage':'sending'}}
            sidecar = directory/'parallel-v3/family.json'
            sidecar.write_text(json.dumps({'parent':parent,'children':[child]}))
            (directory/'state.json').write_text(json.dumps({'workflows':[guard],'parallelRuntime':{'family':'anything'}}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[])
            # A missing or conflicting family file is no longer a reason to refuse either.
            sidecar.unlink()
            (directory/'parallel-v2').mkdir()
            (directory/'parallel-v2/family.json').write_text('{}')
            self.assertEqual(public_runtime.busy_workflows(temporary),[])
            # The files themselves are left exactly as they were.
            self.assertEqual((directory/'parallel-v2/family.json').read_text(),'{}')

    def test_busy_reads_active_sends_and_running_follow_up_review(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            (directory/'follow-up').mkdir(parents=True)
            sending = {'id':'one','number':41,'status':'active','pending':{'stage':'sending'}}
            sent = {'id':'two','number':42,'status':'active','pending':{'stage':'sent'}}
            compacting = {'id':'three','number':43,'status':'active','reviewer':{'compaction':'review'}}
            (directory/'state.json').write_text(json.dumps({'workflows':[sending,sent,compacting]}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[41,43])
            # A general job in a running follow-up review: the main record is a safe wait.
            waiting = {'id':'job','number':44,'status':'needs_input','pending':None,'detail':'후속 계획 검토가 진행 중입니다. [후속검토:1]','followUp':None}
            (directory/'state.json').write_text(json.dumps({'workflows':[waiting]}))
            (directory/'follow-up/job.json').write_text(json.dumps({'id':'job','runtime':{'pending':None,'followUp':{'pending':{'stage':'sent'}}}}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[])
            (directory/'follow-up/job.json').write_text(json.dumps({'id':'job','runtime':{'pending':None,'followUp':{'pending':{'stage':'sending'}}}}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[44])
            (directory/'follow-up/job.json').write_text(json.dumps({'id':'other','runtime':{}}))
            with self.assertRaisesRegex(ValueError,'Invalid follow-up state'):
                public_runtime.busy_workflows(temporary)


if __name__ == '__main__':
    unittest.main()
