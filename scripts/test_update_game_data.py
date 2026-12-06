import argparse
import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import update_game_data as updater


class LocalEnvironmentTest(unittest.TestCase):
    def test_loads_credentials_without_overriding_process_environment(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(updater.os.environ, {"RF_EMAIL": "process"}, clear=True):
            path = Path(directory) / ".env"
            path.write_text(
                "# Local game accounts\nRF_EMAIL=file\nRF_PASSWORD=' x#= ${HOME} '\n"
                "RF_CITY_SITE_ACCOUNTS='{\"RF_ALT\":[589]}'\nRF_ALT_EMAIL=alt\n",
                encoding="utf-8-sig",
            )
            updater.load_local_env(path)
            self.assertEqual(updater.os.environ["RF_EMAIL"], "process")
            self.assertEqual(updater.os.environ["RF_PASSWORD"], " x#= ${HOME} ")
            self.assertEqual(updater.os.environ["RF_ALT_EMAIL"], "alt")
            self.assertEqual(
                updater.parse_city_site_accounts(updater.os.environ["RF_CITY_SITE_ACCOUNTS"]),
                {"RF_ALT": [589]},
            )

    def test_missing_file_keeps_environment_only_workflow(self):
        with tempfile.TemporaryDirectory() as directory:
            updater.load_local_env(Path(directory) / ".env")

    def test_dry_run_uses_project_env_file_with_separate_output_root(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".env").write_text("RF_EMAIL=file-user\nRF_PASSWORD=file-password\n", encoding="utf-8")
            args = argparse.Namespace(city_sites="off", city_sites_delay=0, timeout=20, dry_run=True, output_root=root / "output")
            with (
                patch.dict(updater.os.environ, {}, clear=True),
                patch.object(updater, "PROJECT_ROOT", root),
                patch.object(updater, "parse_args", return_value=args),
                patch.object(updater, "login", return_value=("token", "id")) as login,
                patch.object(updater, "request_snapshot", AsyncMock(return_value=({"nations": []}, {"cities": []}, None))),
                patch.object(updater, "validate_snapshots"),
            ):
                self.assertEqual(updater.main(), 0)
            login.assert_called_once_with("file-user", "file-password", 20)
            self.assertFalse(args.output_root.exists())


class CitySiteAccountsTest(unittest.TestCase):
    def test_account_configuration_accepts_multiple_cities(self):
        accounts = updater.parse_city_site_accounts('{"RF_ALT": [589, 595]}')
        self.assertEqual(accounts, {"RF_ALT": [589, 595]})

    def test_account_configuration_rejects_invalid_city_ids(self):
        with self.assertRaises(updater.UpdateError):
            updater.parse_city_site_accounts('{"RF_ALT": [true]}')

    def test_supplement_keeps_primary_results_and_merges_full_payload(self):
        cities = [{"id": city_id} for city_id in (589, 595, 628, 700)]
        milan = {"sites": [], "kings": [{"rank": 1}]}
        zhongli = {"sites": [{"id": 123}], "kings": [{"rank": 2}]}
        snapshot = {"mode": "visitable", "requested": 3, "failed": [589, 628], "sites": {"595": milan}}
        secondary = {"sites": {"589": zhongli}, "failed": [700]}
        with (
            patch.dict(updater.os.environ, {"RF_ALT_EMAIL": "test", "RF_ALT_PASSWORD": "test"}),
            patch.object(updater, "login", return_value=("token", "id")) as login,
            patch.object(updater, "request_account_city_sites", AsyncMock(return_value=secondary)) as request,
        ):
            asyncio.run(updater.supplement_city_sites(snapshot, cities, {"RF_ALT": [595, 589, 700, 999]}, 20, 0))
        login.assert_called_once()
        request.assert_awaited_once_with("token", "id", 20, [cities[0], cities[3]], 0)
        self.assertEqual(snapshot["sites"], {"589": zhongli, "595": milan})
        self.assertEqual(snapshot["failed"], [628, 700])
        self.assertEqual(snapshot["requested"], 4)

    def test_next_account_can_recover_after_login_failure(self):
        cities = [{"id": 589}]
        snapshot = {"mode": "all", "requested": 1, "failed": [589], "sites": {}}
        response = {"589": {"sites": [], "kings": []}}
        credentials = {
            "RF_FIRST_EMAIL": "first", "RF_FIRST_PASSWORD": "test",
            "RF_SECOND_EMAIL": "second", "RF_SECOND_PASSWORD": "test",
        }
        accounts = {"RF_FIRST": [589], "RF_SECOND": [589]}
        with (
            patch.dict(updater.os.environ, credentials),
            patch.object(updater, "login", side_effect=[updater.UpdateError("login"), ("token", "id")]),
            patch.object(updater, "request_account_city_sites", AsyncMock(return_value={"sites": response})),
        ):
            asyncio.run(updater.supplement_city_sites(snapshot, cities, accounts, 20, 0))
        self.assertEqual(snapshot["sites"], response)
        self.assertEqual(snapshot["failed"], [])
        self.assertEqual(snapshot["requested"], 1)


if __name__ == "__main__":
    unittest.main()
