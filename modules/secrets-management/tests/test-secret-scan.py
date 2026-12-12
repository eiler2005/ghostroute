"""Binary assets are not text; text findings must remain enforced."""
from pathlib import Path
import runpy
import tempfile
import unittest

SCANNER = Path(__file__).resolve().parents[1] / 'bin/secret-scan'


class ScanBoundaryTests(unittest.TestCase):
    def test_icns_is_excluded_while_same_literal_in_text_is_rejected(self):
        scanner = runpy.run_path(str(SCANNER))
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            literal = "fixture-only-marker"
            (root/'art.icns').write_bytes(b'icns\x00' + literal.encode())
            (root/'note.md').write_text(literal)
            scope = scanner['candidate_files'].__globals__
            scope['ROOT'] = root
            scope['SENSITIVE_LITERALS'] = {literal}
            scope['git_output'] = lambda *args: ['art.icns', 'note.md']
            self.assertEqual(scanner['candidate_files'](), [root/'note.md'])
            findings = scanner['scan_file'](root/'note.md')
            self.assertTrue(findings)
            self.assertNotIn(literal, str(findings))

    def test_operator_list_is_optional_and_private(self):
        load = runpy.run_path(str(SCANNER))['private_literals']
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.assertEqual(load(root), set())
            path = root/'secrets/private-scan-literals.txt'
            path.parent.mkdir()
            path.write_text('fixture-only-marker\n\n')
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                load(root)
            path.chmod(0o600)
            self.assertEqual(load(root), {'fixture-only-marker'})
            original = path.rename(root/'other')
            path.symlink_to(original)
            with self.assertRaises(ValueError):
                load(root)

    def test_documentation_exceptions_are_limited_to_the_example_subnets(self):
        check = runpy.run_path(str(SCANNER))['is_public_ip']
        for net in ('192.0.2', '198.51.100', '203.0.113'):
            self.assertFalse(check(net + '.1'))
            self.assertTrue(check(net.rsplit('.', 1)[0] + '.42.1'))

    def test_key_marker_recognizes_common_formats(self):
        pattern = runpy.run_path(str(SCANNER))['KEY_RE']
        for prefix in ('OPENSSH ', 'RSA ', 'EC ', 'ENCRYPTED ', ''):
            self.assertTrue(pattern.search('BEGIN ' + prefix + 'PRIVATE KEY'))


if __name__ == '__main__':
    unittest.main()
