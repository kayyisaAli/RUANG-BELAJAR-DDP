import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMathDelimiters,
  sanitizeMarkdownLinkUrl,
} from './markdownMath';

test('normalizeMathDelimiters converts \\(...\\) and \\[...\\] into remark-math delimiters accurately', () => {
  const input = String.raw`Persamaan kuadrat inline \(\frac{a}{b} + c\) dan block: \[x^2 + y^2 = r^2\] selesai.`;
  const normalized = normalizeMathDelimiters(input);

  assert.ok(normalized.includes(String.raw`$\frac{a}{b} + c$`));
  assert.ok(normalized.includes('\n\n$$\nx^2 + y^2 = r^2\n$$\n\n'));
});

test('normalizeMathDelimiters trims whitespace inside \\(...\\) so inline math always parses', () => {
  const input = String.raw`Nilai \( y = mx + b \) dan himpunan \( \{1, 2, 3\} \).`;
  const normalized = normalizeMathDelimiters(input);
  assert.equal(normalized, String.raw`Nilai $y = mx + b$ dan himpunan $\{1, 2, 3\}$.`);
});

test('normalizeMathDelimiters preserves fenced code blocks and inline code spans verbatim', () => {
  const input = [
    'Berikut contoh regex dan array:',
    '```ts',
    'const price = "$50";',
    String.raw`const pattern = /\(a + b\)/;`,
    'const idx = arr[0];',
    String.raw`const block = "\[x^2\]";`,
    '```',
    'Gunakan inline code `const s = "\\(x\\)"` dan rumus nyata \\(x^2\\).',
  ].join('\n');

  const normalized = normalizeMathDelimiters(input);
  assert.ok(normalized.includes('const price = "$50";'));
  assert.ok(normalized.includes(String.raw`const pattern = /\(a + b\)/;`));
  assert.ok(normalized.includes(String.raw`const block = "\[x^2\]";`));
  assert.ok(normalized.includes('`const s = "\\(x\\)"`'));
  assert.ok(normalized.includes('rumus nyata $x^2$.'));
});

test('normalizeMathDelimiters escapes ordinary currency dollar signs without breaking genuine math', () => {
  assert.equal(normalizeMathDelimiters('Harga buku ini $50.'), 'Harga buku ini \\$50.');
  assert.equal(
    normalizeMathDelimiters('Kisaran biaya antara $50 dan $100 per bulan.'),
    'Kisaran biaya antara \\$50 dan \\$100 per bulan.'
  );
  assert.equal(
    normalizeMathDelimiters('Biaya paket $50 - $100 USD.'),
    'Biaya paket \\$50 - \\$100 USD.'
  );

  // Genuine inline & display math with numbers must NOT be escaped
  assert.equal(
    normalizeMathDelimiters('Hitung $2x + 3 = 11$, $1/2$-nya, dan $2 + 3 = 5$.'),
    'Hitung $2x + 3 = 11$, $1/2$-nya, dan $2 + 3 = 5$.'
  );
  assert.equal(
    normalizeMathDelimiters('Biaya rata-rata $50/orang.'),
    'Biaya rata-rata \\$50/orang.'
  );
  assert.equal(
    normalizeMathDelimiters('$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$'),
    '$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$'
  );
});

test('sanitizeMarkdownLinkUrl blocks dangerous javascript/data schemes and allows safe links', () => {
  assert.equal(sanitizeMarkdownLinkUrl('https://scele.cs.ui.ac.id'), 'https://scele.cs.ui.ac.id');
  assert.equal(sanitizeMarkdownLinkUrl('/sesi/abc'), '/sesi/abc');
  assert.equal(sanitizeMarkdownLinkUrl('javascript:alert(1)'), undefined);
  assert.equal(sanitizeMarkdownLinkUrl('data:text/html,hi'), undefined);
});
