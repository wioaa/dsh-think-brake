import test from 'node:test';
import assert from 'node:assert/strict';
import { DegenerationDetector, normalizeDetectorConfig } from '../detector.js';

test('normal varied reasoning and ordinary uses of final are not flagged', () => {
  const detector = new DegenerationDetector();
  const lines = [
    'I need to check the parser first, then run the focused tests.',
    'The final result should explain what changed and what remains unverified.',
    'Earlier the server stopped responding, so I will inspect its log.',
    'Next I will compare the configuration with the deployment manifest.',
    'The cache key includes the workspace path, branch name, and schema version.',
    'A short benchmark will show whether the new loop is faster on large inputs.',
    'If the metric stays below the threshold, I will revert the optimization.',
    'Finally I will summarize the evidence and list any unresolved risks.',
  ];
  for (let i = 0; i < lines.length; i += 1) assert.equal(detector.push(`${lines[i]} `), null);
});

test('ordinary final word in prose is not mistaken for a stop marker', () => {
  const detector = new DegenerationDetector();
  const sentences = [
    'The final review covers the parser changes in detail. ',
    'One background worker stopped after the timeout elapsed. ',
    'We can inspect the final report once the test run finishes. ',
    'A second worker stopped cleanly when the queue drained. ',
    'The engineer will check the final checksum before release. ',
    'No further action is needed for the stopped process. ',
  ];
  for (let i = 0; i < sentences.length; i += 1) assert.equal(detector.push(sentences[i]), null);
});

test('highly repetitive thinking is detected across small streaming chunks', () => {
  const detector = new DegenerationDetector();
  let hit = null;
  for (let i = 0; i < 40 && !hit; i += 1) hit = detector.push('I should inspect every possibility before answering. ');
  assert.equal(hit?.reason, 'degeneration-repetition');
  assert.ok(hit.metrics.uniqueRatio <= 0.38);
  assert.ok(hit.metrics.maxOccurrences >= 4);
});

test('a repeated paragraph is detected rather than only repeated single characters', () => {
  const detector = new DegenerationDetector();
  const paragraph = 'The quick brown fox jumps over the lazy dog while the patient engineer reviews the deployment checklist and verifies every log line carefully. ';
  let hit = null;
  for (let i = 0; i < 12 && !hit; i += 1) hit = detector.push(paragraph);
  assert.equal(hit?.reason, 'degeneration-repetition');
});

test('large runs of newlines and whitespace are detected as an empty-output loop', () => {
  const detector = new DegenerationDetector();
  let hit = null;
  for (let i = 0; i < 24 && !hit; i += 1) hit = detector.push('\n\n\n');
  assert.equal(hit?.reason, 'degeneration-whitespace');
  assert.ok(hit.metrics.newlines >= 24);
  assert.ok(hit.metrics.nonWhitespace === 0);
});

test('normal code indentation and paragraphs with blank lines do not trip the whitespace guard', () => {
  const detector = new DegenerationDetector();
  const snippets = [
    'function parse(value) {\n  if (!value) return null;\n\n  return JSON.parse(value);\n}\n\n',
    'export function formatResult(input) {\n  const rows = Array.from(input);\n\n  return rows.join("\\n");\n}\n\n',
    'class Counter {\n  constructor() { this.value = 0; }\n\n  increment(step = 1) { this.value += step; }\n}\n\n',
    'const config = {\n  retries: 3,\n\n  timeoutMs: 2500,\n};\n\n',
  ];
  for (let i = 0; i < snippets.length; i += 1) assert.equal(detector.push(snippets[i]), null);
});

test('a standalone stop marker followed by continued generation triggers', () => {
  const detector = new DegenerationDetector();
  assert.equal(detector.push('The task is complete.\nfinal\n'), null);
  assert.equal(detector.push('I will now continue with more unrelated analysis. '.repeat(4)), detector.hit);
  assert.equal(detector.hit?.reason, 'degeneration-stop-marker');
  assert.equal(detector.hit?.metrics.kind, 'standalone');
});

test('a sentinel end marker followed by more output triggers', () => {
  const detector = new DegenerationDetector();
  assert.equal(detector.push('Useful answer body.\n[END]\n'), null);
  const hit = detector.push('But here comes another long stretch of non-stop generated text that should have come before the sentinel. '.repeat(2));
  assert.equal(hit?.reason, 'degeneration-stop-marker');
  assert.equal(hit.metrics.kind, 'sentinel');
});

test('a line repeating one stop marker and then continuing is detected', () => {
  const detector = new DegenerationDetector();
  const hit = detector.push('stopped stopped stopped\nUnique continuation about rivers, mountains, and music. '.repeat(3));
  assert.equal(hit?.reason, 'degeneration-stop-marker');
  assert.equal(hit.metrics.kind, 'cluster');
  assert.equal(hit.metrics.marker, 'stopped');
  assert.equal(hit.metrics.repeats, 3);
});

test('continuous bursts of one stop word still trigger the repetition guard', () => {
  const detector = new DegenerationDetector();
  const hit = detector.push('stopped '.repeat(40));
  assert.equal(hit?.reason, 'degeneration-repetition');
});

test('different ordinary stop-like words in prose or code are not counted as a repeat', () => {
  const prose = new DegenerationDetector();
  assert.equal(prose.push('The server stopped. The final build finished. Then the worker halted normally. '), null);
  const code = new DegenerationDetector();
  assert.equal(code.push('const stopped = true;\nconst final = false;\nfunction halt() {}\n'), null);
  const mixed = new DegenerationDetector();
  assert.equal(mixed.push('stopped final halt finished\n'), null);
  assert.equal(mixed.push('The task then continued with ordinary distinct implementation details. '), null);
});

test('the same final word used naturally in prose or code is not a dense marker cluster', () => {
  const prose = new DegenerationDetector();
  assert.equal(prose.push('The final result depends on the final checksum and the final review. '), null);
  const code = new DegenerationDetector();
  assert.equal(code.push('const final = normalize(final); return final; '), null);
  const operators = new DegenerationDetector();
  assert.equal(operators.push('const final = final + final; '), null);
  const ternary = new DegenerationDetector();
  assert.equal(ternary.push('return final ? final : final; '), null);
  const nested = new DegenerationDetector();
  assert.equal(nested.push('normalize(final, final, final); '), null);
  for (let i = 0; i < 8; i += 1) {
    assert.equal(prose.push(`The final report section ${i} adds a distinct explanation of background behavior. `), null);
    assert.equal(code.push(`const final${i} = normalize(final${i}); return final${i}; `), null);
  }
});

test('a plain marker-only line with repeated separators and later output is detected', () => {
  const tail = '\nUnique continuation about rivers, mountains, and music. '.repeat(3);
  for (const separator of [' ', ', ', '. ', '! ', '，']) {
    const detector = new DegenerationDetector();
    const hit = detector.push(`stopped${separator}stopped${separator}stopped${tail}`);
    assert.equal(hit?.reason, 'degeneration-stop-marker', JSON.stringify(separator));
    assert.equal(hit.metrics.kind, 'cluster');
    assert.equal(hit.metrics.marker, 'stopped');
    assert.equal(hit.metrics.repeats, 3);
  }
  const chinese = new DegenerationDetector();
  assert.equal(chinese.push(`最终答案，最终答案，最终答案${tail}`).metrics.kind, 'cluster');
  const atEnd = new DegenerationDetector();
  assert.equal(atEnd.push('stopped stopped stopped'), null, 'a marker-only line at the end is allowed to stop');
});

test('long marker-only lines are detected in one push or when continuation arrives later', () => {
  const continuation = 'Yet ordinary varied commentary continues with fresh detail about rivers, libraries, and travel. '.repeat(2);
  for (const line of ['stop '.repeat(20).trimEnd(), 'final, '.repeat(12) + 'final']) {
    const onePush = new DegenerationDetector();
    const first = onePush.push(`${line}\n${continuation}`);
    assert.equal(first?.reason, 'degeneration-stop-marker', line.slice(0, 20));
    assert.equal(first.metrics.kind, 'cluster');
    assert.equal(first.metrics.repeats, line.startsWith('stop') ? 20 : 13);
    const twoPushes = new DegenerationDetector();
    assert.equal(twoPushes.push(line), null, 'waiting to see whether the line really ends here');
    const second = twoPushes.push(`\n${continuation}`);
    assert.equal(second?.reason, 'degeneration-stop-marker', line.slice(0, 20));
    assert.equal(second.metrics.kind, 'cluster');
  }
});

test('formatted headings and inline mentions of stop markers or sentinels are not flagged', () => {
  const formatted = new DegenerationDetector();
  assert.equal(formatted.push('# Final\n\n'), null);
  assert.equal(formatted.push('**Final**\n\n'), null);
  assert.equal(formatted.push('`stopped`\n\n'), null);
  for (let i = 0; i < 6; i += 1) {
    assert.equal(formatted.push(`This ordinary explanation continues with distinct detail number ${i} about parser configuration. `), null);
  }
  const inline = new DegenerationDetector();
  assert.equal(inline.push('The tokenizer reserves <|endoftext|> as a special sentinel in its vocabulary. [END] is just text inside this inline example. '), null);
  for (let i = 0; i < 6; i += 1) {
    assert.equal(inline.push(`A normal paragraph follows with unique material ${i} and useful context for the reader. `), null);
  }
});

test('non-LF whitespace floods including spaces, tabs, CR and NBSP are detected', () => {
  for (const blank of [' '.repeat(120), '\t'.repeat(120), '\r'.repeat(120), '\u00a0'.repeat(120)]) {
    const detector = new DegenerationDetector();
    const hit = detector.push(blank);
    assert.equal(hit?.reason, 'degeneration-whitespace');
    assert.ok(hit.metrics.whitespaceChars >= 96);
    assert.equal(hit.metrics.nonWhitespace, 0);
  }
});

test('a long unique block repeated many times is detected regardless of chunk size', () => {
  const block = Array.from({ length: 700 }, (_, i) => String.fromCharCode(0x4e00 + i * 3)).join('');
  const stream = block.repeat(20);
  for (const chunkSize of [7, 100]) {
    const detector = new DegenerationDetector();
    let hit = null;
    for (let i = 0; i < stream.length && !hit; i += chunkSize) hit = detector.push(stream.slice(i, i + chunkSize));
    assert.equal(hit?.reason, 'degeneration-repetition', `chunk size ${chunkSize}`);
    assert.equal(hit.metrics.kind, 'periodic');
    assert.ok(hit.metrics.periodChars >= 690 && hit.metrics.periodChars <= 710);
  }
});

test('very long repeated blocks spanning thousands of characters are detected at the third copy', () => {
  const block = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(0x4e00 + i * 3)).join('');
  const detector = new DegenerationDetector();
  assert.equal(detector.push(block.repeat(2)), null, 'two copies are not enough to declare a loop');
  for (let i = 0; i < block.length && !detector.hit; i += 97) detector.push(block.slice(i, i + 97));
  assert.equal(detector.hit?.reason, 'degeneration-repetition');
  assert.equal(detector.hit.metrics.kind, 'periodic');
  assert.equal(detector.hit.metrics.periodChars, 3000);
});

test('a long block with many repeated footers is detected independent of chunk boundaries', () => {
  const footer = '<<<SAME-BLOCK-FOOTER-0123456789>>>';
  const chars = Array.from({ length: 1162 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 37) % 20000)));
  for (let i = 0; i < 7; i += 1) {
    const start = 24 + i * 160;
    for (let j = 0; j < footer.length; j += 1) chars[start + j] = footer[j];
  }
  const block = chars.join('');
  const stream = block.repeat(40);
  for (const chunkSize of [166, 332, 1162, stream.length]) {
    const detector = new DegenerationDetector();
    let hit = null;
    for (let i = 0; i < stream.length && !hit; i += chunkSize) hit = detector.push(stream.slice(i, i + chunkSize));
    assert.equal(hit?.reason, 'degeneration-repetition', `chunk size ${chunkSize}`);
    assert.equal(hit.metrics.kind, 'periodic');
    assert.equal(hit.metrics.periodChars, 1162);
  }
});

test('three copies are caught at the moment the third copy finishes even if prose follows in the same push', () => {
  const prose = 'The normal conclusion then explains breathing, attention, and relaxation in varied language. '.repeat(12);
  const blocks = [
    { size: 700, chunkSizes: [12, 37, 700] },
    { size: 3000, chunkSizes: [7, 37, 64, 3000] },
  ];
  for (const { size, chunkSizes } of blocks) {
    const block = Array.from({ length: size }, (_, i) => String.fromCharCode(0x4e00 + i * 3)).join('');
    const stream = block.repeat(3) + prose;
    for (const chunkSize of chunkSizes) {
      const detector = new DegenerationDetector();
      let hit = null;
      for (let i = 0; i < stream.length && !hit; i += chunkSize) hit = detector.push(stream.slice(i, i + chunkSize));
      assert.equal(hit?.reason, 'degeneration-repetition', `size ${size}, chunk ${chunkSize}`);
      assert.equal(hit.metrics.kind, 'periodic');
      assert.equal(hit.metrics.periodChars, size);
    }
  }
});

test('a stop marker at the very end is allowed because the model actually stopped', () => {
  const detector = new DegenerationDetector();
  const text = [
    'The verified build completed successfully after the path resolution fix.',
    'All focused parser tests pass, including the nested directory cases.',
    'The integration run reported no remaining schema mismatches.',
    'One optional benchmark was not executed on the second machine.',
    'The release notes should mention the cache invalidation change.',
    'No further work is needed before summarizing the outcome.',
  ].join(' ');
  assert.equal(detector.push(text), null);
  assert.equal(detector.push('\nfinal'), null);
  assert.equal(detector.hit, null);
});

test('stop words in hidden reasoning do not interrupt normal coding analysis', () => {
  const continuation = Array.from({ length: 6 }, (_, i) => `Next step ${i}: inspect component ${String.fromCharCode(0x4e00 + i * 971)} and update the state machine before rerunning the focused regression suite for variant ${i * 17}.`).join(' ');
  for (const text of [`The plan is to revise this branch.\nfinal\n${continuation}`, `Compare these states.\nstopped stopped stopped\n${continuation}`]) {
    const reasoning = new DegenerationDetector();
    assert.equal(reasoning.push(text, { channel: 'reasoning' }), null);
    assert.equal(reasoning.hit, null);
    const visible = new DegenerationDetector();
    assert.equal(visible.push(text, { channel: 'visible' })?.reason, 'degeneration-stop-marker');
  }
});

test('standalone markers in hidden reasoning cannot combine with a later visible answer', () => {
  const reasoning = new DegenerationDetector();
  assert.equal(reasoning.push('The implementation plan is ready.\nfinal\nstopped\nNeed to verify the tests next.', { channel: 'reasoning' }), null);
  const answer = [
    'Here is the verified result for the requested change.',
    'I updated the parser, added regression coverage, and ran the full suite.',
    'All checks passed, and no further edits are needed.',
    'The release notes should mention the new compatibility behavior for older configuration files.',
  ].join(' ');
  assert.ok(answer.length > 200);
  assert.equal(reasoning.push(answer, { channel: 'visible' }), null, 'hidden reasoning markers are not visible answer markers');
  assert.equal(reasoning.push('\nfinal\n' + answer, { channel: 'visible' })?.reason, 'degeneration-stop-marker', 'a real visible marker still applies');
});

test('reasoning mode still catches actual repetition and whitespace degeneration', () => {
  const repeated = new DegenerationDetector();
  let hit = null;
  for (let i = 0; i < 40 && !hit; i += 1) hit = repeated.push('I should inspect every possibility before answering. ', { channel: 'reasoning' });
  assert.equal(hit?.reason, 'degeneration-repetition');
  const blanks = new DegenerationDetector();
  assert.equal(blanks.push('\n'.repeat(120), { channel: 'reasoning' })?.reason, 'degeneration-whitespace');
});

test('large repeated blocks separated by changing gaps are detected on the third copy', () => {
  const block = Array.from({ length: 900 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 37) % 20000))).join('');
  const parts = Array.from({ length: 6 }, (_, k) => block + Array.from({ length: 100 }, (_, i) => String.fromCharCode(0x6000 + ((k * 131 + i * 17) % 20000))).join(''));
  const detector = new DegenerationDetector();
  assert.equal(detector.push(parts[0] + parts[1]), null, 'two copies are not enough');
  let hit = null;
  for (let i = 2; i < parts.length && !hit; i += 1) hit = detector.push(parts[i]);
  assert.equal(hit?.reason, 'degeneration-repetition');
  assert.equal(hit.metrics.kind, 'gap-tolerant-coverage');
  assert.ok(hit.metrics.longestRepeatedChars >= 480);
  assert.ok(hit.metrics.repeatedRatio >= 0.65);
});

test('repeated boilerplate sentences and two copies of a large block do not trigger gap coverage', () => {
  const notes = new DegenerationDetector();
  let hit = null;
  const shared = 'This shared explanatory sentence is intentionally reused across sections to keep the format consistent for reviewers.';
  for (let i = 0; i < 12 && !hit; i += 1) {
    const unique = Array.from({ length: 120 }, (_, j) => String.fromCharCode(0x4e00 + ((i * 131 + j * 17 + i * j) % 20000))).join('');
    hit = notes.push(`Review note ${i}: ${unique} ${shared} `);
  }
  assert.equal(hit, null);
  const block = Array.from({ length: 900 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 41) % 20000))).join('');
  const twice = new DegenerationDetector();
  assert.equal(twice.push(block + '第一段不同间隔'.repeat(12) + block + '第二段另一个间隔'.repeat(12)), null);
});

test('detector options are validated and once hit it stays latched', () => {
  assert.throws(() => normalizeDetectorConfig({ repeatMaxUniqueRatio: 2 }), /must be in/);
  assert.throws(() => normalizeDetectorConfig({ stopMarkers: [] }), /non-empty array/);
  assert.throws(() => normalizeDetectorConfig({ maxRecoveryAttempts: -1 }), /non-negative integer/);
  assert.throws(() => normalizeDetectorConfig({ repeatCoverageMinOccurrences: 1 }), /at least 2/);
  assert.throws(() => normalizeDetectorConfig({ longRepeatMinMatchChars: 40000 }), /must not exceed/);
  assert.throws(() => normalizeDetectorConfig({ whitespaceMinBlankChars: 400 }), /must not exceed/);
  const detector = new DegenerationDetector({ stopMarkerContinueChars: 24, maxRecoveryAttempts: 1 });
  const first = detector.push('final\n' + 'unique continuation words follow here '.repeat(3));
  assert.equal(first?.reason, 'degeneration-stop-marker');
  assert.equal(detector.push('ordinary different text afterwards'), first);
});
