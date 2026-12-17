// The upgrade scripts enumerate cases before installing capture dependencies.
export async function imageSetup({ name, width, height, bytes }) {
  const { default: sharp } = await import('sharp');
  let image = sharp({ create: { width, height, channels: 3, background: '#539ada' } });
  if (name === 'quality.jpg') {
    // Seeded RGB noise at maximum quality crosses the byte limit without resizing.
    const pixels = Buffer.alloc(width * height * 3);
    let state = 1;
    for (let i = 0; i < pixels.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      pixels[i] = state >>> 24;
    }
    image = sharp(pixels, { raw: { width, height, channels: 3 } });
  }
  const format = name.split('.').at(-1);
  const data = await image.toFormat(format, {
    png: { palette: true, colours: 2 }, jpg: { quality: 100, chromaSubsampling: '4:4:4' },
    webp: { lossless: true }, gif: {},
  }[format]).toBuffer();
  const actual = await sharp(data).metadata();
  if (actual.width !== width || actual.height !== height) throw Error('Unexpected raster dimensions');
  if (name === 'quality.jpg' && data.length <= 512000) throw Error('JPEG too small');
  // Extend the same complete PNG with zeroes to isolate the encoded byte boundary.
  return { files: { [name]: { base64: data.toString('base64') } }, dirs: [],
    ...(bytes && { sparse: { [name]: bytes } }) };
}

function read(name, width, height, bytes) {
  return {
    id: 'read-imgsize-' + name.replace('.', '-'),
    description: `Read ${name} at ${width}x${height}` + (bytes ? ` padded to ${bytes} bytes` : ''),
    image: { name, width, height, bytes },
    steps: [{ tool: 'Read', input: { file_path: '{{CWD}}/' + name } }],
  };
}

const nearSquare = [
  read('square.png', 2000, 2000),
  read('square.webp', 3000, 3000),
  read('below.png', 1932, 1932),
  read('above.png', 1933, 1933),
  read('wide-below.png', 2000, 1848),
  read('wide-above.png', 2000, 1849),
];

export const imageSizeCases = [
  read('landscape.png', 4000, 3000),
  read('portrait.jpg', 3000, 4000),
  read('edge.png', 2001, 1000),
  read('landscape.gif', 4000, 3000),
  read('limit.png', 320, 240, 512000),
  read('over.png', 320, 240, 512001),
  read('quality.jpg', 424, 424),
  ...nearSquare,
  ...nearSquare.map(c => ({ ...c, id: c.id + '-sonnet55', model: 'claude-sonnet-5-5' })),
];
