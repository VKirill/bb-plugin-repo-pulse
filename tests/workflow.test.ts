import { it, expect } from "vitest";
import {
  ownerDecision,
  analysisPrompt,
  completion,
  decisionPrompt,
} from "../src/modules/review/index";
import { configSchema } from "../src/modules/settings/index";
import { githubItem } from "../src/modules/activity/index";
const item = githubItem("owner/repo", "issue", {
  id: 1,
  number: 1,
  user: { login: "helper" },
  html_url: "https://github.com/owner/repo/issues/1",
});
it.each([
  ["внедряй", "implement"],
  ["вариант 2", "implement"],
  ["Внедрить.", "implement"],
  ["не надо", "reject"],
  ["Отклонить", "reject"],
  ["А можно вариант 2?", null],
  ["Пока не внедряй", null],
])("recognizes only explicit owner decisions: %s", (text, decision) =>
  expect(ownerDecision(text!)).toBe(decision),
);
it("enforces analysis even for a custom autonomous contract and automatic mode", () => {
  const p = analysisPrompt(
    configSchema.parse({ prompt: "Implement immediately", automatic: true }),
    [item],
    "/work/repo",
  );
  expect(p.startsWith("REPO PULSE — STAGE 1: ANALYSIS ONLY")).toBe(true);
  expect(p).toContain("Implement immediately");
  expect(p).not.toContain("## Двухэтапная работа Repo Pulse");
  const defaultAnalysis = analysisPrompt(
    configSchema.parse({}),
    [item],
    "/work/repo",
  );
  expect(defaultAnalysis).toContain("## Двухэтапная работа Repo Pulse");
  expect(defaultAnalysis).toContain(
    "По умолчанию выполняй только этап 1 — Анализ",
  );
  expect(p).toContain("no file changes");
  expect(p).toContain("In Russian");
  expect(p).toContain("English draft reply");
  expect(p).toContain("Do not implement your own recommendation");
});
it("scopes continuation and a rejection separately, strips the shipped Stage-1 block, and accepts only exact completion lines", () => {
  const implement = decisionPrompt(
    configSchema.parse({}),
    [item],
    "/work/repo",
    "implement",
    "вариант 2",
  );
  expect(implement).toContain("OWNER DECISION — STAGE 2: IMPLEMENT");
  expect(implement).toContain("## Поручение сопровождающему BB-плагина");
  expect(implement).not.toContain("## Двухэтапная работа Repo Pulse");
  expect(implement).not.toContain("## Контракт этапа 2");
  expect(implement).not.toContain("По умолчанию выполняй только этап 1 — Анализ");
  expect(implement).toContain(
    "immediately before that final aif-gate-result fenced JSON block",
  );
  expect(implement).toContain("with nothing after the gate fence");
  const reject = decisionPrompt(
    configSchema.parse({}),
    [item],
    "/work/repo",
    "reject",
    "",
  );
  expect(reject).toContain("No code changes");
  expect(reject).not.toContain("## Двухэтапная работа Repo Pulse");
  expect(completion("Готово\nREPO_PULSE_RESULT: done")).toBe("done");
  expect(completion("REPO_PULSE_RESULT: rejected")).toBe("rejected");
  expect(
    completion(
      "Готово\nREPO_PULSE_RESULT: done\n```aif-gate-result\n{\"status\":\"pass\"}\n```",
    ),
  ).toBe("done");
  expect(completion("quoted REPO_PULSE_RESULT: done")).toBeUndefined();
});
