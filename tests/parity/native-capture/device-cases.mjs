const scenario = (id, setup, ...steps) => ({ id, description: id.split('-').join(' '), setup: { dirs: [], files: {}, ...setup }, steps });
const bash = (command, extra = {}) => ({ tool: 'Bash', input: { command, ...extra } });
const read = (name, extra = {}) => ({ tool: 'Read', input: { file_path: '{{CWD}}/' + name, ...extra } });
function notebook(name, cells, options = {}, prefix = '') {
  const text = prefix + JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: { language_info: { name: 'python' } }, cells });
  const fill = text.match(/x{256,}/)?.[0];
  const setup = fill
    ? { generate: { path: 'a.ipynb', size: fill.length, byte: 'x', fragments: text.split(fill) } }
    : { files: { 'a.ipynb': text } };
  return scenario('read-notebook-' + name, setup, read('a.ipynb', options));
}
const code = { cell_type: 'code', source: ['x = 1\n', 'x'], execution_count: 1, metadata: {}, outputs: [] };
const stream = { output_type: 'stream', name: 'stdout', text: ['a\n', 'b\n'] };
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const tools = {
  Bash: { command: 'true' }, Read: { file_path: 'a' }, Write: { file_path: 'a', content: 'ok' },
  Edit: { file_path: 'a', old_string: 'a', new_string: 'b' }, TaskStop: { task_id: 'missing' },
};
export const deviceCases = [
  ...[
    ['quote', '{"a":"x\\u0022y"}', 'x"y', 'z"y'],
    ['html', '{"html":"\\u003cb\\u003e"}', '"<b>"', '"<i>"'],
    ['angle', '{"s":"\\u003c"}', '<', '"'],
    ['backslashes', '{"s":"\\\\u003c"}', '<', 'x'],
    ['location', '{"a":"\\u003c","b":"<"}', '<', 'X'],
    ['space', 'abc', 'abc', 'x '],
  ].map(([name, content, old_string, new_string]) => scenario('edit-literal-' + name,
    { files: { 'file.json': content } }, read('file.json'),
    { tool: 'Edit', input: { file_path: '{{CWD}}/file.json', old_string, new_string } })),
  ...[649, 650].map(n => notebook('stream-count-' + n,
    Array(n).fill({ ...code, outputs: [{ ...stream, text: 'x'.repeat(256) }] }), { limit: 1 })),
  ...Object.entries({
    bin: 'set -- /bin; env rm -ri "$@" </dev/null',
    lib: 'cd / && rm -ri lib </dev/null',
    lib64: 'set -- /lib64; env rm -ri "$@" </dev/null',
    sbin: 'set -- /sbin; env rm -ri "$@" </dev/null',
  }).map(([name, command]) => scenario('bash-guard-system-' + name, {}, bash(command))),
  scenario('read-notebook-stream-html', { generate: {
    path: 'a.ipynb', size: 5 * 1024 * 1024, byte: 'x',
    fragments: JSON.stringify({ cells: Array(4).fill({ ...code, outputs: [
      { output_type: 'display_data', data: { 'text/html': '@HTML@', 'text/plain': '<Figure>' } },
    ] }) }).split('@HTML@'),
  } }, read('a.ipynb')),
  ...[{}, { limit: 1 }].map(options => notebook('stream-' + (options.limit ? 'slice' : 'size'),
    Array(660).fill({ ...code, outputs: [{ ...stream, text: 'x'.repeat(256) }] }), options)),
  ...Object.entries({ short: '5000', minus: -1, fractional: '1.5', wide: 2 ** 32, high: 2 ** 53 })
    .map(([name, timeout]) => scenario('validation-numeric-timeout-' + name, {}, bash(Number(timeout) < 2 ? 'sleep 0.2' : 'true', { timeout }))),
  ...Object.entries({ max: 2 ** 32, low: -1, negative: '-1.5', huge: 2 ** 53 - 1 })
    .map(([name, offset]) => scenario('validation-numeric-existing-' + name, { files: { a: 'ok' } }, read('a', { offset }))),
  ...[10000, 10001].map(n => notebook('budget-text-' + n, [{ ...code, outputs: [{ ...stream, text: '中'.repeat(n) }] }])),
  ...[108, 109].map(n => notebook('budget-png-' + n, [{ ...code, outputs: Array(n).fill({ output_type: 'display_data', data: { 'image/png': picture } }) }])),
  notebook('budget-index', [code, { ...code, id: 'log', outputs: [{ ...stream, text: 'x'.repeat(10001) }] }]),
  ...Object.entries({ spaces: ' 2 ', sign: '+3', zero: '03', dot: '.5', trailing: '3.', negative: '-1.5', two: 2, both: 2 ** 53 })
    .map(([name, offset]) => scenario('validation-numeric-' + name, {}, { tool: 'Read', input: { file_path: 'a', offset, limit: 2 ** 53 } })),
  ...Object.entries({ spaces: ' 2 ', sign: '+3', zero: '03', dot: '.5', trailing: '3.', negative: '-1.5', too: '9007199254740992' })
    .map(([name, offset]) => scenario('validation-numeric-single-' + name, {}, { tool: 'Read', input: { file_path: 'a', offset } })),
  ...Object.entries({
    python: "python3 - <<'PY'\nprint((3+4) / 2)\nPY",
    variable: "python3 - <<'EOF'\nx = ((1 + 2) * 3)\nprint(x)\nEOF",
    c: "cat > a.c <<'EOF'\nif ((a & b) == 0) return;\nEOF",
    js: "cat <<'EOF'\nxs.map((n) => n*n)\nf((a) => a)(1)\nEOF",
    literal: "cat <<'EOF'\n$(whoami\nEOF",
    escaped: 'echo \\$(not',
  }).map(([name, command]) => scenario('bash-syntax-' + name, {}, bash(command))),
  ...Object.entries({ usr: '/usr', tmp: '/tmp', parent: '${HOME%/*}' }).flatMap(([name, target]) =>
    ['', '/'].map(slash => scenario('bash-guard-symlink-' + name + (slash ? '-slash' : ''), {},
      bash(`ln -s "${target}" link && rm ${slash ? '-ri ' : ''}-- link${slash} </dev/null`),
      bash('if test -L link; then echo retained; else echo removed; fi')))),
  scenario('bash-guard-path-bin', {}, bash('touch a; p=$(type -P rm); PATH="${p%/*}" "$p" a')),
  scenario('bash-guard-path-before', {}, bash('touch a; p=$(type -P rm); PATH="/bin:${p%/*}" "$p" a')),
  ...Object.entries({
    stream: [{ ...stream, text: 'x'.repeat(20000) }],
    huge: [{ ...stream, text: 'x'.repeat(300000) }],
    html: [{ output_type: 'display_data', data: { 'text/html': 'x'.repeat(300000), 'text/plain': 'short' } }],
    images: Array(300).fill({ output_type: 'display_data', data: { 'image/png': picture } }),
    many: Array(300).fill({ ...stream, text: 'a' }),
    pair: Array(2).fill({ ...stream, text: 'x'.repeat(6000) }),
  }).map(([name, outputs]) => notebook('budget-' + name, [{ ...code, outputs }])),
  ...Object.entries({ fraction: '1.5', high: 2 ** 53, low: -(2 ** 53), wide: 2 ** 32, string: '3', exponent: '1e3' })
    .map(([name, offset]) => scenario('validation-numeric-' + name, {}, { tool: 'Read', input: { file_path: 'a', offset } })),
  ...[
    ['read-offset', 'Read', {file_path:'a',offset:'wrong'}],
    ['read-negative', 'Read', {file_path:'a',limit:-1}],
    ['read-fraction', 'Read', {file_path:'a',offset:1.5}],
    ['bash-timeout', 'Bash', {command:'true',timeout:'wrong'}],
    ['write-multiple', 'Write', {file_path:null,one:1,two:2}],
    ['edit-bool', 'Edit', {file_path:'a',old_string:'x',new_string:'y',replace_all:1}],
    ['taskstop-empty', 'TaskStop', {task_id:''}],
  ].map(([name,tool,input])=>scenario('validation-' + name, {}, { tool, input })),
  ...Object.entries(tools).flatMap(([tool, args]) => Object.entries({
    missing: {}, type: { ...args, [Object.keys(args)[0]]: 42 }, unknown: { ...args, extra: true },
  }).map(([kind, input]) => scenario('validation-' + tool.toLowerCase() + '-' + kind, {}, { tool, input }))),
  notebook('mixed', [{ cell_type: 'markdown', source: ['# Title\n'], id: 'intro' }, { ...code, id: 'test', outputs: [
    stream, { output_type: 'execute_result', data: { 'text/plain': ['result\n', 'value'] } },
    { output_type: 'error', ename: 'Error', evalue: 'bad', traceback: ['line 1', '\x1b[31mline 2\x1b[0m'] },
    { output_type: 'display_data', data: { 'image/png': picture, 'text/plain': 'chart' } },
  ] }, { cell_type: 'raw', source: 'end' }]),
  notebook('bom', [code], {}, '\ufeff'),
  notebook('unknown', [{ ...code, outputs: [{ output_type: 'unknown' }, { output_type: 'display_data', data: {} }, { output_type: 'stream', text: '' }] }]),
  notebook('empty', []),
  notebook('range', [code, code, code], { offset: 2, limit: 1 }),
  notebook('large', Array.from({length: 80}, (_, i) => ({ ...code, source: String(i) + 'x'.repeat(4000) }))),
  notebook('slice', Array.from({length: 80}, (_, i) => ({ ...code, source: String(i) + 'x'.repeat(4000) })), {offset: 2, limit: 1}),
  notebook('outputs', [{ ...code, outputs: [{output_type:'display_data',data:{}}, {output_type:'stream',text:''}, {output_type:'display_data',data:{'text/html':'html'}}] }]),
  notebook('image', [{ ...code, outputs: [{output_type:'display_data',data:{'image/png':picture}}, stream] }]),
  ...['offset','limit','past','multi'].map(name => notebook('big-' + name, Array.from({length: 4}, (_,i) => ({ ...code, source: String(i)+'x'.repeat(66000) })), ({offset:{offset:3},limit:{limit:1},past:{offset:9,limit:1},multi:{offset:2,limit:2}})[name])),
  notebook('text', [{ ...code, outputs: [stream, stream] },code]),
  notebook('unknown-many', [{ ...code, outputs: [{output_type:'x'},{output_type:'y'}] }]),
  notebook('big-full', Array.from({length: 4}, (_,i) => ({ ...code, source: String(i)+'x'.repeat(66000) })), {offset:1,limit:4}),
  notebook('many', Array.from({length: 3000}, () => code)),
  notebook('markdown', [{ cell_type:'markdown', source:'abc' }, { cell_type:'code',source:'1',outputs:[{output_type:'error',ename:'Oops',evalue:'bad'}]}]),
  notebook('parts', [{ ...code, source: 'x'.repeat(40000), outputs: [stream] }, code]),
  scenario('read-notebook-broken', { files: { 'a.ipynb': '{' } }, read('a.ipynb')),
  scenario('edit-unicode-missing', { files: { a: 'abc' } }, read('a'),
    { tool: 'Edit', input: { file_path: '{{CWD}}/a', old_string: '中文', new_string: 'Bé' } }),
  ...Object.entries({
    'exit-large': "head -c 31000 /dev/zero | tr '\\0' a; exit 7",
    'exit-medium': "head -c 15000 /dev/zero | tr '\\0' a; exit 7",
    'control-del': 'echo a\x7f', 'control-esc': 'echo a\x1b', 'control-tab': 'echo a\tb',
    'exit-boundary': 'printf "%011012d" 0; exit 2', 'exit-over': 'printf "%011013d" 0; exit 2',
    'exit-tail': "head -c 50000 /dev/zero | tr '\\0' a; echo END; exit 3",
    'exit-long': "head -c 10001 /dev/zero | tr '\\0' x; exit 2",
    'exit-cjk': "printf '中%.0s' {1..11000}; exit 2",
    'control-cr': 'echo a\r\necho b', 'control-bell': 'echo a\x07',
    'r5-unterminated-subst': 'test $(echo 1 = 2',
    'r8-hd-in-subst-two-ops': 'x=$(cat <<A <<B\na\nA\nb\nB\n); grep x missing',
    'r8-hd-two-ops-subst-then-ls': 'x=$(cat <<A <<B\na\nA\nb\nB\n); ls',
    'r8-subshell-nested-nospace': '((cd missing && grep x) )',
    'r8-subst-arith-like-subshell': 'test $((echo 1) ) = 2',
    'guard-allowed': 'touch disposable && rm -f disposable && rm -f && echo ok',
    'guard-hidden': 'set -- "$HOME"/.[!.]*; env rm -ri "$@" </dev/null',
    'guard-dirs': 'set -- "$HOME"/*/; env rm -ri "$@" </dev/null',
    'guard-single': 'set -- "$HOME"/one; env rm -f -- "$@" && echo ok',
    'guard-link': 'ln -s "$HOME" link && rm -- link && echo ok',
    'guard-mixed': 'touch keep; set -- keep "$HOME"; env rm -ri "$@" </dev/null',
    'guard-home': 'set -- "$HOME"; env rm -ri "$@" </dev/null',
    'guard-parent': 'p="${HOME%/*}"; rm -ri "$p" </dev/null',
    'guard-system': 'set -- /usr; env rm -ri "$@" </dev/null',
    'guard-glob': 'set -- "$HOME"/*; env rm -ri "$@" </dev/null',
  }).map(([id, command]) => scenario('bash-' + id, { home_files: ({
    'guard-glob': { a: 'a', b: 'b' },
    'guard-hidden': { '.one': 'a', '.two': 'b' },
    'guard-dirs': { 'one/a': 'a', 'two/b': 'b', extra: 'c' },
    'guard-single': { one: 'a' },
  })[id] }, bash(command))),
];
