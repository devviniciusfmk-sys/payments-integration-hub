export const mongoUriError =
  "MONGODB_URI requires a replica set and socket connections require directConnection=true";

export function mongoUriOk(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  if (raw.startsWith("mongodb+srv://")) {
    return true;
  }
  if (!raw.startsWith("mongodb://") || !raw.includes("replicaSet=")) {
    return false;
  }
  const authority = raw.slice("mongodb://".length).split(/[/?#]/, 1)[0] ?? "";
  const hosts = authority.slice(authority.lastIndexOf("@") + 1).split(",");
  if (!hosts.some((host) => /%2f|\.sock$/i.test(host))) {
    return true;
  }
  try {
    const uri = new URL(raw);
    const direct = [...uri.searchParams].filter(
      ([name]) => name.toLowerCase() === "directconnection",
    );
    return (
      hosts.length === 1 &&
      Boolean(uri.searchParams.get("replicaSet")) &&
      direct.length === 1 &&
      direct[0]?.[1] === "true"
    );
  } catch {
    return false;
  }
}
