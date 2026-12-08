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
