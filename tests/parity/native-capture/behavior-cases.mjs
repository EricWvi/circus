const example = (id, steps, files = {}, extra = {}) => ({
  id, description: id.replaceAll('-', ' '), setup: { dirs: [], files }, steps, ...extra,
});
const bash = (command, timeout) => ({ tool: 'Bash', input: { command, description: 'Check command behavior', ...(timeout ? { timeout } : {}) } });
const stop = { tool: 'TaskStop', input: { task_id: '{{TASK_ID}}' }, when: 'task' };
const find = "find . -depth -name keep -prune -o -name '*.tmp' -delete";
const guard = (name, command, profile) => ({
  ...example('bash-guard-find-' + name, [bash(command)]),
  setup: { dirs: ['keep'], files: { 'keep/probe.tmp': 'preserve' }, ...(profile ? { home_files: { '.bashrc': profile + '\n' } } : {}) },
});
const file_path = '{{CWD}}/a.txt';
const read = (extra = {}) => ({ tool: 'Read', input: { file_path, ...extra } });
const edit = (old_string, new_string) => ({ tool: 'Edit', input: { file_path, old_string, new_string } });
const text = 'alpha\nbeta\ngamma\ndelta\nepsilon\n';
const write = { tool: 'Write', input: { file_path, content: text + 'omega\n' } };
const changes = [edit('beta', 'BETA'), edit('delta', 'DELTA'), edit('gamma', 'GAMMA')];
const preview = (name, body, old, replacement) => example('edit-excerpt-' + name, [edit(old, replacement)], { 'a.txt': body });
const state = (name, steps, extra) => example('edit-visibility-' + name, steps, { 'a.txt': text }, extra);
const partial = read({ limit: 1 });
const outside = { ...changes[0], before: { write: { path: file_path, content: text + 'outside\n' } } };

export const behaviorCases = [
  guard('alias', find, "alias find='/usr/bin/find -L'"),
  guard('function', find, 'find() { /usr/bin/find "$@"; }'),
  guard('path', 'PATH=/usr/bin:/bin ' + find),
  guard('stdin', "printf 'hello\\n' | find . -maxdepth 0 -exec cat \\;"),
  guard('files0', "printf '.\\0' | find -files0-from - -maxdepth 0 -print"),
  guard('joined', "find . -maxdepth 0 -exec echo '-prune -delete' {} +"),
  guard('command', 'command find . -maxdepth 0 -exec echo -prune -delete {} +'),
  guard('empty-path', 'PATH=/nonexistent find . -maxdepth 0 -print'),
  guard('words', "find . -maxdepth 0 -exec echo x-prune -deleteX {} +"),
  ...[50, 1000].flatMap(ms => {
    const wait = ms === 50 ? '0.6' : '1.4';
    return [
      example('bash-progress-failure-' + ms, [bash('sleep ' + wait + '; echo failure; exit 2', ms)]),
      example('bash-progress-done-' + ms, [bash('printf hi; sleep ' + wait + '; echo done', ms)]),
      example('bash-progress-late-' + ms, [bash('sleep ' + (ms === 50 ? '0.3' : '1.3') + '; echo extra; sleep 5', ms), stop]),
    ];
  }),
  ...[500, 1500].map(max => example('bash-progress-cap-' + max, [bash('sleep 7', 4000), stop], {},
    { default_timeout_ms: 400, max_timeout_ms: max })),
  example('bash-progress-nul-cut', [bash("printf 'x'; head -c 29999 /dev/zero; printf 'yz'; exit 2")]),
  example('bash-progress-nul-inline', [bash('head -c 15000 /dev/zero; exit 2')]),
  example('bash-progress-nul-large', [bash("printf 'x'; head -c 29998 /dev/zero; printf 'yz'; exit 2")]),
  preview('inner', 'a\nb\nc\nd\ne\n', 'b\nc\nd', 'B\nc\nD'),
  preview('inner-whole', 'a\nb\nc', 'a\nb\nc', 'X\nb\nZ'),
  preview('new-blank', 'a\nold\nz\n', 'old', 'X\n\nY'),
  preview('curly', 'z\n'.repeat(10) + '“foo”\n' + 'z\n'.repeat(5), '"foo"', '"bar"'),
  preview('delete-tail', 'hello world\n1\n2\n3\n4', ' world', ''),
  preview('add-lf', 'a\nb\nc', 'c', 'c\n'),
  preview('extra-lf', 'a\nold\nz\n', 'old', 'new\n'),
  preview('last', 'z\n'.repeat(10) + 'q', 'q', 'Q'),
  preview('surrogate', 'x'.repeat(199) + '😀abc\nold\nz', 'old', 'new'),
  state('none', changes),
  state('limited-full', [read({ limit: 7 }), ...changes]),
  state('resume-edited', [partial, changes[0], { ...changes[1], boundary: 'resume' }, changes[2]]),
  state('resume-unread', [changes[0], { ...changes[1], boundary: 'resume' }, changes[2]]),
  state('full', [read(), ...changes]),
  state('partial', [partial, ...changes]),
  state('limited', [read({ limit: 6 }), changes[0]]),
  state('beyond', [read({ offset: 99 }), ...changes]),
  state('replace-full', [read(), partial, ...changes]),
  state('replace-partial', [partial, read(), ...changes]),
  state('write', [write, ...changes]),
  state('partial-write', [partial, write, ...changes]),
  state('outside', [read(), outside, ...changes.slice(1)]),
  state('partial-outside', [partial, outside, ...changes.slice(1)]),
  example('edit-visibility-create', [edit('', text), ...changes]),
];

// A boundary finishes a model turn before the next device call. A contiguous
// group with a reader runs inside one real general-purpose Agent invocation.
for (const boundary of ['resume', 'compact', 'clear']) {
  for (const [name, first] of [['full', read()], ['partial', partial]]) {
    behaviorCases.push(state(boundary + '-' + name, [first, { ...changes[0], boundary }, changes[1]]));
  }
}
const child = step => ({ ...step, reader: 'child' });
behaviorCases.push(
  state('main-full', [read(), child(partial), ...changes]),
  state('main-partial', [partial, child(read()), ...changes]),
  state('child-unread', [read(), child(changes[0]), child(changes[1]), changes[2]]),
  state('child-full', [partial, child(read()), child(changes[0]), child(changes[1]), changes[2]]),
  state('child-partial', [read(), child(partial), child(changes[0]), child(changes[1]), changes[2]]),
);
