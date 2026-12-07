/**
 * Pre-processes AI-generated Markdown text so LaTeX delimiters produced by LLMs
 * (`\[...\]` and `\(...\)`) are normalized to `remark-math` delimiters (`$$...$$` and `$...$`),
 * while preserving fenced/inline code blocks and protecting plain currency dollar signs (e.g. `$50`).
 */

interface TextSegment {
  isCode: boolean;
  text: string;
}

/**
 * Splits Markdown into code segments (fenced ``` / ~~~ blocks and inline `...` spans)
 * and regular prose segments so code examples are never mutated.
 */
function splitMarkdownCodeSegments(input: string): TextSegment[] {
  const segments: TextSegment[] = [];
  // Matches fenced code blocks (closed or unclosed at EOF during streaming) or inline backtick spans
  const codePattern = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`+[^`\n]*?`+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = codePattern.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        isCode: false,
        text: input.slice(lastIndex, match.index),
      });
    }
    segments.push({
      isCode: true,
      text: match[0],
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    segments.push({
      isCode: false,
      text: input.slice(lastIndex),
    });
  }

  return segments;
}

/**
 * Escapes ordinary currency dollar signs (such as `$50`, `$12.99`, `$50 - $100`)
 * outside `$$...$$` display math blocks so `remark-math` does not misinterpret
 * multiple currency values on the same line as LaTeX math.
 */
function escapeCurrencyDollarSigns(text: string): string {
  // Preserve $$...$$ display math blocks while scanning prose lines
  const displaySplit = text.split(/(\$\$[\s\S]*?\$\$)/g);

  return displaySplit
    .map((chunk, idx) => {
      if (idx % 2 === 1) return chunk;

      return chunk
        .split('\n')
        .map((line) => {
          let result = '';
          let i = 0;

          while (i < line.length) {
            const ch = line[i];

            if (ch === '\\' && i + 1 < line.length) {
              result += line.slice(i, i + 2);
              i += 2;
              continue;
            }

            if (ch !== '$') {
              result += ch;
              i += 1;
              continue;
            }

            // Leave $$ intact
            if (line[i + 1] === '$') {
              result += '$$';
              i += 2;
              continue;
            }

            const rest = line.slice(i + 1);
            // Match currency-style number right after $: e.g. 50, 12.50, 1,000, 50k followed by non-operator boundary
            const currencyStart = rest.match(
              /^(\d+(?:[.,]\d+)*(?:[kKmMbBtT])?)(?=[\s,.;:!?)/-]|$)/
            );

            if (!currencyStart) {
              result += '$';
              i += 1;
              continue;
            }

            // Look ahead for a potential closing unescaped single `$` on the same line
            let closingOffset = -1;
            for (let j = i + 1; j < line.length; j += 1) {
              if (line[j] === '\\') {
                j += 1;
                continue;
              }
              if (line[j] === '$') {
                if (line[j + 1] === '$') {
                  j += 1;
                  continue;
                }
                closingOffset = j;
                break;
              }
            }

            if (closingOffset === -1) {
              // No closing $ on this line: definitely currency or stray $
              result += '\\$';
              i += 1;
              continue;
            }

            const inner = line.slice(i + 1, closingOffset);
            const afterClosing = line.slice(closingOffset + 1);

            // If the closing $ itself starts another currency token like `$100`, it's a currency pair (e.g. "$50 dan $100" or "$50 - $100")
            const closingStartsCurrency = /^\d/.test(afterClosing);
            const looksLikeInlineMath =
              !closingStartsCurrency &&
              inner.trim().length > 0 &&
              !/^\s|\s$/.test(inner) &&
              (/[=^_\\<>]/.test(inner) ||
                /\s[+\-*/]\s/.test(inner) ||
                /^\d+(?:[.,]\d+)?\s*[+\-*/]\s*\d+/.test(inner));

            if (looksLikeInlineMath) {
              result += line.slice(i, closingOffset + 1);
              i = closingOffset + 1;
            } else {
              result += '\\$';
              i += 1;
            }
          }

          return result;
        })
        .join('\n');
    })
    .join('');
}

/**
 * Converts `\[ ... \]` -> `\n\n$$\n...\n$$\n\n` and `\( ... \)` -> `$...$`
 * in a non-code prose chunk.
 */
function convertLatexDelimitersInProse(prose: string): string {
  // 1. Convert block math \[ ... \] (avoiding escaped \\[)
  let output = prose.replace(/(?<!\\)\\\[([\s\S]*?)(?<!\\)\\\]/g, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return '';
    return `\n\n$$\n${trimmed}\n$$\n\n`;
  });

  // 2. Convert inline math \( ... \) (avoiding escaped \\()
  output = output.replace(/(?<!\\)\\\(([\s\S]*?)(?<!\\)\\\)/g, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return '';
    return `$${trimmed}$`;
  });

  // 3. Escape standalone currency dollar signs (e.g., $50)
  output = escapeCurrencyDollarSigns(output);

  // Clean up excessive blank lines introduced by block math normalization
  output = output.replace(/\n{3,}/g, '\n\n');

  return output;
}

export function normalizeMathDelimiters(markdown: string): string {
  if (!markdown) return '';
  const segments = splitMarkdownCodeSegments(markdown);
  return segments
    .map((segment) => (segment.isCode ? segment.text : convertLatexDelimitersInProse(segment.text)))
    .join('');
}

export function sanitizeMarkdownLinkUrl(rawUrl?: string): string | undefined {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return undefined;
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) return undefined;
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('#')
  ) {
    return trimmed;
  }
  return undefined;
}
