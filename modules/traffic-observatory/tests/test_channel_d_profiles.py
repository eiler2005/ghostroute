import importlib.util
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('channel_d_profiles', Path(__file__).resolve().parents[1] / 'lib/channel_d_profiles.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ProfileMapTests(unittest.TestCase):
    def test_map_publication_keeps_slots_and_recovers_from_an_interrupted_write(self):
        source = Path(__file__).resolve().parents[1]
        script = source / 'router/update-channel-d-profiles.py'
        with tempfile.TemporaryDirectory() as d, patch.object(sys, 'path', [str(source / 'lib'), *sys.path]):
            target, users = Path(d) / 'map.json', Path(d) / 'inventory.json'
            def publish(rows):
                users.write_text(json.dumps(rows))
                with patch.object(sys, 'argv', [str(script), str(target), str(users)]):
                    runpy.run_path(str(script), run_name='__main__')
            first = {'username': 'fixture-a', 'name': 'First'}
            additions = [{'username': 'fixture-b', 'name': 'Second'}, first]
            publish([first])
            original = target.read_bytes()
            with patch('os.replace', side_effect=OSError('interrupted')), self.assertRaises(OSError):
                publish(additions)
            self.assertEqual(target.read_bytes(), original)
            self.assertFalse(list(Path(d).glob('.channel-d-map-*')))
            publish(additions)
            data = json.loads(target.read_text())
            self.assertEqual(data['fixture-a']['client_key'], 'D-01')
            self.assertEqual(data['fixture-b']['client_key'], 'D-02')
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_reorder_and_add_keep_original_slots(self):
        first = module.merge_profiles({}, [{'username': 'a', 'name': 'A'}, {'username': 'b', 'name': 'B'}])
        updated = module.merge_profiles(first, [{'username': 'b', 'name': 'B updated'}, {'username': 'a', 'name': 'A'}, {'username': 'c', 'name': 'C'}])
        self.assertEqual(updated['a']['client_key'], 'D-01')
        self.assertEqual(updated['b'], {'client_key': 'D-02', 'client_label': 'B updated'})
        self.assertEqual(updated['c']['client_key'], 'D-03')
        self.assertEqual(module.merge_profiles(updated, [{'username': 'c', 'name': 'C'}]), updated)

    def test_duplicate_slots_and_credentials_rejected(self):
        with self.assertRaises(ValueError):
            module.merge_profiles({}, [{'username': 'a', 'name': 'A'}, {'username': 'a', 'name': 'B'}])
        with self.assertRaises(ValueError):
            module.merge_profiles({'a': {'client_key': 'D-01'}, 'b': {'client_key': 'D-01'}}, [])


if __name__ == '__main__':
    unittest.main()
