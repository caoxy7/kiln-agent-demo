import { z } from "zod";
import type { FileSummary, WebSource } from "./contracts.ts";

const target = z.string().trim().min(1).max(240);
const value = z.string().min(1).max(120);
export const stepSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }).strict(),
  z.object({ type: z.literal("click"), target }).strict(),
  z.object({ type: z.literal("input"), target, value: z.string().max(120) }).strict(),
  z.object({ type: z.literal("key"), target, key: z.enum(["Enter", "ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"]) }).strict(),
  z.object({ type: z.literal("select"), target, value: z.string().max(120).optional() }).strict(),
  z.object({ type: z.literal("reload") }).strict(),
  z.object({ type: z.literal("text"), target, value }).strict(),
  z.object({ type: z.literal("position"), target }).strict(),
  z.object({ type: z.literal("moved"), target, axis: z.enum(["right", "down", "left", "up"]) }).strict(),
  z.object({ type: z.literal("origin"), target }).strict(),
  z.object({ type: z.literal("rememberText"), target }).strict(),
  z.object({ type: z.literal("changedText"), target }).strict(),
]);
export const maxAcceptanceSteps = 18;
export const planSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,36}$/), title: z.string().trim().min(1).max(48),
  steps: z.array(stepSchema).min(1).max(maxAcceptanceSteps),
}).strict().refine(plan => plan.steps.some(step => ["ready", "text", "moved", "origin", "changedText"].includes(step.type)),
  "验收需要至少一个结果检查。");
export const observationSchema = z.object({ status: z.enum(["passed", "failed", "skipped"]), detail: z.string().max(250) }).strict();
export const observationsSchema = z.array(observationSchema).min(1).max(maxAcceptanceSteps);
export const qualitySubmissionSchema = z.object({ plan: planSchema, observations: observationsSchema, mode: z.enum(["initialize", "replace", "verify"]) }).strict()
  .refine(value => value.plan.steps.length === value.observations.length);

export type AcceptanceStep = z.infer<typeof stepSchema>;
export type AcceptancePlan = z.infer<typeof planSchema>;
export type Observation = z.infer<typeof observationSchema>;
export type AcceptanceReport = { plan: AcceptancePlan; observations: Observation[]; checkedAt: number };
export type ArtifactQuality = { plan: AcceptancePlan | null; report: AcceptanceReport | null; versions: FileSummary[] };
export type VersionComparison = {
  current: number; base: number; fields: { name: keyof WebSource; before: string; after: string }[];
  before: AcceptanceReport | null; after: AcceptanceReport | null;
};

const field = "form input:not([type]), form input[type=text], form input[type=search], form textarea";
const add = "form button[type=submit], form button:not([type]), form input[type=submit]";
const tile = "#board #tile, #board .tile, #board output, #tiles .tile";

export const acceptancePresets: AcceptancePlan[] = [
  { id: "startup", title: "启动检查", steps: [{ type: "ready" }] },
  { id: "todo", title: "待办新增与刷新", steps: [
    { type: "ready" }, { type: "input", target: field, value: "Kiln 示例甲" }, { type: "click", target: add },
    { type: "text", target: "body", value: "Kiln 示例甲" }, { type: "input", target: field, value: "Kiln 示例乙" },
    { type: "key", target: field, key: "Enter" }, { type: "text", target: "body", value: "Kiln 示例乙" },
    { type: "reload" }, { type: "text", target: "body", value: "Kiln 示例甲" }, { type: "text", target: "body", value: "Kiln 示例乙" },
  ] },
  { id: "grid", title: "数字网格坐标", steps: [
    { type: "ready" }, { type: "position", target: tile }, { type: "key", target: "#board, #tiles", key: "ArrowRight" },
    { type: "moved", target: tile, axis: "right" }, { type: "key", target: "#board, #tiles", key: "ArrowDown" },
    { type: "moved", target: tile, axis: "down" }, { type: "click", target: "#reset, #resetBtn, #restart, #restartBtn, button[data-action=reset]" },
    { type: "origin", target: tile },
  ] },
  { id: "dashboard", title: "看板筛选", steps: [
    { type: "ready" }, { type: "rememberText", target: "#total" }, { type: "select", target: "#region" },
    { type: "changedText", target: "#total" },
  ] },
];

export function stepLabel(step: AcceptanceStep) {
  switch (step.type) {
    case "ready": return "页面启动";
    case "click": return "点击";
    case "input": return "输入示例数据";
    case "key": return `按键 ${step.key}`;
    case "select": return "切换筛选";
    case "reload": return "刷新页面";
    case "text": return `出现「${step.value}」`;
    case "position": return "记录方块位置";
    case "moved": return { right: "方块向右移动", down: "方块向下移动", left: "方块向左移动", up: "方块向上移动" }[step.axis];
    case "origin": return "方块回到起始格";
    case "rememberText": return "记录当前统计";
    case "changedText": return "筛选结果更新";
  }
}
