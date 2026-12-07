// Types for scripts/lint-eval-leak.mjs (eval-prompt leak lint, Lead 5).
export const MIN_LEN: number;
export const MIN_ID_LEN: number;
export const BASELINE_SCHEMA: string;
export type Leak = { key: string; file: string; kind: "prompt" | "id"; sources: string[]; text?: string };
export type LeakReport = {
  counts: { distinctPrompts: number; leakedPrompts: number; leakedIds: number };
  byFile: Record<string, number>;
  bySource: Record<string, number>;
  leakedIdFiles: string[];
  keys: string[];
  leaks: Leak[];
  extraCounts: { file: string; prompts: number }[];
};
export type LeakBaseline = { schema?: string; generatedAt?: string; counts?: LeakReport["counts"]; keys: string[] };
export function normalize(s: string): string;
export function hashKey(s: string): string;
export function loadCorpus(root: string, extraFiles?: string[]): unknown;
export function listHaystackFiles(root: string): { rel: string; full: string }[];
export function scan(root: string, opts?: { extraCorpora?: string[] }): LeakReport;
export function compare(report: LeakReport, baseline: LeakBaseline | null | undefined): { newKeys: string[]; resolved: string[] };
export function makeBaseline(report: LeakReport): LeakBaseline;
export function readBaseline(file: string): LeakBaseline;
