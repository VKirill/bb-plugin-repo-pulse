import type {
  ReviewFinding,
  ReviewFindingSource,
  ReviewStrategy,
} from "../../../contracts/review-contract";
import { stripCodeFences } from "./marker-parser";

export type ReviewVerdict = "approve_auto" | "request_changes" | "needs_owner";
export type PreviousFindingStatus = "resolved" | "still_blocking";

export type ParsedPreviousFinding = {
  id: string;
  source: ReviewFindingSource;
  status: PreviousFindingStatus;
  note: string;
};

export type ParsedNewFinding = {
  id: string;
  source: ReviewFindingSource;
  text: string;
};

export type ParsedStructuredReview =
  | {
      mode: "structured";
      previousFindings: ParsedPreviousFinding[];
      blockingFindings: ParsedNewFinding[];
      advisories: string[];
      missingPreviousIds: string[];
      invalidLines: string[];
    }
  | {
      mode: "unstructured";
      previousFindings: [];
      blockingFindings: [];
      advisories: [];
      missingPreviousIds: string[];
      invalidLines: [];
    };

export type EffectiveRoundMode = "search" | "closure_first" | "full_re_review";

export type ReviewGateResult = {
  parserMode: "structured" | "unstructured";
  effectiveRoundMode: EffectiveRoundMode;
  verdict: ReviewVerdict | undefined;
  findings: ReviewFinding[];
  openCount: number;
  resolvedCount: number;
  newBlockingCount: number;
  downgradedToAdvisories: number;
  advisories: string[];
  reason?: "unverifiedPreviousFindings" | "finalRoundRemainingBlockers";
};

export function normalizeFindingText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Pure deterministic 12-hex finding ID (dual 32-bit FNV-1a mix, truncated to 48 bits).
 * Keeps models 100% free of node:crypto imports while staying stable across platforms.
 */
export function createReviewFindingId(
  source: ReviewFindingSource,
  text: string,
): string {
  const canonical = `${source}:${normalizeFindingText(text).toLowerCase()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const code = canonical.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const part1 = h1.toString(16).padStart(8, "0");
  const part2 = (h2 >>> 16).toString(16).padStart(4, "0");
  return `${part1}${part2}`;
}

export function resolveEffectiveRoundMode(
  strategy: ReviewStrategy,
  round: number,
  maxRounds: number,
  hasPreviousOpenFindings: boolean,
): EffectiveRoundMode {
  if (strategy === "full_re_review") return "full_re_review";
  if (strategy === "closure_first") {
    return hasPreviousOpenFindings || round > 1 ? "closure_first" : "search";
  }
  // search_then_close: search on rounds 1..maxRounds-1, strict closure on final round
  if (round >= Math.max(1, maxRounds) && (hasPreviousOpenFindings || round > 1)) {
    return "closure_first";
  }
  return "search";
}

const STOP_HEADERS = new Set([
  "raw code review",
  "raw security audit",
  "verification",
]);

function collectMarkdownSections(stripped: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const rawLine of stripped.split(/\r?\n/)) {
    const headingMatch = /^##\s+(.+?)\s*$/.exec(rawLine);
    if (headingMatch) {
      const normalized = headingMatch[1].trim().toLowerCase();
      if (STOP_HEADERS.has(normalized)) {
        current = null;
        continue;
      }
      current = normalized;
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current !== null) sections.get(current)!.push(rawLine);
  }
  return sections;
}

function extractBulletItems(lines: string[] | undefined): string[] {
  if (!lines) return [];
  const items: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const bullet = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (!bullet) continue;
    const value = normalizeFindingText(bullet[1]);
    if (!value || /^none\.?$/i.test(value)) continue;
    items.push(value);
  }
  return items;
}

function parseBlockingLine(line: string): ParsedNewFinding | null {
  const cleaned = normalizeFindingText(line);
  if (!cleaned || /^none\.?$/i.test(cleaned)) return null;
  // Support optional [code|security|regression] prefix (with or without backticks)
  const tagged =
    /^`?\[(code|security|regression)\]`?\s*(?:[|:\-–—]\s*)?(.+)$/i.exec(cleaned);
  const source: ReviewFindingSource = tagged
    ? (tagged[1].toLowerCase() as ReviewFindingSource)
    : "code";
  const text = normalizeFindingText(tagged ? tagged[2] : cleaned).slice(0, 2000);
  if (!text) return null;
  return {
    id: createReviewFindingId(source, text),
    source,
    text,
  };
}

function parsePreviousLine(
  line: string,
  previousMap: Map<string, ReviewFinding>,
): ParsedPreviousFinding | null {
  // Accept:
  //   [id] resolved | evidence
  //   `[id]` still_blocking | evidence
  //   [id] code | resolved | evidence
  //   [id] resolved: evidence
  const match =
    /^`?\[([a-z0-9_-]{4,32})\]`?\s+(?:(?:code|security|regression)\s*\|\s*)?(resolved|still_blocking)\s*(?:[|:\-–—]\s*(.+))?$/i.exec(
      line.trim(),
    );
  if (!match) return null;
  const id = match[1].toLowerCase();
  const status = match[2].toLowerCase() as PreviousFindingStatus;
  const matched = previousMap.get(id);
  if (previousMap.size > 0 && !matched) return null;
  const note = normalizeFindingText(match[3] ?? matched?.text ?? "").slice(
    0,
    2000,
  );
  return {
    id,
    source: matched?.source ?? "code",
    status,
    note,
  };
}

export function parseStructuredReviewOutput(
  text: string | null | undefined,
  previousOpenFindings: ReviewFinding[] = [],
): ParsedStructuredReview {
  const previousMap = new Map(
    previousOpenFindings.map((finding) => [finding.id.toLowerCase(), finding]),
  );
  if (!text) {
    return {
      mode: "unstructured",
      previousFindings: [],
      blockingFindings: [],
      advisories: [],
      missingPreviousIds: [...previousMap.keys()],
      invalidLines: [],
    };
  }

  const sections = collectMarkdownSections(stripCodeFences(text));
  const hasBlockingSection = sections.has("blocking findings");
  const hasPreviousSection = sections.has("previous findings");
  if (!hasBlockingSection && !hasPreviousSection) {
    return {
      mode: "unstructured",
      previousFindings: [],
      blockingFindings: [],
      advisories: [],
      missingPreviousIds: [...previousMap.keys()],
      invalidLines: [],
    };
  }

  const invalidLines: string[] = [];
  const previousFindings: ParsedPreviousFinding[] = [];
  const seenPrevIds = new Set<string>();
  for (const item of extractBulletItems(sections.get("previous findings"))) {
    const parsed = parsePreviousLine(item, previousMap);
    if (!parsed) {
      invalidLines.push(item);
      continue;
    }
    if (!seenPrevIds.has(parsed.id)) {
      seenPrevIds.add(parsed.id);
      previousFindings.push(parsed);
    }
  }

  const missingPreviousIds = [...previousMap.keys()].filter(
    (id) => !seenPrevIds.has(id),
  );

  const blockingFindings: ParsedNewFinding[] = [];
  const seenNewIds = new Set<string>();
  for (const item of extractBulletItems(sections.get("blocking findings"))) {
    const parsed = parseBlockingLine(item);
    if (!parsed) continue;
    if (!seenNewIds.has(parsed.id)) {
      seenNewIds.add(parsed.id);
      blockingFindings.push(parsed);
    }
  }

  const advisories = extractBulletItems(sections.get("advisories"));

  return {
    mode: "structured",
    previousFindings,
    blockingFindings,
    advisories,
    missingPreviousIds,
    invalidLines,
  };
}

export function evaluateReviewGate(input: {
  text: string | null | undefined;
  verdict: ReviewVerdict | undefined;
  strategy: ReviewStrategy;
  round: number;
  maxRounds: number;
  headSha: string;
  previousFindings?: ReviewFinding[];
  maintainerTakeover?: boolean;
}): ReviewGateResult {
  const previousAll = input.previousFindings ?? [];
  const previousResolved = previousAll.filter((f) => f.status === "resolved");
  const previousOpen = previousAll.filter((f) => f.status === "open");
  const effectiveRoundMode = resolveEffectiveRoundMode(
    input.strategy,
    input.round,
    input.maxRounds,
    previousOpen.length > 0,
  );
  const parsed = parseStructuredReviewOutput(input.text, previousOpen);

  if (parsed.mode === "unstructured") {
    // If previous structured findings were tracked and the reviewer returned
    // unstructured output without verifying them, never auto-approve blindly.
    if (previousOpen.length > 0 && input.verdict === "approve_auto") {
      return {
        parserMode: "unstructured",
        effectiveRoundMode,
        verdict: "needs_owner",
        findings: previousAll,
        openCount: previousOpen.length,
        resolvedCount: previousResolved.length,
        newBlockingCount: 0,
        downgradedToAdvisories: 0,
        advisories: [],
        reason: "unverifiedPreviousFindings",
      };
    }
    return {
      parserMode: "unstructured",
      effectiveRoundMode,
      verdict: input.verdict,
      findings: previousAll,
      openCount: previousOpen.length,
      resolvedCount: previousResolved.length,
      newBlockingCount: 0,
      downgradedToAdvisories: 0,
      advisories: [],
    };
  }

  // Build updated finding registry preserving historical resolved items.
  const mergedById = new Map<string, ReviewFinding>();
  for (const item of previousResolved) mergedById.set(item.id, item);

  const prevStatusMap = new Map(parsed.previousFindings.map((p) => [p.id, p]));
  for (const prev of previousOpen) {
    const update = prevStatusMap.get(prev.id.toLowerCase());
    if (!update) {
      mergedById.set(prev.id, prev);
      continue;
    }
    if (update.status === "resolved") {
      mergedById.set(prev.id, {
        ...prev,
        status: "resolved",
        resolvedSha: input.headSha,
        ...(update.note ? { note: update.note } : {}),
      });
    } else {
      mergedById.set(prev.id, {
        ...prev,
        status: "open",
        ...(update.note ? { note: update.note } : {}),
      });
    }
  }

  const advisories = [...parsed.advisories];
  let newBlockingCount = 0;
  let downgradedToAdvisories = 0;

  for (const finding of parsed.blockingFindings) {
    // Under strict closure_first on round 2+, plain [code] nitpicks cannot open
    // new blockers; only [regression] or [security] defects may block.
    if (
      effectiveRoundMode === "closure_first" &&
      previousOpen.length > 0 &&
      finding.source === "code"
    ) {
      advisories.push(finding.text);
      downgradedToAdvisories += 1;
      continue;
    }
    const existing = mergedById.get(finding.id);
    if (!existing) {
      newBlockingCount += 1;
      mergedById.set(finding.id, {
        id: finding.id,
        source: finding.source,
        text: finding.text,
        status: "open",
        introducedSha: input.headSha,
      });
    } else if (existing.status === "resolved") {
      // Regression reintroduced an earlier closed finding.
      newBlockingCount += 1;
      mergedById.set(finding.id, {
        ...existing,
        status: "open",
        introducedSha: input.headSha,
        resolvedSha: undefined,
      });
    }
  }

  const findings = [...mergedById.values()];
  const openCount = findings.filter((f) => f.status === "open").length;
  const resolvedCount = findings.filter((f) => f.status === "resolved").length;

  // Owner-level vetoes (scope, policy, unfixable security) always stand.
  if (input.verdict === "needs_owner") {
    return {
      parserMode: "structured",
      effectiveRoundMode,
      verdict: "needs_owner",
      findings,
      openCount,
      resolvedCount,
      newBlockingCount,
      downgradedToAdvisories,
      advisories,
    };
  }

  // Missing audit of any previously open [id] -> fail closed to owner review.
  if (previousOpen.length > 0 && parsed.missingPreviousIds.length > 0) {
    return {
      parserMode: "structured",
      effectiveRoundMode,
      verdict: "needs_owner",
      findings,
      openCount,
      resolvedCount,
      newBlockingCount,
      downgradedToAdvisories,
      advisories,
      reason: "unverifiedPreviousFindings",
    };
  }

  if (openCount === 0 && input.verdict === "approve_auto") {
    return {
      parserMode: "structured",
      effectiveRoundMode,
      verdict: "approve_auto",
      findings,
      openCount: 0,
      resolvedCount,
      newBlockingCount: 0,
      downgradedToAdvisories,
      advisories,
    };
  }

  if (openCount === 0 && input.verdict === undefined) {
    return {
      parserMode: "structured",
      effectiveRoundMode,
      verdict: undefined,
      findings,
      openCount: 0,
      resolvedCount,
      newBlockingCount: 0,
      downgradedToAdvisories,
      advisories,
    };
  }

  const finalRoundExhausted =
    input.round >= Math.max(1, input.maxRounds) && !input.maintainerTakeover;
  return {
    parserMode: "structured",
    effectiveRoundMode,
    verdict: finalRoundExhausted ? "needs_owner" : "request_changes",
    findings,
    openCount,
    resolvedCount,
    newBlockingCount,
    downgradedToAdvisories,
    advisories,
    ...(finalRoundExhausted ? { reason: "finalRoundRemainingBlockers" } : {}),
  };
}

export function formatPreviousFindingsForPrompt(
  findings: ReviewFinding[],
): string {
  const open = findings.filter((f) => f.status === "open");
  if (open.length === 0) return "- none";
  return open.map((f) => `- [${f.id}] [${f.source}] ${f.text}`).join("\n");
}
