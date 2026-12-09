import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import public_runtime


class ParallelRuntimeTests(unittest.TestCase):
    def test_busy_uses_real_legacy_and_candidate_families(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            directory.mkdir()
            root = directory/'state.json'
            guard = {'id':'family','status':'needs_input','number':41,'plan':{'id':'rollback-guard:family:plan'}}
            parent = {'id':'family','status':'active','parallel':{'enabled':True}}
            child = {'id':'child','parentId':'family','status':'active','pending':{'stage':'sending'}}
            runtime = {'parent':parent,'children':[child]}
            root.write_text(json.dumps({'workflows':[guard],'parallelRuntime':{'family':runtime}}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[41])
            root.write_text(json.dumps({'workflows':[guard]}))
            sidecar = directory/'parallel-v2/family.json'
            sidecar.parent.mkdir()
            parent['parallel']['runtimeVersion'] = 2
            child['pending']['stage'] = 'sent'
            sidecar.write_text(json.dumps(runtime))
            self.assertEqual(public_runtime.busy_workflows(temporary),[])
            child['reviewer'] = {'compaction':'review'}
            sidecar.write_text(json.dumps(runtime))
            self.assertEqual(public_runtime.busy_workflows(temporary),[41])
            child['parentId'] = 'different'
            sidecar.write_text(json.dumps(runtime))
            with self.assertRaisesRegex(ValueError,'Invalid parallel child'):
                public_runtime.busy_workflows(temporary)

    def test_busy_reads_isolated_family_and_running_follow_up_review(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict('os.environ', {'PASEO_HOME': temporary}):
            directory = Path(temporary)/'role-workflow'
            (directory/'parallel-v3').mkdir(parents=True)
            (directory/'follow-up').mkdir()
            guard = {'id':'family','status':'needs_input','number':43,'plan':{'id':'rollback-guard:family:plan'}}
            parent = {'id':'family','status':'active','parallel':{'enabled':True,'runtimeVersion':3}}
            child = {'id':'child','parentId':'family','status':'active','pending':{'stage':'sent'}}
            runtime = {'parent':parent,'children':[child]}
            (directory/'state.json').write_text(json.dumps({'workflows':[guard]}))
            sidecar = directory/'parallel-v3/family.json'
            sidecar.write_text(json.dumps(runtime))
            self.assertEqual(public_runtime.busy_workflows(temporary),[])
            child['pending']['stage'] = 'sending'
            sidecar.write_text(json.dumps(runtime))
            self.assertEqual(public_runtime.busy_workflows(temporary),[43])
            # A copy of the same family in an earlier layout is a conflict, never silently preferred.
            (directory/'parallel-v2').mkdir()
            (directory/'parallel-v2/family.json').write_text(json.dumps(runtime))
            with self.assertRaisesRegex(ValueError,'Conflicting parallel formats'):
                public_runtime.busy_workflows(temporary)
            (directory/'parallel-v2/family.json').unlink()
            parent['parallel']['runtimeVersion'] = 2
            sidecar.write_text(json.dumps(runtime))
            with self.assertRaisesRegex(ValueError,'Invalid parallel family owner'):
                public_runtime.busy_workflows(temporary)
            # A general job in a running follow-up review: the main record is a safe wait.
            sidecar.unlink()
            waiting = {'id':'job','number':44,'status':'needs_input','pending':None,'detail':'후속 계획 검토가 진행 중입니다. [후속검토:1]','followUp':None}
            (directory/'state.json').write_text(json.dumps({'workflows':[waiting]}))
            (directory/'follow-up/job.json').write_text(json.dumps({'id':'job','runtime':{'pending':None,'followUp':{'pending':{'stage':'sent'}}}}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[])
            (directory/'follow-up/job.json').write_text(json.dumps({'id':'job','runtime':{'pending':None,'followUp':{'pending':{'stage':'sending'}}}}))
            self.assertEqual(public_runtime.busy_workflows(temporary),[44])
            (directory/'follow-up/job.json').write_text(json.dumps({'id':'other','runtime':{}}))
            with self.assertRaisesRegex(ValueError,'Invalid follow-up state'):
                public_runtime.busy_workflows(temporary)
