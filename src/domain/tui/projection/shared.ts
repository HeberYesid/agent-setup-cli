import type { Redactor } from "../../shared/ports.js";
import { err, ok } from "../../shared/types.js";
import { tuiError, type TuiResult } from "../errors.js";
import { NOT_APPLICABLE } from "../plan-view.js";
import type { Stage } from "../session.js";

export const STAGE_LABELS: Readonly<Record<Stage, string>> = {
  inspect: "INSPECCIÓN",
  select: "SELECCIÓN",
  review: "REVISIÓN",
  approve: "APROBACIÓN",
  apply: "APLICACIÓN",
  recover: "RECUPERACIÓN",
  summary: "RESUMEN",
  cancelled: "CANCELADO",
  failed: "FALLIDO",
};

export const freezeDeep = <T>(value: T, seen = new WeakSet<object>()): T => {
  if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child, seen);
    Object.freeze(value);
  }
  return value;
};

const sortObject = (value: unknown, seen = new WeakSet<object>()): unknown => {
  if (Array.isArray(value)) return value.map((entry) => sortObject(entry, seen));
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return NOT_APPLICABLE;
    seen.add(value);
    const sorted = Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortObject(entry, seen)]),
    );
    seen.delete(value);
    return sorted;
  }
  return value;
};

const deterministicText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return NOT_APPLICABLE;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  const serialized = JSON.stringify(sortObject(value));
  if (serialized === undefined) throw new Error("Value cannot be serialized for presentation");
  return serialized;
};

export const redactionFailure = (location: string, cause: unknown): TuiResult<never> =>
  err(
    tuiError("REDACTION_INCOMPLETE", `Unable to redact presentation value at ${location}`, {
      location,
      cause: cause instanceof Error ? cause.message : String(cause),
      suggestedAction: "Do not emit presentation output; inspect the redaction configuration",
    }),
  );

const containsKnownSecret = (value: string, knownSecrets: readonly string[]): string | undefined =>
  knownSecrets.find((secret) => secret.length > 0 && value.includes(secret));

export interface RedactionContext {
  readonly redactor: Redactor;
  readonly knownSecrets: readonly string[];
}

export const redactText = (value: unknown, location: string, context: RedactionContext): TuiResult<string> => {
  try {
    const redacted = context.redactor.redact(value, context.knownSecrets);
    const text = deterministicText(redacted);
    const leaked = containsKnownSecret(text, context.knownSecrets);
    return leaked === undefined ? ok(text) : redactionFailure(location, `Known sensitive literal was returned unredacted: ${leaked}`);
  } catch (cause: unknown) {
    return redactionFailure(location, cause);
  }
};

export const requiredText = (value: unknown, location: string, context: RedactionContext): TuiResult<string> => {
  const result = redactText(value, location, context);
  if (!result.ok) return result;
  return result.value === NOT_APPLICABLE || result.value.length === 0
    ? redactionFailure(location, "Required presentation text is absent")
    : result;
};
