export function stripCodeFences(text: string): string {
  let result = "";
  let position = 0;
  let fence: { character: string; length: number } | undefined;

  while (position < text.length) {
    const rest = text.slice(position);
    const lineBreak = /\r\n|\n|\r/.exec(rest);
    const contentEnd = lineBreak ? position + lineBreak.index : text.length;
    const line = text.slice(position, contentEnd);
    const lineEnding = lineBreak?.[0] ?? "";
    const nextPosition = contentEnd + lineEnding.length;

    if (fence) {
      const closingFence = new RegExp(
        `^ {0,3}${fence.character}{${fence.length},}\\s*$`,
      );
      if (closingFence.test(line)) fence = undefined;
    } else {
      const openingFence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (openingFence) {
        fence = {
          character: openingFence[1][0],
          length: openingFence[1].length,
        };
      } else {
        result += line + lineEnding;
      }
    }

    position = nextPosition;
  }

  return result;
}

export function hasAifGateResultBlock(
  text: string | null | undefined,
): boolean {
  return text
    ? /^[ ]{0,3}(?:`{3,}|~{3,})aif-gate-result\b/m.test(text)
    : false;
}

type ReviewVerdict = "approve_auto" | "request_changes" | "needs_owner";
type CompletionResult = "done" | "rejected";
type PrCompletionResult =
  | CompletionResult
  | "feedback_sent"
  | "ready"
  | "needs_fix";

function lastMarker<T extends string>(
  text: string | null | undefined,
  pattern: RegExp,
): T | undefined {
  if (text == null) return undefined;
  const matches = [...stripCodeFences(text).matchAll(pattern)];
  return matches.at(-1)?.[1] as T | undefined;
}

export function parseReviewVerdict(
  text: string | null | undefined,
): ReviewVerdict | undefined {
  return lastMarker<ReviewVerdict>(
    text,
    /^REPO_PULSE_VERDICT:\s*(approve_auto|request_changes|needs_owner)\s*$/gm,
  );
}

export function completion(
  text: string | null | undefined,
): CompletionResult | undefined {
  return lastMarker<CompletionResult>(
    text,
    /^REPO_PULSE_RESULT:\s*(done|rejected)\s*$/gm,
  );
}

export function prCompletion(
  text: string | null | undefined,
): PrCompletionResult | undefined {
  return lastMarker<PrCompletionResult>(
    text,
    /^REPO_PULSE_RESULT:\s*(done|rejected|feedback_sent|ready|needs_fix)\s*$/gm,
  );
}
