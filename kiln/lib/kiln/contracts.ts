import { z } from "zod";

export const limits = {
  prompt: 4_000,
  attachments: 3,
  upload: 256 * 1024,
  artifact: 128 * 1024,
  modelTurns: 6,
  toolCalls: 8,
  webSearches: 3,
  modelTimeout: 35_000,
  lease: 45_000,
  sessionRuns: 8,
  dailyRuns: 50,
} as const;

export const submitSchema = z.object({
  requestId: z.string().uuid(),
  text: z.string().trim().min(1).max(limits.prompt),
  attachmentIds: z.array(z.string().uuid()).max(limits.attachments).default([]),
  retryOf: z.string().uuid().optional(),
  artifactFileId: z.string().uuid().optional(),
  previewDiagnostic: z.string().trim().min(1).max(400).optional(),
  workflowId: z.string().uuid().optional(),
}).strict().refine(input => (!input.previewDiagnostic || Boolean(input.artifactFileId)) && !(input.workflowId && input.artifactFileId));

export type Submission = z.infer<typeof submitSchema>;
export type FileKind = "text" | "markdown" | "csv" | "web";
export type RunStatus = "pending" | "running" | "succeeded" | "needs_input" | "failed";
export type WebSource = { html: string; css: string; javascript: string };
export type FileContent = string | WebSource;
export type FileSummary = {
  id: string;
  name: string;
  kind: FileKind;
  artifactId: string | null;
  version: number;
};
export type RunEvent = { seq: number; kind: string; message: string };
export type SearchSource = { id: number; title: string; url: string; date: string | null };
export type RunView = {
  id: string;
  status: RunStatus;
  step: number;
  startedAt: number;
  prompt: string;
  attachments: FileSummary[];
  reply: string | null;
  error: string | null;
  files: FileSummary[];
  events: RunEvent[];
  sources: SearchSource[];
  artifactFileId?: string;
  canSaveWorkflow?: boolean;
};
export type ThreadView = { id: string; title: string; runs: RunView[]; restoredFiles: FileSummary[] };
export type RunStreamEvent =
  | { type: "text"; delta: string }
  | { type: "snapshot"; run: RunView }
  | { type: "error"; code: string; message: string };
export const isActive = (status: RunStatus) => status === "pending" || status === "running";

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ModelMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export type Model = (
  messages: ModelMessage[], tools: unknown[], signal: AbortSignal, onText?: (delta: string) => void,
) => Promise<Extract<ModelMessage, { role: "assistant" }>>;

export class KilnError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message);
  }
}
