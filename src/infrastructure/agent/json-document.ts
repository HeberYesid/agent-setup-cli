import type {
  ConfigError,
  FileSystemPort,
  JsonObject,
  JsonValue,
  ParsedConfig,
  Result,
  SafeProjectPath,
  SourceDocument,
  StructuredConfigCodec,
} from "../../domain/index.js";
import { err, ok } from "../../domain/index.js";

export const isRecord = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const configError = (message: string, path = ""): ConfigError => ({
  code: "CONFIG_SCHEMA",
  message,
  path,
  location: "1:1",
  line: 1,
  column: 1,
  recoverability: "none",
});

export async function readJsonSource(
  fileSystem: FileSystemPort,
  path: SafeProjectPath,
  fallback: string,
): Promise<Result<SourceDocument, ConfigError>> {
  try {
    const text = (await fileSystem.exists(path)) ? new TextDecoder().decode(await fileSystem.read(path)) : "{}\n";
    return ok({ path, text, format: "json" });
  } catch (cause: unknown) {
    return err(configError(cause instanceof Error ? cause.message : fallback, path));
  }
}

// Preserve the original bytes when the model is already up to date.
export function renderJson(
  source: SourceDocument,
  parsed: ParsedConfig<JsonObject>,
  model: JsonObject,
  codec: StructuredConfigCodec<JsonObject>,
) {
  if (codec.equivalent(parsed.model, model)) return ok({ model, text: source.text, changed: false });
  const serialized = codec.serialize(model, parsed.style);
  if (!serialized.ok) return serialized;
  return ok({ model, text: serialized.value, changed: true });
}

export function jsonAction(changed: boolean, existed: boolean): "create" | "modify" | "preserve" {
  if (!changed) return "preserve";
  return existed ? "modify" : "create";
}
