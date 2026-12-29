import type { AssistantMessage } from '@moonshot-ai/core/llm/message';
import type { FinishInfo } from '@moonshot-ai/core/llm/response';

type ParsedCompactionSummary =
  | { readonly ok: true; readonly summary: string; readonly rawText: string }
  | { readonly ok: false; readonly reason: 'empty' | 'tool_calls' | 'malformed_summary' };

export function parseCompactionSummary(
  message: AssistantMessage,
  finish: FinishInfo | undefined,
): ParsedCompactionSummary {
  if (message.toolCalls.length > 0 || finish?.finishReason === 'tool_calls') {
    return { ok: false, reason: 'tool_calls' };
  }
  const rawText = message.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
    .trim();
  if (rawText.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  const leadingOpen = /^<summary>\s*/i.exec(rawText);
  if (leadingOpen !== null) {
    const lastClose = findLastClosingSummaryTag(rawText, leadingOpen[0].length);
    const summary = rawText
      .slice(leadingOpen[0].length, lastClose < 0 ? rawText.length : lastClose)
      .trim();
    if (summary.length === 0) return { ok: false, reason: 'malformed_summary' };
    return { ok: true, summary, rawText };
  }
  const trailingClose = /<\/summary>$/i.exec(rawText);
  if (trailingClose !== null) {
    const lineOpen = /(?:^|\r?\n)[ \t]*<summary>\s*/i.exec(rawText);
    if (lineOpen !== null && lineOpen.index + lineOpen[0].length <= trailingClose.index) {
      const summary = rawText
        .slice(lineOpen.index + lineOpen[0].length, trailingClose.index)
        .trim();
      if (summary.length === 0) return { ok: false, reason: 'malformed_summary' };
      return { ok: true, summary, rawText };
    }
  }
  const standaloneOpen = /\r?\n<summary>[ \t]*(?:\r?\n|$)/i.exec(rawText);
  if (
    standaloneOpen !== null &&
    !isInsideMarkdownFence(rawText, standaloneOpen.index) &&
    findLastClosingSummaryTag(rawText, standaloneOpen.index + standaloneOpen[0].length) < 0
  ) {
    const summary = rawText.slice(standaloneOpen.index + standaloneOpen[0].length).trim();
    if (summary.length === 0) return { ok: false, reason: 'malformed_summary' };
    return { ok: true, summary, rawText };
  }
  return { ok: true, summary: rawText, rawText };
}

function findLastClosingSummaryTag(text: string, fromIndex: number): number {
  const index = text.toLowerCase().lastIndexOf('</summary>');
  return index >= fromIndex ? index : -1;
}

function isInsideMarkdownFence(text: string, position: number): boolean {
  const fences = text.slice(0, position).match(/^ {0,3}(?:```|~~~)/gm);
  return fences !== null && fences.length % 2 === 1;
}
