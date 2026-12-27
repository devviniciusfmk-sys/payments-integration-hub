import {
  accessSync,
  constants,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";

const prefix = "/tmp/hub-mongo.";
const filename = "mongodb-27017.sock";

function requireOwner() {
  const uid = process.geteuid?.();
  const gid = process.getegid?.();
  if (process.platform !== "linux" || !uid || !gid)
    throw new Error(
      "The private MongoDB socket requires a non-root Linux UID and GID",
    );
  return { uid, gid };
}

export function checkUnixSocketLength(path: string) {
  if (Buffer.byteLength(path) > 88)
    throw new Error("MongoDB Unix socket path exceeds the 88-byte demo limit");
}

function checkDirectory(directory: string, uid: number, gid: number) {
  const info = lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.uid !== uid ||
    info.gid !== gid ||
    (info.mode & 0o7777) !== 0o700
  )
    throw new Error(
      "MongoDB socket directory must be owned by the demo user with mode 0700",
    );
  return info;
}

function checkSocket(path: string, uid: number, gid: number) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (
    info &&
    (!info.isSocket() ||
      info.uid !== uid ||
      info.gid !== gid ||
      (info.mode & 0o7777) !== 0o700)
  )
    throw new Error(
      "MongoDB socket must be owned by the demo user with mode 0700",
    );
  return info;
}

export function demoMongoUri(path: string) {
  const { uid, gid } = requireOwner();
  checkUnixSocketLength(path);
  if (!/^\/tmp\/hub-mongo\.[A-Za-z0-9]{6}\/mongodb-27017\.sock$/.test(path))
    throw new Error(
      "Use the private MongoDB socket path printed by the launcher",
    );
  checkDirectory(dirname(path), uid, gid);
  if (!checkSocket(path, uid, gid))
    throw new Error("The private MongoDB socket is missing");
  accessSync(path, constants.R_OK | constants.W_OK);
  return `mongodb://${encodeURIComponent(path)}/?replicaSet=rs0&directConnection=true`;
}

export function prepareDemoMongoSocket() {
  const { uid, gid } = requireOwner();
  if (realpathSync("/tmp") !== "/tmp")
    throw new Error(
      "The private MongoDB socket requires /tmp to be a real directory",
    );
  checkUnixSocketLength(join(`${prefix}XXXXXX`, filename));
  const directory = mkdtempSync(prefix);
  const path = join(directory, filename);
  const created = checkDirectory(directory, uid, gid);
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw new Error("Unexpected entry at the new MongoDB socket path");
  function checkDirectoryIdentity() {
    const current = checkDirectory(directory, uid, gid);
    if (created.dev !== current.dev || created.ino !== current.ino)
      throw new Error("MongoDB socket directory changed during this run");
  }
  let observed: Stats | undefined;
  return {
    directory,
    uid,
    gid,
    path,
    observe() {
      checkDirectoryIdentity();
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry?.isSocket() && entry.uid === uid && entry.gid === gid)
        observed = entry;
    },
    cleanup() {
      checkDirectoryIdentity();
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry) {
        if (
          !observed ||
          entry.dev !== observed.dev ||
          entry.ino !== observed.ino ||
          entry.birthtimeMs !== observed.birthtimeMs
        )
          throw new Error(
            "MongoDB socket identity could not be verified; it was preserved",
          );
        unlinkSync(path);
      }
      rmdirSync(directory);
    },
  };
}
