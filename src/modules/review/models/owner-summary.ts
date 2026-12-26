import type { OwnerSummary } from "../../activity/index";
import { stripCodeFences } from "./marker-parser";

const CYRILLIC_RE = /\p{Script=Cyrillic}/u;
const PROVIDER_FAILURE_RE = /^\s*⚠/m;
const NOT_FOUND_404_RE = /NOT_FOUND\s*\(code\s*404\)/i;

const MAX_TEXT_FIELD_LEN = 600;
const MAX_REJECT_REPLY_EN_LEN = 1200;
const MIN_TRANSLATED_REPLY_LEN = 10;
const MAX_TRANSLATED_REPLY_LEN = 1500;

function redactPathToken(token: string): string {
  const trailing = /[.,:;!?]+$/.exec(token)?.[0] ?? "";
  return `[redacted-path]${trailing}`;
}

function redactSensitiveText(text: string): string {
  return text
    .replace(
      /\bAuthorization:\s*\S+(?:\s+\S+)?/gi,
      "Authorization: [redacted]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bthr_[a-z0-9]+\b/gi, "[redacted]")
    .replace(
      /(^|[\s(`"'\[])(\/(?:Users|home|tmp|private\/tmp)\/[^\s`"'()\[\]{}<>,;]+)/g,
      (_match, prefix: string, pathToken: string) =>
        `${prefix}${redactPathToken(pathToken)}`,
    )
    .replace(/\b[A-Za-z]:\\[^\s`"'()\[\]{}<>,;]+/g, (pathToken: string) =>
      redactPathToken(pathToken),
    );
}

function cleanTextField(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = redactSensitiveText(value).replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

function cleanMultilineText(
  value: unknown,
  maxLen: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = redactSensitiveText(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

function extractLastFencedBlock(
  text: string,
  infoName: string,
): string | undefined {
  const lines = text.split(/\r?\n/);
  const target = infoName.toLowerCase();
  let inBlock = false;
  let fenceChar = "";
  let fenceLen = 0;
  let matching = false;
  let buffer: string[] = [];
  let lastMatch: string | undefined;

  for (const line of lines) {
    if (!inBlock) {
      const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (open) {
        inBlock = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        const info = open[2].trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        matching = info === target;
        buffer = [];
      }
    } else {
      const close = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (close.test(line)) {
        if (matching) lastMatch = buffer.join("\n");
        inBlock = false;
        matching = false;
        buffer = [];
      } else if (matching) {
        buffer.push(line);
      }
    }
  }

  return lastMatch;
}

export function parseOwnerSummary(
  text: string | null | undefined,
  headSha: string,
): OwnerSummary | undefined {
  if (!text) return undefined;
  const block = extractLastFencedBlock(text, "owner-summary");
  if (!block) return undefined;

  let raw: unknown;
  try {
    raw = JSON.parse(block.trim());
  } catch {
    return undefined;
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const parsed = raw as Record<string, unknown>;

  const recommendation =
    parsed.recommendation === "accept" || parsed.recommendation === "reject"
      ? parsed.recommendation
      : undefined;
  const whatChangesRu = cleanTextField(
    typeof parsed.whatChangesRu === "string"
      ? sanitizeRussianProse(parsed.whatChangesRu)
      : undefined,
    MAX_TEXT_FIELD_LEN,
  );
  const whyAskRu = cleanTextField(
    typeof parsed.whyAskRu === "string"
      ? sanitizeRussianProse(parsed.whyAskRu)
      : undefined,
    MAX_TEXT_FIELD_LEN,
  );
  const recommendationReasonRu = cleanTextField(
    typeof parsed.recommendationReasonRu === "string"
      ? sanitizeRussianProse(parsed.recommendationReasonRu)
      : undefined,
    MAX_TEXT_FIELD_LEN,
  );

  if (
    !recommendation ||
    !whatChangesRu ||
    !whyAskRu ||
    !recommendationReasonRu
  ) {
    return undefined;
  }

  const whatChangesEn = cleanTextField(
    parsed.whatChangesEn,
    MAX_TEXT_FIELD_LEN,
  );
  const whyAskEn = cleanTextField(parsed.whyAskEn, MAX_TEXT_FIELD_LEN);
  const recommendationReasonEn = cleanTextField(
    parsed.recommendationReasonEn,
    MAX_TEXT_FIELD_LEN,
  );
  const rejectReasonRu = cleanTextField(
    typeof parsed.rejectReasonRu === "string"
      ? sanitizeRussianProse(parsed.rejectReasonRu)
      : undefined,
    MAX_TEXT_FIELD_LEN,
  );
  const rawRejectReplyEn = cleanMultilineText(
    parsed.rejectReplyEn,
    MAX_REJECT_REPLY_EN_LEN,
  );
  const rejectReplyEn =
    rawRejectReplyEn && !CYRILLIC_RE.test(rawRejectReplyEn)
      ? rawRejectReplyEn
      : undefined;

  return {
    forSha: headSha,
    whatChangesRu,
    ...(whatChangesEn ? { whatChangesEn } : {}),
    whyAskRu,
    ...(whyAskEn ? { whyAskEn } : {}),
    recommendation,
    recommendationReasonRu,
    ...(recommendationReasonEn ? { recommendationReasonEn } : {}),
    ...(rejectReasonRu ? { rejectReasonRu } : {}),
    ...(rejectReplyEn ? { rejectReplyEn } : {}),
  };
}

function sanitizeRussianProse(text: string): string {
  return redactSensitiveText(text)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\bPR\s*#\d+\b/gi, "это предложение")
    .replace(/\bPR\b/gi, "предложение")
    .replace(/\bCI\b/gi, "автоматические проверки")
    .replace(/\bcheckout\b/gi, "локальная копия")
    .replace(/(?<!\p{L})ревью\p{L}*/giu, "проверка")
    .replace(/(?<!\p{L})блокер\p{L}*/giu, "препятствие")
    .replace(/(?<!\p{L})коммит\p{L}*/giu, "изменение")
    .replace(/\s+/g, " ")
    .trim();
}

function capitalizeFirst(text: string): string {
  if (!text) return text;
  return text[0].toUpperCase() + text.slice(1);
}

function ensureTerminalPunctuation(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

const LEGACY_REJECT_RE =
  /рекомендую[^.\n]*(?:отклон|не\s+объединя|не\s+принима|не\s+встраива|оставить[^.\n]*отдельн)/iu;
const LEGACY_ACCEPT_RE =
  /рекомендую[^.\n]*(?:приня|встро|объедини|добав)/iu;
const LEGACY_BOILERPLATE_RE =
  /^(?:REPO_PULSE_(?:VERDICT|RESULT):|Проверку\s+кода\s+остановил|Комментариев\s+на\s+GitHub\s+не\s+оставлял)/iu;
const LEGACY_INLINE_BOILERPLATE_RE =
  /(?:Проверку\s+кода\s+остановил[^.\n]*\.?|Комментариев\s+на\s+GitHub\s+не\s+оставлял[^.\n]*\.?)/giu;
const LEGACY_WHY_ASK_RE = /^Нужно\s+ваше\s+решение\s*:\s*(.+)$/iu;
const LEGACY_WHAT_CHANGES_BULLET_RE =
  /^(?:Предложение\s+добавляет|Предлагает|Добавляет|Изменяет|Меняет)(?!\p{L})/iu;
const LEGACY_RECOMMEND_PREFIX_RE = /^рекомендую(?!\p{L})/iu;

function cleanRecommendationLine(line: string): string {
  return line
    .replace(/\s+и\s+не\s+объединять[^.\n]*автоматически/iu, "")
    .replace(/\s+и\s+не\s+объединять\s+это\s+предложение/iu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseLegacyOwnerSummary(
  text: string | null | undefined,
  headSha: string,
): OwnerSummary | undefined {
  if (!text) return undefined;

  const structured = parseOwnerSummary(text, headSha);
  if (structured) return structured;

  const stripped = stripCodeFences(text);
  const rawLines = stripped
    .split(/\r?\n/)
    .map((line) => line.replace(LEGACY_INLINE_BOILERPLATE_RE, "").trim())
    .filter((line) => line.length > 0 && !LEGACY_BOILERPLATE_RE.test(line));

  if (rawLines.length === 0) return undefined;

  const cleanedLines = rawLines.map((line) => {
    const bulletMatch = /^[-*•]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      return { isBullet: true, text: sanitizeRussianProse(bulletMatch[1]) };
    }
    return { isBullet: false, text: sanitizeRussianProse(line) };
  });

  const nonEmptyLines = cleanedLines.filter((entry) => entry.text.length > 0);
  if (nonEmptyLines.length === 0) return undefined;

  const fullCleaned = nonEmptyLines.map((entry) => entry.text).join("\n");
  const recommendation: OwnerSummary["recommendation"] | undefined =
    LEGACY_REJECT_RE.test(fullCleaned)
      ? "reject"
      : LEGACY_ACCEPT_RE.test(fullCleaned)
        ? "accept"
        : undefined;

  if (!recommendation) return undefined;

  let whyAskRu: string | undefined;
  const bullets: string[] = [];
  const proseLines: string[] = [];

  for (const entry of nonEmptyLines) {
    const whyMatch = LEGACY_WHY_ASK_RE.exec(entry.text);
    if (whyMatch) {
      whyAskRu = cleanTextField(
        capitalizeFirst(whyMatch[1].trim()),
        MAX_TEXT_FIELD_LEN,
      );
      continue;
    }
    if (entry.isBullet) {
      bullets.push(entry.text);
    } else {
      proseLines.push(entry.text);
    }
  }

  let whatChangesIndex = bullets.findIndex((line) =>
    LEGACY_WHAT_CHANGES_BULLET_RE.test(line),
  );
  let whatChangesRu: string | undefined;

  if (whatChangesIndex >= 0) {
    whatChangesRu = cleanTextField(
      bullets[whatChangesIndex],
      MAX_TEXT_FIELD_LEN,
    );
  } else {
    const fallbackProse = proseLines.find(
      (line) => !LEGACY_RECOMMEND_PREFIX_RE.test(line),
    );
    if (fallbackProse) {
      whatChangesRu = cleanTextField(fallbackProse, MAX_TEXT_FIELD_LEN);
    }
  }

  if (!whatChangesRu) return undefined;

  const remainingBullets = bullets.filter((_, idx) => idx !== whatChangesIndex);
  const recLine = proseLines.find((line) =>
    LEGACY_RECOMMEND_PREFIX_RE.test(line),
  );
  const cleanedRecLine = recLine
    ? ensureTerminalPunctuation(cleanRecommendationLine(recLine))
    : "";

  const reasonParts = [
    ...(cleanedRecLine ? [cleanedRecLine] : []),
    ...remainingBullets.map(ensureTerminalPunctuation),
  ].filter(Boolean);

  const recommendationReasonRu = cleanTextField(
    reasonParts.join(" "),
    MAX_TEXT_FIELD_LEN,
  );
  if (!recommendationReasonRu) return undefined;

  const finalWhyAskRu =
    whyAskRu ??
    "Нужно решить, стоит ли добавлять эту возможность в плагин.";

  return {
    forSha: headSha,
    whatChangesRu,
    whyAskRu: finalWhyAskRu,
    recommendation,
    recommendationReasonRu,
    ...(recommendation === "reject"
      ? { rejectReasonRu: recommendationReasonRu }
      : {}),
  };
}

function unwrapOuterCodeFence(text: string): string {
  const trimmed = text.trim();
  const match =
    /^(`{3,}|~{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\1\s*$/.exec(trimmed);
  return match ? match[2].trim() : trimmed;
}

function unwrapOuterQuotes(text: string): string {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("«") && trimmed.endsWith("»"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseTranslatedRejectReply(
  text: string | null | undefined,
): string | undefined {
  if (!text) return undefined;
  if (PROVIDER_FAILURE_RE.test(text) || NOT_FOUND_404_RE.test(text)) {
    return undefined;
  }

  const fenced = extractLastFencedBlock(text, "reject-reply-en");
  const candidate =
    fenced !== undefined
      ? fenced.trim()
      : unwrapOuterQuotes(unwrapOuterCodeFence(text));

  if (!candidate) return undefined;
  if (PROVIDER_FAILURE_RE.test(candidate) || NOT_FOUND_404_RE.test(candidate)) {
    return undefined;
  }
  if (CYRILLIC_RE.test(candidate)) return undefined;

  const cleaned = cleanMultilineText(candidate, MAX_TRANSLATED_REPLY_LEN + 1);
  if (!cleaned) return undefined;
  if (
    cleaned.length < MIN_TRANSLATED_REPLY_LEN ||
    cleaned.length > MAX_TRANSLATED_REPLY_LEN
  ) {
    return undefined;
  }
  if (CYRILLIC_RE.test(cleaned)) return undefined;

  return cleaned;
}

type ProtectedCategory = "workflows" | "packages" | "secrets" | "other";

function classifyProtectedFile(file: string): ProtectedCategory {
  const normalized = file.replace(/\\/g, "/").trim();
  if (/(?:^|\/)\.github\/workflows\//i.test(normalized)) return "workflows";
  if (
    /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i.test(
      normalized,
    )
  ) {
    return "packages";
  }
  if (/(?:^|\/)(?:\.npmrc|\.env(?:\.[^/]+)?)$/i.test(normalized)) {
    return "secrets";
  }
  return "other";
}

function joinList(items: string[], conjunction: string): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} ${conjunction} ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items[items.length - 1]}`;
}

export function describeProtectedPathsRisk(
  files: readonly string[],
  locale: "en" | "ru",
): string {
  const seen = new Set<ProtectedCategory>();
  for (const file of files) {
    if (file.trim()) seen.add(classifyProtectedFile(file));
  }
  if (seen.size === 0) seen.add("other");

  const order: ProtectedCategory[] = [
    "workflows",
    "packages",
    "secrets",
    "other",
  ];
  const ordered = order.filter((cat) => seen.has(cat));

  if (locale === "ru") {
    const labels: Record<ProtectedCategory, string> = {
      workflows: "автоматические проверки и публикацию плагина",
      packages: "список библиотек и команд запуска плагина",
      secrets: "ключи доступа и настройки среды",
      other: "важные служебные файлы плагина",
    };
    const parts = ordered.map((cat) => labels[cat]);
    return `Изменения затрагивают ${joinList(parts, "и")}. Автоматическое принятие отключено, чтобы посторонний код не получил лишние права.`;
  }

  const labels: Record<ProtectedCategory, string> = {
    workflows: "automated checks and plugin publishing",
    packages: "plugin dependencies and startup commands",
    secrets: "access keys and environment settings",
    other: "sensitive plugin configuration files",
  };
  const parts = ordered.map((cat) => labels[cat]);
  return `These changes touch ${joinList(parts, "and")}. Automatic acceptance is paused so external code cannot gain extra permissions.`;
}
