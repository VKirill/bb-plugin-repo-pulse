import type { OwnerSummary } from "../../activity/index";

const CYRILLIC_RE = /\p{Script=Cyrillic}/u;
const PROVIDER_FAILURE_RE = /^\s*⚠/m;
const NOT_FOUND_404_RE = /NOT_FOUND\s*\(code\s*404\)/i;

const MAX_TEXT_FIELD_LEN = 600;
const MAX_REJECT_REPLY_EN_LEN = 1200;
const MIN_TRANSLATED_REPLY_LEN = 10;
const MAX_TRANSLATED_REPLY_LEN = 1500;

const HOLLOW_AUTO_PHRASE_RE =
  /(?:не\s+(?:принимать|объединять)[^.!?\n]*автоматически|do\s+not\s+(?:accept|merge)[^.!?\n]*automatically)/iu;
const HOLLOW_BOILERPLATE_RE =
  /(?:рекомендую|советую|не\s+принимать|не\s+объединять|отклонить|отклонять|принять|принимать|автоматически|предложени[еяю]|изменени[еяю]|это|данное|recommend|decline|reject|accept|merge|automatically|proposal|pull\s+request|\bPR\b|(?:№|#)\s*\d+)/giu;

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

function substantiveLength(text: string): number {
  return text
    .replace(HOLLOW_BOILERPLATE_RE, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim().length;
}

export function isHollowRecommendationReason(
  text: string | null | undefined,
): boolean {
  if (!text) return true;
  const trimmed = text.trim();
  if (trimmed.length < 15) return true;
  if (HOLLOW_AUTO_PHRASE_RE.test(trimmed)) return true;
  return substantiveLength(trimmed) < 12;
}

export function isQualityOwnerSummary(
  summary: OwnerSummary | null | undefined,
): summary is OwnerSummary {
  if (!summary) return false;
  if (
    substantiveLength(summary.whatChangesRu) < 10 ||
    substantiveLength(summary.whyAskRu) < 10
  ) {
    return false;
  }
  if (isHollowRecommendationReason(summary.recommendationReasonRu)) {
    return false;
  }
  if (
    summary.rejectReasonRu !== undefined &&
    isHollowRecommendationReason(summary.rejectReasonRu)
  ) {
    return false;
  }
  if (
    summary.rejectReplyEn !== undefined &&
    (CYRILLIC_RE.test(summary.rejectReplyEn) ||
      isHollowRecommendationReason(summary.rejectReplyEn))
  ) {
    return false;
  }
  return true;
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

  const ruField = (v: unknown) =>
    typeof v === "string"
      ? cleanTextField(sanitizeRussianProse(v), MAX_TEXT_FIELD_LEN)
      : undefined;
  const recommendation =
    parsed.recommendation === "accept" || parsed.recommendation === "reject"
      ? parsed.recommendation
      : undefined;
  const whatChangesRu = ruField(parsed.whatChangesRu);
  const whyAskRu = ruField(parsed.whyAskRu);
  const recommendationReasonRu = ruField(parsed.recommendationReasonRu);

  if (!recommendation || !whatChangesRu || !whyAskRu || !recommendationReasonRu) {
    return undefined;
  }

  const whatChangesEn = cleanTextField(parsed.whatChangesEn, MAX_TEXT_FIELD_LEN);
  const whyAskEn = cleanTextField(parsed.whyAskEn, MAX_TEXT_FIELD_LEN);
  const recommendationReasonEn = cleanTextField(
    parsed.recommendationReasonEn,
    MAX_TEXT_FIELD_LEN,
  );
  const rejectReasonRu = ruField(parsed.rejectReasonRu);
  if (parsed.rejectReasonRu !== undefined && !rejectReasonRu) return undefined;

  const rejectReplyEn =
    typeof parsed.rejectReplyEn === "string"
      ? cleanMultilineText(parsed.rejectReplyEn, MAX_REJECT_REPLY_EN_LEN)
      : undefined;
  if (
    parsed.rejectReplyEn !== undefined &&
    (!rejectReplyEn || CYRILLIC_RE.test(rejectReplyEn))
  ) {
    return undefined;
  }

  const summary: OwnerSummary = {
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

  return isQualityOwnerSummary(summary) ? summary : undefined;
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
