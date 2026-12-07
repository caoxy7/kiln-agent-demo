import Papa from "papaparse";
import Decimal from "decimal.js";
import { KilnError } from "./contracts.ts";

const NumberValue = Decimal.clone({ precision: 36 });

export function parseCsv(source: string) {
  const result = Papa.parse<string[]>(source.replace(/^\uFEFF/, ""), { delimiter: ",", skipEmptyLines: "greedy" });
  if (result.errors.length || !result.data.length) {
    throw new KilnError("INVALID_CSV", "CSV 格式无效或没有表头。");
  }
  const [rawHeaders, ...rows] = result.data;
  const headers = rawHeaders.map(value => value.trim());
  if (headers.some(value => !value) || new Set(headers).size !== headers.length) {
    throw new KilnError("INVALID_CSV", "CSV 表头需要非空且唯一。");
  }
  if (rows.length > 3_000 || headers.length > 40) {
    throw new KilnError("CSV_TOO_LARGE", "首版支持最多 3,000 行和 40 列。");
  }
  return { headers, rows };
}

export type CsvAnalysis = {
  groupBy: string | null;
  column: string | null;
  operation: "sum" | "avg" | "count";
};

export function analyzeCsv(source: string, input: CsvAnalysis) {
  const { headers, rows } = parseCsv(source);
  const groupIndex = input.groupBy === null ? -1 : headers.indexOf(input.groupBy);
  const valueIndex = input.column === null ? -1 : headers.indexOf(input.column);
  if ((input.groupBy !== null && groupIndex < 0) || (input.column !== null && valueIndex < 0)) {
    throw new KilnError("INVALID_COLUMN", `找不到指定列。可用列为 ${headers.join("、")}。`);
  }
  if (input.operation !== "count" && valueIndex < 0) {
    throw new KilnError("INVALID_COLUMN", "求和和平均值需要指定数值列。");
  }
  const groups = new Map<string, { count: number; sum: Decimal }>();
  let includedRows = 0;
  let skippedRows = 0;
  let total = new NumberValue(0);
  for (const row of rows) {
    const label = groupIndex < 0 ? "全部" : row[groupIndex]?.trim();
    const raw = valueIndex < 0 ? "1" : row[valueIndex]?.trim();
    const numeric = raw && /^[+-]?\d{1,18}(\.\d{1,6})?$/.test(raw);
    if (row.length !== headers.length || !label || label.length > 100 || (input.operation === "count" ? !raw : !numeric)) {
      skippedRows++;
      continue;
    }
    const value = new NumberValue(input.operation === "count" ? 1 : raw!);
    const group = groups.get(label) ?? { count: 0, sum: new NumberValue(0) };
    if (!groups.has(label) && groups.size >= 100) {
      throw new KilnError("TOO_MANY_GROUPS", "结果超过 100 个分组，请选择粒度更粗的列。");
    }
    group.count++;
    group.sum = group.sum.plus(value);
    groups.set(label, group);
    total = total.plus(value);
    includedRows++;
  }
  const present = (sum: Decimal, count: number) => input.operation === "avg"
    ? count ? sum.div(count).toDecimalPlaces(6).toFixed() : null
    : sum.toFixed();
  return {
    ...input,
    includedRows,
    skippedRows,
    total: present(total, includedRows),
    groups: [...groups].map(([label, group]) => ({ label, rowCount: group.count, value: present(group.sum, group.count) })),
  };
}
