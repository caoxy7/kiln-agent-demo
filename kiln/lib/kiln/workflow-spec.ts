import { z } from "zod";

export const workflowSpecSchema = z.object({
  groupBy: z.string().max(200).nullable(), column: z.string().max(200).nullable(), operation: z.enum(["sum", "avg", "count"]),
});
export type WorkflowSpec = z.infer<typeof workflowSpecSchema>;
export type Workflow = { id: string; name: string; spec: WorkflowSpec };

export const workflowOperations = { sum: "求和", avg: "平均值", count: "计数" };
export function describeWorkflow(spec: WorkflowSpec) {
  return `${spec.groupBy ? `按「${spec.groupBy}」分组` : "汇总全部行"} · ${spec.column ? `「${spec.column}」` : ""}${workflowOperations[spec.operation]}`;
}
