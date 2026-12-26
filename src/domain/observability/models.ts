import type { RecoveryResult } from "../shared/ports.js";
import type { RunId, SafeProjectPath, ExitCode } from "../shared/types.js";
import type { AgentId } from "../agent/models.js";
import type { FieldDiff, FileChange } from "../planning/models.js";
import type { ComponentId, Sha256 } from "../shared/types.js";

export interface PlanPreview {
  readonly counts: { readonly create: number; readonly modify: number; readonly conflicts: number };
  readonly requiresApproval: boolean;
  readonly agents: readonly AgentId[];
  readonly components: readonly ComponentId[];
  readonly changes: readonly {
    readonly destination: SafeProjectPath;
    readonly action: FileChange["action"];
    readonly conflict: FileChange["conflict"];
    readonly components: readonly ComponentId[];
    readonly reason: string;
    readonly difference?:
      | FieldDiff
      | {
          readonly kind: "text";
          readonly added: readonly string[];
          readonly addedLineCount: number;
          readonly removedLineCount: number;
          readonly truncated: boolean;
        };
  }[];
  readonly fingerprint: Sha256;
  readonly pending: boolean;
}

export type EventLevel = "debug" | "info" | "warn" | "error";
export type EventCategory = "session" | "project" | "stack" | "cli" | "catalog" | "plan" | "security" | "transaction";

export interface LocalEvent {
  readonly runId: RunId;
  readonly timestamp: string;
  readonly level: EventLevel;
  readonly category: EventCategory;
  readonly message: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface RedactedEvent extends LocalEvent {
  readonly redacted: true;
}

export interface ExecutionSummary {
  readonly runId: RunId;
  readonly status: "success" | "preview" | "cancelled" | "failed-recovered" | "incomplete" | "invalid-input";
  readonly exitCode: ExitCode;
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly recovery?: RecoveryResult;
  readonly manualReviewPaths: readonly SafeProjectPath[];
  readonly preview?: PlanPreview;
  readonly analysis?: {
    readonly analyzedFileCount: number;
    readonly elapsedMs: number;
    readonly peakRssBytes: number;
    readonly withinProfile: boolean;
  };
}
