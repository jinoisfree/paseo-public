import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import public_runtime


class BusyWorkflowsTests(unittest.TestCase):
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
