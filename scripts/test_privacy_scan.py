import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('privacy',Path(__file__).with_name('privacy_scan.py'))
privacy=importlib.util.module_from_spec(spec);spec.loader.exec_module(privacy)


class PrivacyTests(unittest.TestCase):
    def test_reserved_examples_are_listed_and_other_emails_are_blocked(self):
        issues,allowed=privacy.scan('fixture@example.invalid')
        self.assertEqual(issues,[]);self.assertEqual(allowed[0]['kind'],'reserved-example-email')
        issues,_=privacy.scan('person@'+'service.'+'test')
        self.assertEqual(issues[0]['kind'],'email')

    def test_private_paths_network_and_key_shapes_are_blocked(self):
        values=[('/'+'Users'+'/fixture','personal-path'),('100.'+'70.1.2','ip-address'),
                ('192.'+'168.1.2','ip-address'),('sk-'+'a'*32,'credential-pattern'),
                ('xoxc-'+'a'*20,'credential-pattern'),('Expo'+'PushToken['+'fixture-value'+']','credential-pattern')]
        for value,kind in values:
            issues,_=privacy.scan(value)
            self.assertTrue(any(issue['kind']==kind for issue in issues))

    def test_loopback_is_allowed_but_hostnames_and_local_deny_values_are_blocked(self):
        issues,allowed=privacy.scan('127.0.0.1')
        self.assertEqual(issues,[]);self.assertEqual(allowed[0]['kind'],'loopback-or-bind-address')
        issues,_=privacy.scan('fixture'+'.local')
        self.assertEqual(issues[0]['kind'],'local-hostname')
        issues,_=privacy.scan('sample-private-identifier',['sample-private-identifier'])
        self.assertEqual(issues[0]['kind'],'private-deny-list')

    def test_service_labels_require_the_exact_public_namespace(self):
        for label in ['com.'+'fixture.private-daemon', 'ai.'+'fixture.daemon', 'io.github.'+'fixture.daemon',
                      'io.github.jinoisfree.paseo-public'+'-other.daemon']:
            issues,_=privacy.scan(label)
            self.assertTrue(any(i['kind']=='private-service-label' for i in issues))
        issues,allowed=privacy.scan('io.github.jinoisfree.paseo-public.auto-update')
        self.assertEqual(issues,[])
        self.assertEqual(allowed[0]['kind'],'public-service-label')
        self.assertEqual(privacy.scan('7.0.0-dev.20260423.1')[0],[])
        # A private deny entry still wins over the public label allow list.
        issues,_=privacy.scan('io.github.jinoisfree.paseo-public.auto-update',['auto-update'])
        self.assertEqual(issues[0]['kind'],'private-deny-list')

    def test_only_names_starting_with_the_apple_namespace_are_public(self):
        for line in ['com.apple.windowserver.active','(global-name "com.apple.pasteboard.1")']:
            issues,allowed=privacy.scan(line)
            self.assertEqual(issues,[],line)
            self.assertEqual([entry['kind'] for entry in allowed],['apple-service-label'])
        for label in ['com.'+'apple-x.y','com.'+'applefoo.bar','com.'+'fixture.apple.daemon',
                      'fixture.'+'com.'+'apple.daemon','fixture-'+'com.'+'apple.daemon','net.'+'com.'+'apple.daemon']:
            issues,allowed=privacy.scan(label)
            self.assertEqual([entry['kind'] for entry in issues],['private-service-label'],label)
            self.assertEqual(allowed,[])
        # A public name does not hide a private one on the same line, and the deny entry still wins.
        issues,_=privacy.scan('com.apple.tccd.system '+'com.'+'fixture.daemon')
        self.assertEqual([entry['kind'] for entry in issues],['private-service-label'])
        issues,_=privacy.scan('com.apple.fixture-private',['fixture-private'])
        self.assertEqual(issues[0]['kind'],'private-deny-list')

if __name__=='__main__':unittest.main()
