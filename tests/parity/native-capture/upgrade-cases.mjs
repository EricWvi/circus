const bash = (command, extra = {}) => ({ tool: 'Bash', input: { command, description: 'Check background command behavior', ...extra } });
const stop = { tool: 'TaskStop', input: { task_id: '{{TASK_ID}}' }, when: 'task' };
const file_path = '{{CWD}}/a.txt';
const read = { tool: 'Read', input: { file_path } };
const write = { tool: 'Write', input: { file_path, content: 'new\n' } };
const edit = (old_string, new_string, replace_all = false) => ({ tool: 'Edit', input: { file_path, old_string, new_string, replace_all } });
const binary = bytes => ({ base64: Buffer.from(bytes).toString('base64') });
const example = (id, steps, content) => ({
  id, description: id.replaceAll('-', ' '), setup: { files: content === undefined ? {} : { 'a.txt': content }, dirs: [] }, steps,
});
const odd = binary([255, 254, 97, 0, 98]);
const le = Buffer.from('alpha beta gamma\nsecond line\n', 'utf16le');
export const upgradeCases = [
  { ...example('write-interrupted-read', [read, write], 'original\n'), interrupt_read: true },
  example('read-utf16le-no-bom', [read], binary(le)),
  example('read-utf16be-no-bom', [read], binary(Buffer.from(le).swap16())),
  example('read-truncated-utf8', [read], binary([97, 98, 0xe2, 0x82])),
  example('edit-odd-utf16le', [read, edit('a', 'c')], odd),
  example('write-odd-utf16le', [read, write], odd),
  example('edit-mixed-multiline', [read, edit('b\nc', 'B\nC\nD')], 'a\r\nb\nc\r\nd'),
  example('edit-mixed-all', [read, edit('a\nb', 'X\nY', true)], 'a\r\nb\na\nb\r\n'),
  example('bash-timeout-ms', [bash('sleep 1', { timeout: 50 })]),
  { ...example('bash-default-background-timeout', [bash('echo started; sleep 10', { timeout: 1000 }), stop]), background_timeout_ms: 3600000 },
  { ...example('bash-above-foreground-max', [bash('echo started; sleep 10', { timeout: 4000 }), stop]), default_timeout_ms: 500, max_timeout_ms: 1000 },
];
for (const [length, marker] of [[1000, ''], [1001, ''], [1200, '😀']]) {
  for (const finish of [false, true]) {
    const prefix = (finish ? 'sleep 1' : 'sleep 60') + ' # ' + marker;
    const command = prefix.padEnd(length - 4, 'x') + 'TAIL';
    upgradeCases.push(example(`bash-long-${finish ? 'complete' : 'stop'}-${length}`,
      [{ tool: 'Bash', input: { command, run_in_background: true } }, finish ? bash('sleep 2') : stop]));
  }
}

for (const [name, replacement] of [['leading', 'a\nB\nC'], ['middle', 'A\nb\nC'], ['trailing', 'A\nB\nc'], ['delete', 'a\nc'], ['all', 'a\nB\nc']]) {
  const raw = 'a\r\nb\nc\r\nd';
  upgradeCases.push(example('edit-context-' + name, [read, edit('a\nb\nc', replacement, name === 'all')],
    name === 'all' ? raw + '\na\nb\r\nc\nd' : raw));
}
for (const [name, text] of [['greek', 'aΩΩ'], ['cyrillic', 'aПривет'], ['mixed', 'hello Αντίο\n']]) {
  for (const order of ['le', 'be']) {
    const bytes = Buffer.from(text, 'utf16le');
    const ranged = { tool: 'Read', input: { file_path, limit: 1 } };
    upgradeCases.push(example('read-unmarked-' + order + '-' + name, [ranged, read, edit('a', 'X'), write],
      binary(order === 'le' ? bytes : bytes.swap16())));
  }
}
for (const finish of [false, true]) {
  const prefix = finish ? 'Background command "' : '';
  const suffix = finish ? '" completed (exit code 0)' : '';
  const command = ((finish ? 'sleep 1' : 'sleep 60') + ' # ').padEnd(499 - prefix.length, 'x') + '😀' +
    'y'.repeat(249) + '😀' + 'z'.repeat(299 - suffix.length);
  upgradeCases.push(example('bash-long-' + (finish ? 'complete' : 'stop') + '-cuts',
    [{ tool: 'Bash', input: { command, run_in_background: true } }, finish ? bash('sleep 2') : stop]));
}

// Preserve the exact input terminators. A single-line match can anchor
// either side of an insertion, including a copy of the following line.
for (const [name, raw, oldText, newText] of [
  ['insert-after-lf', 'a\nb\r\nc\r\n', 'a\nb\nc', 'a\nX\nb\nc'],
  ['insert-after-crlf', 'a\r\nb\nc\r\nd', 'a\nb\nc', 'a\nX\nb\nc'],
  ['insert-before-first', 'a\nb\r\nc\r\n', 'a', 'X\na'],
  ['insert-before-anchor', 'a\r\nb\nc\n', 'a', 'x\na'],
  ['insert-after-anchor', 'a\r\nb\nc\n', 'a', 'a\nb'],
  ['insert-before-middle', 'a\nb\r\nc\r\nd', 'b', 'X\nb'],
  ['insert-after-last', 'a\r\nb\r\nc\nd', 'd', 'd\nX'],
  ['duplicate-first', 'a\r\na\nb\r\n', 'a\na\nb', 'a\nb'],
  ['duplicate-mixed', 'x\r\nx\ny\r\nz\n', 'x\nx\ny', 'x\ny'],
  ['duplicate-blank', 'a\n\r\n\nb\n', 'a\n\n\nb', 'a\n\nb'],
  ['swap', 'a\r\nb\nc\r\nd', 'a\nb', 'b\na'],
  ['swap-reverse', 'a\nb\r\nc\r\nd', 'a\nb', 'b\na'],
  ['insert-copy-next', 'a\nb\r\nc\r\nd', 'a', 'a\nb'],
  ['insert-before-crlf', 'a\r\nb\nc\r\nd', 'a', 'X\na'],
  ['swap-final', 'a\r\nb\nc\r\nd', 'c\nd', 'd\nc'],
]) {
  upgradeCases.push(example('edit-align-' + name, [read, edit(oldText, newText)], raw));
}

// Exercise the advertised Read default, including files beyond the old line
// count. The fake token endpoint keeps its normal fixed usage.
for (const lines of [2001, 25001]) {
  upgradeCases.push(example('read-default-lines-' + lines, [read], 'a\n'.repeat(lines)));
}
upgradeCases.push(
  example('edit-unseen-partial', [edit('et', 'ET')], 'alpha\nbeta\ngamma\n'),
  example('edit-unseen-multiple', [edit('old', 'new', true)], 'a\nold\nb\nold\nc\n'),
  example('edit-unseen-whole', [edit('old', 'new')], 'old\n'),
  example('edit-unseen-delete', [edit('old', '')], 'a\nold\nb\n'),
  example('edit-unseen-limit', [edit('item', 'entry', true)], Array.from({ length: 40 }, (_, i) => 'item' + i).join('\n')),
  example('bash-guard-find-prune', [bash('find . -name keep -prune -o -name never -delete')], 'untouched\n'),
  example('bash-nul-output', [bash("printf 'left\\0right\\n'")]),
  example('bash-timeout-round', [bash('sleep 6', { timeout: 1500 }), stop]),
  example('bash-timeout-short', [bash('sleep 4', { timeout: 50 }), stop]),
);
