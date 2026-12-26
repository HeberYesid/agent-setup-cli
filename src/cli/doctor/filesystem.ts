import { constants } from "node:fs";
import { access, lstat, open, realpath, stat } from "node:fs/promises";
import { delimiter, extname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

export type PathState = "file" | "directory" | "missing" | "unavailable";

const isMissing = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const unsafePath = (value: string): boolean =>
  // Control bytes are invalid in paths passed to doctor, even where the filesystem permits them.
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f]/u.test(value) ||
  /^(?:[/\\]{2}|[a-z]:(?:[^/\\]|$)|[a-z][a-z\d+.-]+:)/iu.test(value) ||
  (process.platform !== "win32" && win32.isAbsolute(value) && !isAbsolute(value)) ||
  (process.platform === "win32" &&
    (value.slice(/^[a-z]:/iu.test(value) ? 2 : 0).includes(":") ||
      value.split(/[/\\]/u).some((part) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))));

export async function projectRoot(path: string): Promise<string | undefined> {
  if (unsafePath(path)) return undefined;
  try {
    const root = await realpath(path);
    return !unsafePath(root) && (await stat(root)).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}

export async function projectPath(root: string, value: string, cwd = root): Promise<PathState> {
  if (unsafePath(value)) return "unavailable";
  const relativePath = relative(root, resolve(cwd, value));
  if (relativePath === "") return "directory";
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return "unavailable";
  let path = root;
  try {
    const segments = relativePath.split(sep);
    for (const [index, segment] of segments.entries()) {
      path = join(path, segment);
      const entry = await lstat(path);
      if (entry.isSymbolicLink()) return "unavailable";
      if (index === segments.length - 1 && entry.isFile()) return "file";
      if (!entry.isDirectory()) return "unavailable";
    }
    return "directory";
  } catch (error) {
    return isMissing(error) ? "missing" : "unavailable";
  }
}

export type ConfigFile = { readonly state: "file"; readonly text: string } | { readonly state: "missing" | "unavailable" };
const maxConfigBytes = 1024 * 1024;

export async function readConfig(root: string, path: string): Promise<ConfigFile> {
  const state = await projectPath(root, path);
  if (state !== "file") return { state: state === "missing" ? "missing" : "unavailable" };
  try {
    const file = await open(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      const { size } = info;
      if (!info.isFile() || size > maxConfigBytes || (await projectPath(root, path)) !== "file") return { state: "unavailable" };
      const bytes = Buffer.allocUnsafe(size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return length > size
        ? { state: "unavailable" }
        : { state: "file", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)) };
    } finally {
      await file.close();
    }
  } catch {
    return { state: "unavailable" };
  }
}

export async function executableOnPath(command: string): Promise<boolean> {
  if (unsafePath(command)) return false;
  const windows = process.platform === "win32";
  const extensions = windows
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((extension) => /^\.[a-z\d]+$/iu.test(extension))
    : [""];
  const suffixes =
    windows && extensions.some((extension) => extension.toLowerCase() === extname(command).toLowerCase()) ? [""] : extensions;
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/u, "$1");
    if (!isAbsolute(directory) || unsafePath(directory)) continue;
    for (const suffix of suffixes) {
      const candidate = join(directory, command + suffix);
      if (await isExecutable(candidate)) return true;
    }
  }
  return false;
}

export async function isExecutable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (process.platform !== "win32") await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
