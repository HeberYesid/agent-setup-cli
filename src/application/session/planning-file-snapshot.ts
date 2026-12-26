import { createHash } from "node:crypto";
import type { CanonicalPath, FileSystemPort, Result, SafeProjectPath, Sha256 } from "../../domain/index.js";
import { err } from "../../domain/index.js";

export const fileDigest = (bytes: Uint8Array): Sha256 => createHash("sha256").update(bytes).digest("hex") as Sha256;

type ContainedFileSystem = FileSystemPort & { validateContained?(path: SafeProjectPath): Promise<Result<void>> };

/** Each adapter sees the same source bytes throughout inspection and planning. */
export class PlanningFileSnapshot implements FileSystemPort {
  private readonly existence = new Map<SafeProjectPath, Promise<boolean>>();
  private readonly contents = new Map<SafeProjectPath, Promise<Uint8Array>>();

  public constructor(private readonly source: ContainedFileSystem) {}

  public exists(path: SafeProjectPath): Promise<boolean> {
    let observed = this.existence.get(path);
    if (observed === undefined) {
      observed = this.checkPath(path).then(() => this.source.exists(path));
      this.existence.set(path, observed);
    }
    return observed;
  }

  public async read(path: SafeProjectPath): Promise<Uint8Array> {
    let observed = this.contents.get(path);
    if (observed === undefined) {
      observed = this.checkPath(path)
        .then(() => this.source.read(path))
        .then((bytes) => Uint8Array.from(bytes));
      this.contents.set(path, observed);
    }
    return (await observed).slice();
  }

  public write(): Promise<Result<void>> {
    return this.readOnlyError();
  }

  public remove(): Promise<Result<void>> {
    return this.readOnlyError();
  }

  public list(root: CanonicalPath): ReturnType<FileSystemPort["list"]> {
    return this.source.list(root);
  }

  public async identity(): Promise<readonly (readonly [SafeProjectPath, boolean | string])[]> {
    const paths = [...new Set([...this.existence.keys(), ...this.contents.keys()])].sort();
    return Promise.all(
      paths.map(async (path) => {
        try {
          if (this.contents.has(path)) return [path, fileDigest(await this.read(path))] as const;
          return [path, await this.exists(path)] as const;
        } catch {
          return [path, "unreadable"] as const;
        }
      }),
    );
  }

  public async stillCurrent(): Promise<boolean> {
    const current = new PlanningFileSnapshot(this.source);
    for (const [path, expected] of await this.identity()) {
      let actual: boolean | string;
      try {
        actual = this.contents.has(path) ? fileDigest(await current.read(path)) : await current.exists(path);
      } catch {
        actual = "unreadable";
      }
      if (actual !== expected) return false;
    }
    return true;
  }

  private async checkPath(path: SafeProjectPath): Promise<void> {
    const result = await this.source.validateContained?.(path);
    if (result?.ok === false) throw new Error(`Ruta de proyecto insegura: ${path}`);
  }

  private async readOnlyError(): Promise<Result<void>> {
    return err({ code: "UNEXPECTED_ERROR", message: "La planificación es de solo lectura", recoverability: "none" });
  }
}
