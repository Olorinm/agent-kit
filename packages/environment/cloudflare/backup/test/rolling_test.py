import importlib.util
import pathlib
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

script = pathlib.Path(__file__).resolve().parents[1] / 'scripts' / 'server-backup.py'
spec = importlib.util.spec_from_file_location('server_backup', script)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class ArchiveTest(unittest.TestCase):
    def test_consistent_state_and_rotation(self):
        with tempfile.TemporaryDirectory() as temp:
            stage = pathlib.Path(temp)
            root = stage / 'state'
            root.mkdir()
            config = {'source': 'router', 'paths': [str(root)], 'recipient': 'test'}
            file = root / 'file'
            file.write_bytes(b'one')
            db = root / 'work.sqlite'
            with sqlite3.connect(db) as conn:
                conn.execute('CREATE TABLE data(id INTEGER PRIMARY KEY)')
                conn.commit()
                def digest():
                    # Each real export gets a new staging directory. Reusing a target
                    # increments SQLite's change counter even for an identical source.
                    with tempfile.TemporaryDirectory(dir=stage) as output:
                        copies = backup.consistent_databases([root], pathlib.Path(output))
                        return backup.content_digest(config, [root], copies)

                initial = digest()
                file.touch()
                self.assertEqual(initial, digest())
                with patch.object(backup.subprocess, 'Popen', side_effect=AssertionError('unchanged archive encrypted')):
                    self.assertEqual(initial, backup.write_archive(config, [root], stage, stage / 'no.age', None, initial))
                file.write_bytes(b'two')
                self.assertNotEqual(initial, digest())
                file.write_bytes(b'one')
                self.assertEqual(initial, digest())
                conn.execute('INSERT INTO data DEFAULT VALUES')
                conn.commit()
                self.assertNotEqual(initial, digest())
                self.assertFalse((stage / 'no.age').exists())
            conn.close()


if __name__ == '__main__':
    unittest.main()
