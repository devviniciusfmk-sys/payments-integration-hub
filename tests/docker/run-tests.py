#!/usr/bin/env python3
"""Run launchers against fake Docker and fake app entry points."""
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest

SOURCE = Path(__file__).resolve().parents[2]
SHA = "a" * 40


class Lifecycle(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="hub-cycle-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.checkout = self.root / "checkout"
        self.scratch = self.root / "scratch"
        self.scratch.mkdir()
        bin_path = self.root / "bin"
        bin_path.mkdir()
        for relative in (
            "scripts/compose-run.mjs", "scripts/docker-run.mjs", "scripts/start-local.sh",
            "scripts/demo-mongo-socket.ts",
            "scripts/chaos/run-exercise.mjs", "scripts/chaos/preflight.ts",
            "scripts/chaos/interrupt-worker.ts", "package.json", "scripts/chaos/run.sh", ".env.example", "docker-compose.chaos.yml", "docker-compose.local.yml",
        ):
            destination = self.checkout / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(SOURCE / relative, destination)
        (bin_path / "docker").symlink_to(Path(__file__).with_name("fake-docker.py").resolve())
        git = bin_path / "git"
        git.write_text(f"""#!/bin/sh
case "$1" in
  rev-parse) printf '%s\\n' '{SHA}' ;;
  status) [ -z "$SIM_DIRTY" ] || printf '%s\\n' ' M package.json' ;;
  *) exit 1 ;;
esac
""")
        git.chmod(0o755)
        self.authored_exercise = (self.checkout / "scripts/chaos/run-exercise.mjs").read_text()
        (self.checkout / "scripts/chaos/run-exercise.mjs").write_text("""
import { spawn } from "node:child_process";
export { chaosFixtures } from "./fixtures-for-test.mjs";
export async function runExercise(_cycle, runId, _sha, signal) {
  const [program, ...args] = JSON.parse(process.env.SIM_WORKLOAD);
  const child = spawn(program, args, {
    env: { ...process.env, CHAOS_RUN_ID: runId, COMPOSE_PROJECT_NAME: "hubchaos-" + runId,
      DOCKER_HOST: "unix:///simulated.sock" },
    stdio: "inherit",
  });
  signal.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code) throw new Error("simulated workload failed: " + code);
  return { directory: "simulated", summary: {} };
}
""")
        (self.checkout / "scripts/chaos/fixtures-for-test.mjs").write_text(self.authored_exercise)
        self.env = {
            **os.environ,
            "PATH": f"{bin_path}:{os.environ['PATH']}",
            "TMPDIR": str(self.scratch),
            "SIM_STATE": str(self.root),
            "DOCKER_HOST": "tcp://ignored.example:2375",
            "DOCKER_CONTEXT": "simulated",
            "COMPOSE_FILE": "/simulated/other.yml",
            "COMPOSE_PROJECT_NAME": "previous-project",
            "HUB_MONGO_SOCKET_DIR": str(self.root / "foreign-socket"),
        }
        (self.checkout / "node_modules").symlink_to(SOURCE / "node_modules", target_is_directory=True)
        (self.checkout / "scripts/fixtures.ts").write_text("""
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("fixtures/secrets", { recursive: true });
writeFileSync(".env.test.local", "");
writeFileSync("fixtures/auth.local.json", "{}");
writeFileSync("fixtures/secrets/local-token", "synthetic-placeholder");
""")
        (self.checkout / "src/db").mkdir(parents=True)
        (self.checkout / "src/worker").mkdir()
        (self.checkout / "src/db/migrate.ts").write_text(r"""
if (!/^mongodb:\/\/%2Ftmp%2Fhub-mongo\.[a-zA-Z0-9]{6}%2Fmongodb-27017\.sock\/\?replicaSet=rs0&directConnection=true$/.test(process.env.MONGODB_URI)) process.exit(17);
console.log("simulated migration");
""")
        program = """
import { writeFileSync } from "node:fs";
process.send?.("hub-ready");
console.log(`started ${import.meta.filename}`);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    writeFileSync(`${import.meta.filename}.stopped`, signal);
    process.exit(0);
  });
}
setInterval(() => {}, 100);
"""
        for entry in ("src/main.ts", "src/worker/main.ts"):
            (self.checkout / entry).write_text(program)
        self.foreign = {
            "container": [{"Id": "b" * 64, "Name": "/older-container", "Config": {"Labels": {}}}],
            "network": [{"Id": "c" * 64, "Name": "older-network", "Labels": {}}],
            "volume": [{"Name": "persistent-data", "Labels": {}}],
        }
        (self.root / "state.json").write_text(json.dumps(self.foreign))
        self.settings()

    def settings(self, **values):
        (self.root / "settings.json").write_text(json.dumps(values))

    def state(self):
        return json.loads((self.root / "state.json").read_text())

    def calls(self):
        calls = self.root / "calls.jsonl"
        return [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []

    def invoke(self, mode="chaos", *command, sig=None, trigger=None, actual=False):
        args = ["bash", str(self.checkout / ("scripts/chaos/run.sh" if mode == "chaos" else "scripts/start-local.sh"))]
        if actual:
            (self.checkout / "scripts/chaos/run-exercise.mjs").write_text(self.authored_exercise)
            args = ["npm", "run", "chaos", "--silent"]
        env = {**self.env, "SIM_WORKLOAD": json.dumps(command or ["true"])}

        capture = self.root / "output.log"
        with capture.open("wb") as output:
            proc = subprocess.Popen(args, cwd=self.checkout, env=env, stdout=output, stderr=subprocess.STDOUT)
            try:
                if sig:
                    deadline = time.monotonic() + 12
                    while not trigger(capture.read_text()):
                        self.assertIsNone(proc.poll(), capture.read_text())
                        self.assertLess(time.monotonic(), deadline, capture.read_text())
                        time.sleep(0.02)
                    proc.send_signal(sig)
                code = proc.wait(timeout=45)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)
        return code, capture.read_text()

    def test_chaos_success_and_repeat(self):
        command = ("bash", "-c", 'test "$COMPOSE_PROJECT_NAME" = "hubchaos-$CHAOS_RUN_ID" && test "$DOCKER_HOST" = "unix:///simulated.sock"')
        for _ in range(2):
            self.assertEqual(self.invoke("chaos", *command)[0], 0)
            self.assertEqual(self.state(), self.foreign)
        launches = [call[1] for call in self.calls() if call[0] == "up"]
        self.assertEqual(len(set(launches)), 2)
        self.assertEqual(len([call for call in self.calls() if call[0] == "remove"]), 16)

    def test_chaos_refuses_dirty_checkout_before_docker(self):
        self.env["SIM_DIRTY"] = "1"
        code, log = self.invoke(actual=True)
        self.assertEqual(code, 1, log)
        self.assertIn("clean Git checkout is required", log)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.state(), self.foreign)

    def test_autonomous_chaos_recovers_and_verifies_collected_evidence(self):
        self.settings(retry_429=True, no_network_while_stopped=True)
        code, log = self.invoke(actual=True)
        self.assertEqual(code, 0, log)
        directory = Path(next(line.split(": ", 1)[1] for line in log.splitlines()
                              if line.startswith("Private chaos evidence: ")))
        report = json.loads((directory / "report.json").read_text())
        observations = json.loads((directory / "observations.json").read_text())
        summary = json.loads((directory / "summary.json").read_text())
        self.assertEqual(summary, {"events": 1000, "deliveries": 1000, "repeatedReceipts": 0,
                                   "payments": 250, "capturedMinor": "400000"})
        self.assertEqual(len(report["receipts"]), 1000)
        print("Autonomous simulation:", json.dumps(summary, sort_keys=True), flush=True)
        self.assertEqual(observations["sha"], SHA)
        self.assertEqual(report["runId"], observations["runId"])
        calls = [call for call in self.calls() if call[0] in (
            "seed", "emit", "progress", "kill", "start", "probe", "receipts", "verify", "retry-429",
        )]
        self.assertEqual([call[:2] for call in calls], [
            ["seed", "api"], ["emit", "0"], ["retry-429", "0"], ["progress", "0"],
            ["kill", "worker"], ["emit", "100"], ["start", "worker"], ["progress", "100"],
            ["kill", "mongo"], ["probe", "200"], ["start", "mongo"], ["emit", "200"],
            ["progress", "0"], ["receipts", "127.0.0.1"], ["verify", "api"],
        ])
        for service, key in (("worker", "workerExit"), ("mongo", "mongoUnavailable")):
            [[_, _, stopped], [_, _, started]] = [call for call in calls if
                                                   call[0] in ("kill", "start") and call[1] == service]
            self.assertEqual(stopped, started)
            self.assertEqual(observations[key]["targetId"], stopped)
            self.assertLess(observations[key]["unavailableAt"], observations[key]["healthyAt"])
        self.assertEqual(self.state(), self.foreign)

    def test_autonomous_chaos_rejects_missing_recovery_and_evidence(self):
        cases = (
            ("no_worker_interruption", "worker interruption was not observed"),
            ("no_mongo_interruption", "mongo interruption was not observed"),
            ("no_worker_return", "worker did not return"),
            ("no_mongo_return", "mongo did not return"),
            ("receipt_overflow", "HTTP 507"),
            ("collection_fail", "simulated collection failure"),
            ("missing_receipt", "mismatched receipts"),
            ("wrong_total", "incorrect payment total"),
        )
        for setting, expected in cases:
            with self.subTest(setting=setting):
                self.settings(**{setting: True})
                code, log = self.invoke(actual=True)
                self.assertEqual(code, 1, log)
                self.assertIn(expected, log)
                self.assertNotIn("Private chaos evidence:", log)
                self.assertEqual(self.state(), self.foreign)

    def test_autonomous_chaos_preserves_replacement_before_recovery(self):
        self.settings(replace_mongo=True)
        code, log = self.invoke(actual=True)
        self.assertEqual(code, 1, log)
        self.assertIn("Cleanup incomplete", log)
        self.assertFalse(any(call[:2] == ["start", "mongo"] for call in self.calls()))
        state = self.state()
        self.assertEqual(state["container"].pop()["Id"], "e" * 64)
        self.assertEqual(state, self.foreign)

    def test_rejects_all_collision_types(self):
        for kind in ("container", "network", "volume", "project"):
            with self.subTest(kind=kind):
                (self.root / "state.json").write_text(json.dumps(self.foreign))
                self.settings(collision=kind)
                code, log = self.invoke()
                self.assertEqual(code, 1, log)
                self.assertIn("collides", log)
                self.assertEqual(self.calls(), [])
                self.assertEqual(sum(map(len, self.state().values())), 4)

    def test_refuses_external_volume_and_remote_socket(self):
        for settings in ({"external": True}, {"socket": "tcp://simulated:2375"}):
            self.settings(**settings)
            code, log = self.invoke()
            self.assertEqual(code, 1, log)
            self.assertEqual(self.calls(), [])
            self.assertEqual(self.state(), self.foreign)

    def test_partial_start_fails_and_cleans_each_created_kind(self):
        for kind in ("network", "volume", "container"):
            with self.subTest(kind=kind):
                self.settings(up_fail=kind)
                self.assertEqual(self.invoke()[0], 1)
                self.assertEqual(self.state(), self.foreign)

    def test_signal_during_start_waits_for_compose_before_cleanup(self):
        self.settings(slow_up=True)
        code, log = self.invoke(sig=signal.SIGTERM, trigger=lambda _: (self.root / "up-in-progress").exists())
        self.assertEqual(code, 143, log)
        calls = self.calls()
        self.assertEqual(calls[1][0], "up-complete")
        self.assertTrue(all(call[0] == "remove" for call in calls[2:]))
        self.assertEqual(self.state(), self.foreign)

    def test_hangup_during_partial_chaos_start_waits_for_cleanup(self):
        self.settings(slow_up=True, late_foreign=True)
        code, log = self.invoke(
            sig=signal.SIGHUP,
            trigger=lambda _: (self.root / "up-in-progress").exists(),
        )
        self.assertEqual(code, 129, log)
        started, completed, *removals = self.calls()
        self.assertEqual(completed, ["up-complete", started[1]])
        self.assertEqual(len(removals), 8)
        self.assertTrue(all(call[0] == "remove" for call in removals))
        after = self.state()
        self.assertEqual(after["container"].pop()["Name"], "/third-party-new-1")
        self.assertEqual(after, self.foreign)

    def test_demo_interrupt_stops_both_apps_and_cleans_credentials(self):
        code, log = self.invoke("local", sig=signal.SIGINT, trigger=lambda out: out.count("started ") == 2 and "Demo command:" in out)
        self.assertEqual(code, 130, log)
        self.assertIn("Demo command: npm run demo", log)
        self.assertFalse((self.checkout / ".hub-demo-session.json").exists())
        for entry in ("src/main.ts", "src/worker/main.ts"):
            self.assertEqual((self.checkout / f"{entry}.stopped").read_text(), "SIGINT")
        self.assertEqual(self.state(), self.foreign)
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_demo_hangup_stops_both_apps_and_cleans_resources(self):
        code, log = self.invoke(
            "local", sig=signal.SIGHUP, trigger=lambda out: out.count("started ") == 2,
        )
        self.assertEqual(code, 129, log)
        for entry in ("src/main.ts", "src/worker/main.ts"):
            self.assertEqual((self.checkout / f"{entry}.stopped").read_text(), "SIGTERM")
        [directory] = self.socket_directories()
        self.assertFalse(directory.exists())
        self.assertEqual(list(self.scratch.iterdir()), [])
        self.assertEqual(self.state(), self.foreign)

    def test_chaos_hangup_stops_workload_and_cleans_resources(self):
        program = """
import signal
import sys

def stop(received, frame):
    print("workload stopped by " + signal.Signals(received).name, flush=True)
    sys.exit(0)

signal.signal(signal.SIGTERM, stop)
print("workload ready", flush=True)
signal.pause()
"""
        code, log = self.invoke(
            "chaos", sys.executable, "-c", program,
            sig=signal.SIGHUP, trigger=lambda out: "workload ready" in out,
        )
        self.assertEqual(code, 129, log)
        self.assertIn("workload stopped by SIGTERM", log)
        self.assertEqual(self.state(), self.foreign)

    def socket_directories(self):
        return [Path(call[1]) for call in self.calls() if call[0] == "socket-directory"]

    def test_uses_short_socket_and_preserves_preexisting_directory(self):
        previous = Path(self.env["HUB_MONGO_SOCKET_DIR"])
        previous.mkdir(mode=0o700)
        sentinel = previous / "mongodb-27017.sock"
        sentinel.write_text("preexisting")
        long_scratch = self.scratch / ("l" * 120)
        long_scratch.mkdir()
        self.env["TMPDIR"] = str(long_scratch)
        code, log = self.invoke("local", sig=signal.SIGTERM, trigger=lambda out: out.count("started ") == 2)
        self.assertEqual(code, 143, log)
        [directory] = self.socket_directories()
        self.assertEqual(directory.parent, Path("/tmp"))
        self.assertFalse(directory.exists())
        self.assertEqual(sentinel.read_text(), "preexisting")
        self.assertEqual(list(long_scratch.iterdir()), [])
        self.assertEqual(self.state(), self.foreign)

    def test_rejects_long_unix_socket_path(self):
        module = (self.checkout / "scripts/demo-mongo-socket.ts").as_uri()
        result = subprocess.run(
            ["node", "--input-type=module", "-e",
             f'import {{checkUnixSocketLength}} from "{module}"; checkUnixSocketLength("/" + "é".repeat(44));'],
            capture_output=True, text=True, env=self.env, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exceeds the 88-byte demo limit", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_denied_socket_is_never_used_for_migration(self):
        self.settings(denied_socket=True)
        code, log = self.invoke("local")
        self.assertEqual(code, 1, log)
        self.assertIn("mode 0700", log)
        self.assertNotIn("simulated migration", log)
        [directory] = self.socket_directories()
        self.assertFalse(directory.exists())
        self.assertEqual(self.state(), self.foreign)

    def test_refuses_root_identity_before_docker(self):
        loaded = self.root / "root-identity.mjs"
        loaded.write_text("process.geteuid = () => 0;")
        self.env["NODE_OPTIONS"] = f"--import={loaded.as_uri()}"
        code, log = self.invoke("local")
        self.assertEqual(code, 1, log)
        self.assertIn("requires a non-root Linux UID and GID", log)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.state(), self.foreign)

    def test_refuses_unisolated_demo_overlay(self):
        self.settings(unsafe_overlay=True)
        code, log = self.invoke("local")
        self.assertEqual(code, 1, log)
        self.assertIn("without publishing ports", log)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.state(), self.foreign)

    def test_partial_demo_start_preserves_previous_resources(self):
        self.settings(up_fail="container")
        code, log = self.invoke("local")
        self.assertNotEqual(code, 0, log)
        self.assertNotIn("simulated migration", log)
        [directory] = self.socket_directories()
        self.assertFalse(directory.exists())
        self.assertEqual(self.state(), self.foreign)

    def test_demo_migration_failure_cleans_credentials(self):
        (self.checkout / "src/db/migrate.ts").write_text("process.exit(23);")
        code, log = self.invoke("local")
        self.assertEqual(code, 23, log)
        self.assertNotIn("started ", log)
        self.assertEqual(self.state(), self.foreign)
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_worker_exit_stops_api_and_cleans_demo(self):
        (self.checkout / "src/worker/main.ts").write_text("setTimeout(() => process.exit(24), 250);")
        code, log = self.invoke("local")
        self.assertEqual(code, 24, log)
        self.assertEqual((self.checkout / "src/main.ts.stopped").read_text(), "SIGTERM")
        self.assertEqual(self.state(), self.foreign)
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_preserves_replacement_socket_with_same_owner_and_mode(self):
        def replace_socket(log):
            if log.count("started ") != 2:
                return False
            [directory] = self.socket_directories()
            path = directory / "mongodb-27017.sock"
            old = directory / "old.sock"
            path.rename(old)
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind(str(path))
            path.chmod(0o700)
            self.assertNotEqual(path.stat().st_ino, old.stat().st_ino)
            self.addCleanup(directory.rmdir)
            self.addCleanup(old.unlink)
            self.addCleanup(path.unlink)
            return True

        code, log = self.invoke("local", sig=signal.SIGINT, trigger=replace_socket)
        self.assertEqual(code, 130, log)
        self.assertIn("identity could not be verified", log)
        [directory] = self.socket_directories()
        self.assertTrue((directory / "mongodb-27017.sock").is_socket())
        self.assertTrue((directory / "old.sock").is_socket())
        self.assertEqual(self.state(), self.foreign)

    def test_preserves_socket_when_start_fails_before_identity_is_observed(self):
        self.settings(up_fail="container", unobserved_socket=True)
        code, log = self.invoke("local")
        self.assertEqual(code, 1, log)
        self.assertIn("identity could not be verified", log)
        [directory] = self.socket_directories()
        path = directory / "mongodb-27017.sock"
        self.assertTrue(path.is_socket())
        self.addCleanup(directory.rmdir)
        self.addCleanup(path.unlink)
        self.assertEqual(self.state(), self.foreign)

    def test_workload_failure_preserves_exit_code_and_late_foreign_resource(self):
        self.settings(late_foreign=True)
        code, log = self.invoke("chaos", "bash", "-c", "exit 21")
        self.assertEqual(code, 1, log)
        self.assertIn("simulated workload failed: 21", log)
        after = self.state()
        self.assertEqual(after["container"].pop()["Name"], "/third-party-new-1")
        self.assertEqual(after, self.foreign)

    def test_mismatched_ownership_is_preserved_and_reported(self):
        self.settings(wrong_project=True)
        code, log = self.invoke()
        self.assertEqual(code, 1, log)
        self.assertIn("Cleanup incomplete", log)
        after = self.state()
        self.assertEqual(after["container"].pop()["Name"], "/third-party-new-1")
        self.assertEqual(after, self.foreign)

    def test_does_not_clean_without_labels_and_fresh_creation(self):
        for key in ("missing_owner", "wrong_sha", "old_creation", "missing_creation"):
            with self.subTest(key=key):
                (self.root / "state.json").write_text(json.dumps(self.foreign))
                self.settings(**{key: True})
                code, log = self.invoke()
                self.assertEqual(code, 1, log)
                self.assertIn("Cleanup incomplete", log)
                after = self.state()
                self.assertTrue(after["volume"].pop()["Name"].endswith("_mongo-data"))
                self.assertEqual(after, self.foreign)

    def test_cleanup_failure_continues_to_next_resource_type(self):
        self.settings(rm_fail="network")
        code, log = self.invoke()
        self.assertEqual(code, 1, log)
        self.assertIn("Cleanup incomplete", log)
        after = self.state()
        self.assertEqual(after["container"], self.foreign["container"])
        self.assertEqual(after["volume"], self.foreign["volume"])
        self.assertEqual(len(after["network"]), 2)

    def test_preserves_replacements_with_matching_compose_labels(self):
        program = """
import json
import os
from pathlib import Path
import sys

state_file = Path(os.environ["SIM_STATE"]) / "state.json"
state = json.loads(state_file.read_text())
kind, field, value = sys.argv[1:]
state[kind][-1][field] = value
state[kind][-1]["replacement"] = True
state_file.write_text(json.dumps(state))
"""
        replacements = (
            ("container", "Id", "9" * 64),
            ("network", "Id", "9" * 64),
            ("volume", "CreatedAt", "2026-01-01T00:03:00Z"),
        )
        for kind, field, value in replacements:
            with self.subTest(kind=kind):
                (self.root / "state.json").write_text(json.dumps(self.foreign))
                code, log = self.invoke("chaos", sys.executable, "-c", program, kind, field, value)
                self.assertEqual(code, 1, log)
                self.assertIn("Cleanup incomplete", log)
                after = self.state()
                replacement = after[kind].pop()
                self.assertTrue(replacement["replacement"])
                self.assertEqual(replacement[field], value)
                self.assertEqual(after, self.foreign)
                self.assertNotIn(["remove", kind, replacement["Name"]], self.calls())

    def test_demo_preserves_replacement_and_cleans_private_files(self):
        def replace_mongo(log):
            if log.count("started ") != 2:
                return False
            state = self.state()
            state["container"][-1]["Id"] = "9" * 64
            state["container"][-1]["replacement"] = True
            (self.root / "state.json").write_text(json.dumps(state))
            return True

        code, log = self.invoke("local", sig=signal.SIGHUP, trigger=replace_mongo)
        self.assertEqual(code, 129, log)
        self.assertIn("Cleanup incomplete", log)
        after = self.state()
        self.assertTrue(after["container"].pop()["replacement"])
        self.assertEqual(after, self.foreign)
        [directory] = self.socket_directories()
        self.assertFalse(directory.exists())
        self.assertEqual(list(self.scratch.iterdir()), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
