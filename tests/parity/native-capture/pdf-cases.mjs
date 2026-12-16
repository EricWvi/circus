// ASCII only, so string offsets are PDF byte offsets.
export function pdf(count) {
  let data = '%PDF-1.4\n';
  const offsets = [];
  function object(body) {
    offsets.push(String(data.length).padStart(10, '0'));
    data += `${offsets.length} 0 obj\n${body}\nendobj\n`;
  }
  object('<< /Type /Catalog /Pages 2 0 R >>');
  const kids = Array.from({ length: count }, (_, i) => `${4 + 2*i} 0 R`);
  object(`<< /Type /Pages /Count ${count} /Kids [${kids.join(' ')}] /MediaBox [0 0 72 72] /Resources << /Font << /F 3 0 R >> >> >>`);
  object('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let i = 1; i <= count; i++) {
    object(`<< /Type /Page /Parent 2 0 R /Contents ${3 + 2*i} 0 R >>`);
    const stream = `BT /F 10 Tf 8 32 Td (Page ${i}) Tj ET\n`;
    object(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  }
  const size = offsets.length + 1;
  return data + `xref\n0 ${size}\n0000000000 65535 f \n` +
    offsets.map(offset => offset + ' 00000 n \n').join('') +
    `trailer\n<< /Root 1 0 R /Size ${size} >>\nstartxref\n${data.length}\n%%EOF\n`;
}

const read = (path, pages) => ({ tool: 'Read', input: { file_path: '{{CWD}}/' + path, ...(pages === undefined ? {} : { pages }) } });
function scenario(name, files, steps, sparse) {
  return { id: 'read-pdf-' + name, description: 'PDF ' + name, recordPDF: true,
    setup: { files, dirs: [], sparse }, steps };
}

// Fixed one-page PyPDF encrypted sample (password "test"). Keep the salt stable.
const locked = { base64: 'JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPGY4ZTllMWVhNzE+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKPj4KL01lZGlhQm94IFsgMC4wIDAuMCA3MiA3MiBdCi9QYXJlbnQgMiAwIFIKPj4KZW5kb2JqCjUgMCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPGJhZGFkMWU4NjQ0MjY5OTQyNzExNmQzZTVkNTI3MWJjODBhMjc4MTRmYzVlODBmODE1ZWZlZWY4MzkzNTRjNWY+Ci9VIDxkYjJiMTRhMDI1ZDMyMzNiNzE1OWI2OWI4NGVkNmMyODI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwNTkgMDAwMDAgbiAKMDAwMDAwMDExOCAwMDAwMCBuIAowMDAwMDAwMTY3IDAwMDAwIG4gCjAwMDAwMDAyNTkgMDAwMDAgbiAKdHJhaWxlcgo8PAovU2l6ZSA2Ci9Sb290IDMgMCBSCi9JbmZvIDEgMCBSCi9JRCBbIDw2MDM5YzRmYTU5MGMxZTMwNTZiZTY0NWU0YTE2YjQ3Nj4gPDYwMzljNGZhNTkwYzFlMzA1NmJlNjQ1ZTRhMTZiNDc2PiBdCi9FbmNyeXB0IDUgMCBSCj4+CnN0YXJ0eHJlZgo0NzQKJSVFT0YK' };
const small = { 'a.pdf': pdf(3) };
export const pdfCases = [
  scenario('pages', small, [undefined, '2', '1-2', ' 01 - 1, 3 ', '2-6', '1-20', '5', '5-6'].map(p => read('a.pdf', p))),
  scenario('invalid', small, ['0', '-2', '2-', '3-1', '2,1', '1-2,2', 'a', '1-21', '1-19,21-22', '1000000000'].map(p => read('a.pdf', p))),
  scenario('count', { 'ten.pdf': pdf(10), 'many.PDF': pdf(21) },
    [read('ten.pdf'), read('many.PDF'), read('many.PDF', '21'), read('many.PDF', '22')]),
  scenario('extension', { 'a.txt': pdf(1), 'b.txt': 'hello', 'bad.pdf': 'prefix%PDF-1.4', 'empty.pdf': '' },
    [read('a.txt', '1'), read('b.txt', '2'), read('b.txt', 'bad'), read('bad.pdf'), read('bad.pdf', '1'), read('empty.pdf')]),
  scenario('corrupt', { 'a.pdf': '%PDF-1.4\nbad', 'locked.pdf': locked },
    [read('a.pdf'), read('a.pdf', '1'), read('locked.pdf'), read('locked.pdf', '1')]),
  { ...scenario('missing', small, [read('a.pdf', '1')]), recordPDF: 'missing' },
  ...[20, 100].flatMap(mb => [0, 1].map(extra => scenario(`size-${mb}-${extra}`, small,
    [read('a.pdf', mb === 100 ? '1' : undefined)], { 'a.pdf': mb * 1048576 + extra }))),
  { ...scenario('type', {}, [read('a.pdf', 2)]), id: 'validation-pdf-type' },
];
