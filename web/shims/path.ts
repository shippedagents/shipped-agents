/** POSIX path functions the skill checker uses, with node:path's results for the paths a folder upload produces. */
function normalize(path: string): string {
  if (path === "") return ".";
  const absolute = path.startsWith("/");
  const trailing = path.endsWith("/");
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length && out.at(-1) !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(part);
  }
  let joined = out.join("/");
  if (!joined && !absolute) joined = ".";
  if (joined && trailing && joined !== ".") joined += "/";
  else if (trailing && joined === "." ) joined = "./";
  return absolute ? `/${joined === "." ? "" : joined}` : joined;
}

const join = (...parts: string[]) => normalize(parts.filter((p) => p !== "").join("/"));

function dirname(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const at = trimmed.lastIndexOf("/");
  if (at === -1) return ".";
  if (at === 0) return "/";
  return trimmed.slice(0, at);
}

function extname(path: string): string {
  const base = path.replace(/\/+$/, "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot);
}

const relative = (from: string, to: string) => (to.startsWith(`${from}/`) ? to.slice(from.length + 1) : to);

export const sep = "/";
export const posix = { normalize, join, dirname, extname, sep };
export { dirname, extname, join, normalize, relative };
