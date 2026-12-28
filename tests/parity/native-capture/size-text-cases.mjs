export function sizeTextCase(size, multiline = false, name = `probe-${size}`) {
  return {
    id: `read-size-text-${name}${multiline ? '-lines' : ''}`,
    description: `Default Read size text for exactly ${size} bytes, ${multiline ? '100-byte lines including LF and a possible partial last line' : 'one x line without LF'}.`,
    setup: { files: {}, dirs: [], generate: { path: 'size.txt', byte: 'x', size, newline: false, ...(multiline ? { line_bytes: 100 } : {}) } },
    steps: [{ tool: 'Read', input: { file_path: '{{CWD}}/size.txt' } }],
  };
}

// Exact total-file-byte boundary established by measure-size-text.mjs.
export const sizeTextCases = [
  sizeTextCase(1310720, false, 'mb-half-up'),
  sizeTextCase(10485759, false, 'boundary-real'),
  sizeTextCase(10485760, false, 'boundary-bounded'),
];

// Equal-length markers reduce variation. Keep probes on both stable sides of the warning.
export function contextCase(size, multiline) {
  return { ...sizeTextCase(size, multiline), id: 'read-size-text-' + (multiline ? 'lines' : 'probe') + '-' + String(size).padStart(7, '0') };
}

for (const size of [1398400, 1398600, 1399008, 1399009]) {
  sizeTextCases.push(contextCase(size, false), contextCase(size, true));
}
