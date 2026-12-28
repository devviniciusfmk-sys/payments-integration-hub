#!/usr/bin/env python3
"""A small Docker CLI simulator. It never invokes Docker."""
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

root = Path(os.environ["SIM_STATE"])
state_file = root / "state.json"
settings = json.loads((root / "settings.json").read_text())
state = json.loads(state_file.read_text())
CREATED = "2026-01-01T00:00:00Z"
args = sys.argv[1:]


def save():
    state_file.write_text(json.dumps(state))


def record(*values):
    with (root / "calls.jsonl").open("a") as log:
        log.write(json.dumps(values) + "\n")


def resource(kind, project, key, labels=None):
    name = f"{project}-{key}-1" if kind == "container" else f"{project}_{key}"
    role = {"container": "service", "network": "network", "volume": "volume"}[kind]
    labels = {
        "com.docker.compose.project": project,
        f"com.docker.compose.{role}": key,
        **(labels or {}),
    }
    item = {"Name": name, "Labels": labels, "CreatedAt": CREATED}
    if kind != "volume":
        item["Id"] = f"{len(state[kind]) + 1:064x}"
    if kind == "container":
        item["Config"] = {"Labels": item.pop("Labels")}
        item["Name"] = f"/{name}"
    return item


def mounts_for(key, project, config):
    if key == "mongo":
        volumes = [
            {"Type": "volume", "Name": volume["Name"], "Source": volume["Mountpoint"],
             "RW": True, "Destination": dest}
            for role, dest in (("mongo-data", "/data/db"), ("mongo-config", "/data/configdb"))
            for volume in state["volume"] if volume["Name"] == f"{project}_{role}"
        ]
        path = config["services"][key]["volumes"][0]["source"]
        return [*volumes, {"Type": "bind", "Source": path, "Destination": "/healthcheck.js", "RW": False}]
    return [
        {"Type": "bind", "Source": mount["source"], "Destination": mount["target"], "RW": False}
        for mount in config["services"][key].get("volumes", [])
    ]


def add_container_state(item, key, project, config):
    network = f"{project}_chaosnet"
    item["NetworkSettings"] = {"Networks": {network: {"NetworkID": next(
        net["Id"] for net in state["network"] if net["Name"] == network)}}}
    item["HostConfig"] = {
        "NanoCpus": 500_000_000, "Memory": 512 * 1024 * 1024, "PidsLimit": 128,
        "Privileged": False, "PidMode": "", "IpcMode": "private", "UsernsMode": "",
        "CapAdd": None, "Devices": None, "DeviceRequests": None,
        "SecurityOpt": None, "NetworkMode": network, "PortBindings": None,
    }
    item["Mounts"] = mounts_for(key, project, config)
    item["State"] = {"Running": True, "Status": "running", "StartedAt": CREATED}
    if key == "mongo":
        item["State"]["Health"] = {"Status": "healthy"}


def exec_chaos(item, options):
    service = item["Config"]["Labels"]["com.docker.compose.service"]
    assert item["State"]["Running"] and options[0] == "node"
    entry = options[1]
    if entry == "scripts/seed-abe.ts":
        assert service == "api"
        (root / "chaos-db.json").write_text("[]")
        record("seed", service)
        return
    database = root / "chaos-db.json"
    assert database.exists()
    if entry == "scripts/chaos/read-receipts.ts":
        assert service == "fake-receiver"
        record("receipts", "127.0.0.1")
    else:
        assert service == "api" and entry == "scripts/chaos/exercise.ts"
        step, _, *params = options[2:]
        names = {"emit": "emit", "wait": "progress", "probe": "probe", "verify": "verify"}
        record(names[step], *(params or [service]))
    code = subprocess.run(
        ["node", str(Path(__file__).resolve().with_name("chaos-sim.mjs")), *options[1:]],
        env={**os.environ, "NODE_ENV": "test", "CHAOS_ENABLED": "1",
             "MONGODB_URI": "mongodb://mongo:27017/?replicaSet=rs0",
             "MONGODB_DB": "hub_chaos", "CHAOS_RECEIPT_EXPORT": "1",
             "AUTH_TOKENS_FILE": os.environ["CHAOS_AUTH_TOKENS_FILE"]},
        check=False,
    ).returncode
    if code:
        sys.exit(code)
    if entry.endswith("/exercise.ts") and options[2] == "probe" and settings.get("replace_mongo"):
        project = item["Config"]["Labels"]["com.docker.compose.project"]
        mongo = next(i for i in state["container"] if i["Name"] == f"/{project}-mongo-1")
        mongo["Id"] = "e" * 64
        save()


if args[:2] == ["context", "show"]:
    print("simulated")
    sys.exit(0)
if args[:2] == ["context", "inspect"]:
    print(settings.get("socket", "unix:///simulated.sock"))
    sys.exit(0)
assert args[:2] == ["--host", "unix:///simulated.sock"], args
assert "DOCKER_CONTEXT" not in os.environ
args = args[2:]

if args[0] == "compose":
    project = args[args.index("--project-name") + 1]
    assert os.environ["COMPOSE_PROJECT_NAME"] == project
    assert "COMPOSE_FILE" not in os.environ
    assert os.environ["CHAOS_SHA"] == "a" * 40
    local = any(arg.endswith("docker-compose.local.yml") for arg in args)
    config = {
        "name": project,
        "services": {key: {} for key in ("mongo", "migrate", "api", "worker", "fake-receiver")},
        "networks": {"chaosnet": {"name": f"{project}_chaosnet"}},
        "volumes": {key: {"name": f"{project}_{key}"} for key in ("mongo-data", "mongo-config")},
    }
    if local:
        directory = Path(os.environ["HUB_MONGO_SOCKET_DIR"])
        assert os.environ["HUB_MONGO_UID"] == str(os.geteuid())
        assert os.environ["HUB_MONGO_GID"] == str(os.getegid())
        assert directory.stat().st_uid == os.geteuid()
        assert directory.stat().st_mode & 0o777 == 0o700
        assert not list(directory.iterdir())
        config["services"]["mongo"].update(
            user=f"{os.geteuid()}:{os.getegid()}",
            command=["mongod", "--bind_ip", "127.0.0.1", "--unixSocketPrefix", "/hub-socket",
                     "--filePermissions", "0700"],
            volumes=[{"type": "bind", "source": str(directory), "target": "/hub-socket",
                      "bind": {"create_host_path": False}}],
        )
        if settings.get("unsafe_overlay"):
            config["services"]["mongo"]["ports"] = [{"published": "27017"}]
    else:
        assert "HUB_MONGO_SOCKET_DIR" not in os.environ
        repo = Path(next(arg for arg in args if arg.endswith("docker-compose.chaos.yml"))).parent
        config["services"]["mongo"]["volumes"] = [
            {"source": str(repo / "docker/mongo-healthcheck.js")}
        ]
        config["services"]["worker"]["volumes"] = [
            {"type": "bind", "source": str(repo), "target": "/app", "read_only": True},
            {"type": "bind", "source": os.environ["CHAOS_AUTH_TOKENS_FILE"],
             "target": "/run/hub/auth.json", "read_only": True},
        ]
    if settings.get("external"):
        config["volumes"]["mongo-data"]["external"] = True
    overlay = json.load(sys.stdin) if "-" in args else {}
    for section, resources in overlay.items():
        for key, attributes in resources.items():
            config[section][key].update(attributes)
    if "config" in args:
        if not overlay:
            kind = settings.get("collision")
            if kind in ("container", "network", "volume"):
                key = {"container": "mongo", "network": "chaosnet", "volume": "mongo-data"}[kind]
                item = resource(kind, project, key)
                item.get("Config", item)["Labels"].clear()  # Name alone collides.
                state[kind].append(item)
                save()
            elif kind == "project":
                item = resource("container", project, "foreign")
                state["container"].append(item)
                save()
        print(json.dumps(config))
        sys.exit(0)

    index = args.index("up")
    assert args[index + 1:index + 8] == ["-d", "--wait", "--wait-timeout", "150", "--no-build", "--pull", "never"]
    targets = args[index + 8:]
    assert targets == (["mongo"] if local else ["api", "worker", "fake-receiver"])
    record("up", project, *targets)
    if local:
        record("socket-directory", str(directory))
    if local and (not settings.get("up_fail") or settings.get("unobserved_socket")):
        path = directory / "mongodb-27017.sock"
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(path))
        path.chmod(0o600 if settings.get("denied_socket") else 0o700)
    for kind, section in (("network", "networks"), ("volume", "volumes"), ("container", "services")):
        for key, entry in config[section].items():
            if kind == "container" and local and key != "mongo":
                continue
            item = resource(kind, project, key, entry["labels"])
            if kind == "network":
                item["Internal"] = True
            if kind == "volume":
                item.update(Driver="local", Scope="local", Options=None,
                            Mountpoint=f"/simulated/volumes/{item['Name']}")
            if kind == "container" and not local:
                add_container_state(item, key, project, config)
            if kind == "volume" and key == "mongo-data":
                if settings.get("missing_owner"):
                    item["Labels"].pop("hub.run.owner")
                if settings.get("wrong_sha"):
                    item["Labels"]["hub.sha"] = "different"
                if settings.get("old_creation"):
                    item["CreatedAt"] = "2025-01-01T00:00:00Z"
                if settings.get("missing_creation"):
                    item.pop("CreatedAt")
            state[kind].append(item)
        save()
        if settings.get("up_fail") == kind:
            sys.exit(12)
        if kind == "network" and settings.get("slow_up"):
            (root / "up-in-progress").touch()
            time.sleep(0.7)
    if settings.get("late_foreign") or settings.get("wrong_project"):
        labels = config["services"]["mongo"]["labels"] if settings.get("wrong_project") else {}
        state["container"].append(resource("container", "third-party", "new", labels))
        save()
    record("up-complete", project)
    sys.exit(0)

if args == ["info", "--format", "{{.SystemTime}}"]:
    print(CREATED)
    sys.exit(0)

if args[:4] == ["ps", "-aq", "--no-trunc", "--filter"]:
    volume = args[4].removeprefix("volume=")
    assert args[4] == f"volume={volume}"
    for item in state["container"]:
        if any(mount.get("Name") == volume for mount in item.get("Mounts", [])):
            print(item["Id"])
    sys.exit(0)

kind, verb, *options = args
item_list = state[kind]
if verb == "ls":
    label = options[options.index("--filter") + 1] if "--filter" in options else None
    field = options[options.index("--format") + 1]
    for item in item_list:
        if label:
            _, name, value = label.split("=", 2)
            if item.get("Config", item)["Labels"].get(name) != value:
                continue
        name = item["Name"].lstrip("/")
        assert field in ("{{.ID}} {{.Name}}", "{{.ID}} {{.Names}}", "{{.Name}} {{.Name}}")
        print(item.get("Id", name), name)
elif verb == "inspect":
    identity = options[0]
    assert not identity.startswith("-")
    item = next((item for item in item_list if item.get("Id", item["Name"]) == identity), None)
    if item is None:
        sys.exit(1)
    print(json.dumps([item]))
elif kind == "container" and verb in ("kill", "start", "exec"):
    identity = options[2] if verb == "kill" else options[0 if options[0] != "-i" else 1]
    item = next(entry for entry in item_list if entry.get("Id") == identity)
    service = item["Config"]["Labels"]["com.docker.compose.service"]
    if verb == "exec":
        exec_chaos(item, options[options.index(identity) + 1:])
    elif verb == "kill":
        assert options == ["--signal", "KILL", identity]
        assert item["State"]["Running"] and service in ("mongo", "worker")
        record(verb, service, identity)
        if settings.get(f"no_{service}_interruption"):
            sys.exit(0)
        item["State"].update(Running=False, Status="exited", ExitCode=137, FinishedAt=CREATED)
        if settings.get("no_network_while_stopped"):
            for network in item["NetworkSettings"]["Networks"].values():
                network["NetworkID"] = ""
        save()
    else:
        assert not item["State"]["Running"] and options == [identity]
        record(verb, service, identity)
        if not settings.get(f"no_{service}_return"):
            item["State"].update(Running=True, Status="running", StartedAt="2026-01-01T00:01:00Z")
            for network_name, network in item["NetworkSettings"]["Networks"].items():
                network["NetworkID"] = next(n["Id"] for n in state["network"] if n["Name"] == network_name)
            save()
elif verb == "rm":
    identity = options[-1]
    item = next(item for item in item_list if item.get("Id", item["Name"]) == identity)
    assert options == (["--force", identity] if kind == "container" else [identity])
    record("remove", kind, item["Name"])
    if settings.get("rm_fail") == kind:
        sys.exit(13)
    item_list.remove(item)
    save()
else:
    raise AssertionError(args)
