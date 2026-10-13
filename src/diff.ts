export type DiffKind = "same" | "removed" | "added";

export interface DiffLine {
  text: string;
  kind: DiffKind;
}

export interface LineDiff {
  original: DiffLine[];
  copy: DiffLine[];
}

export interface WordDiffSegment {
  text: string;
  kind: DiffKind;
}

export interface WordDiff {
  original: WordDiffSegment[];
  copy: WordDiffSegment[];
}

export interface DiffHunk {
  /** Zero-based insertion point in the original file. */
  originalStart: number;
  originalLines: string[];
  copyLines: string[];
}

export type HunkResolution = "original" | "copy" | "both";

/**
 * Produces a readable line diff using the longest-common-subsequence matrix.
 * It is deliberately local and dependency-free: vault text is never sent away.
 */
export function diffLines(originalText: string, copyText: string): LineDiff {
  const left = originalText.split("\n");
  const right = copyText.split("\n");
  const matrix = Array.from({ length: left.length + 1 }, () => Array<number>(right.length + 1).fill(0));

  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      matrix[i]![j] = left[i] === right[j]
        ? matrix[i + 1]![j + 1]! + 1
        : Math.max(matrix[i + 1]![j]!, matrix[i]![j + 1]!);
    }
  }

  const original: DiffLine[] = [];
  const copy: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      original.push({ text: left[i]!, kind: "same" });
      copy.push({ text: right[j]!, kind: "same" });
      i++; j++;
    } else if (j < right.length && (i === left.length || matrix[i]![j + 1]! >= matrix[i + 1]![j]!)) {
      original.push({ text: "", kind: "same" });
      copy.push({ text: right[j]!, kind: "added" });
      j++;
    } else {
      original.push({ text: left[i]!, kind: "removed" });
      copy.push({ text: "", kind: "same" });
      i++;
    }
  }
  return { original, copy };
}

/**
 * Splits two corresponding lines into common, removed, and added fragments.
 * Keeping whitespace as tokens preserves the text exactly when it is rendered
 * back into a <pre>, while only the truly changed words receive a colour.
 */
export function diffWords(originalText: string, copyText: string): WordDiff {
  const left = tokenizeWords(originalText);
  const right = tokenizeWords(copyText);
  const matrix = Array.from({ length: left.length + 1 }, () => Array<number>(right.length + 1).fill(0));

  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      matrix[i]![j] = left[i] === right[j]
        ? matrix[i + 1]![j + 1]! + 1
        : Math.max(matrix[i + 1]![j]!, matrix[i]![j + 1]!);
    }
  }

  const original: WordDiffSegment[] = [];
  const copy: WordDiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      appendWordSegment(original, left[i]!, "same");
      appendWordSegment(copy, right[j]!, "same");
      i++; j++;
    } else if (j < right.length && (i === left.length || matrix[i]![j + 1]! >= matrix[i + 1]![j]!)) {
      appendWordSegment(copy, right[j]!, "added");
      j++;
    } else {
      appendWordSegment(original, left[i]!, "removed");
      i++;
    }
  }
  return { original, copy };
}

function tokenizeWords(text: string): string[] {
  // Whitespace belongs to the token that follows it. Treating every space as
  // a separate LCS token makes the matcher align arbitrary spaces instead of
  // meaningful words, especially when clauses are reordered.
  const tokens: string[] = text.match(/\s*(?:[\p{L}\p{N}_]+|[^\p{L}\p{N}_\s]+)/gu) ?? [];
  const consumed = tokens.join("").length;
  if (consumed < text.length) {
    const trailingWhitespace = text.slice(consumed);
    if (tokens.length) tokens[tokens.length - 1] += trailingWhitespace;
    else tokens.push(trailingWhitespace);
  }
  return tokens;
}

function appendWordSegment(segments: WordDiffSegment[], text: string, kind: DiffKind): void {
  const previous = segments[segments.length - 1];
  if (previous?.kind === kind) previous.text += text;
  else segments.push({ text, kind });
}

/** Groups adjacent changed rows into the smallest useful units for a resolver UI. */
export function createHunks(originalText: string, copyText: string): DiffHunk[] {
  const diff = diffLines(originalText, copyText);
  const hunks: DiffHunk[] = [];
  let originalLine = 0;
  let active: DiffHunk | null = null;

  for (let row = 0; row < diff.original.length; row++) {
    const left = diff.original[row]!;
    const right = diff.copy[row]!;
    const changed = left.kind !== "same" || right.kind !== "same";
    if (!changed) {
      active = null;
      // A matching empty line still occupies a position in the original.
      // Skipping it shifts every later insertion up by one line.
      originalLine++;
      continue;
    }
    if (!active) {
      active = { originalStart: originalLine, originalLines: [], copyLines: [] };
      hunks.push(active);
    }
    if (left.kind === "removed") {
      active.originalLines.push(left.text);
      originalLine++;
    }
    if (right.kind === "added") active.copyLines.push(right.text);
  }
  return hunks;
}

export function applyCopyHunks(originalText: string, hunks: DiffHunk[], useCopy: ReadonlySet<number>): string {
  return applyHunkResolutions(originalText, hunks, new Map([...useCopy].map((index) => [index, "copy"] as const)));
}

/**
 * Builds the exact text that will be written after the user's choices. This is
 * also used for the preview, so the UI never promises a result it cannot save.
 */
export function applyHunkResolutions(
  originalText: string,
  hunks: DiffHunk[],
  resolutions: ReadonlyMap<number, HunkResolution>
): string {
  const lines = originalText.split("\n");
  // Apply bottom-up so replacements above do not invalidate lower offsets.
  for (let index = hunks.length - 1; index >= 0; index--) {
    const hunk = hunks[index]!;
    const resolution = resolutions.get(index) ?? "original";
    if (resolution === "original") continue;
    const replacement = resolution === "copy"
      ? hunk.copyLines
      : [...hunk.originalLines, ...hunk.copyLines];
    lines.splice(hunk.originalStart, hunk.originalLines.length, ...replacement);
  }
  return lines.join("\n");
}
