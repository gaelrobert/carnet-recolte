/* Redrawing the photo removes its hidden metadata, including any GPS position. */
import { crc32 } from './zip.js';

const MAX_SIDE = 2048;
const THUMB_SIDE = 360;
const CHECK_SIDE = 512;
// Calibrated on 220 real apple photos: no sharp photo fell below BLUR_LIMIT.
const BLUR_LIMIT = 14;
const DARK_LIMIT = 55;
const BRIGHT_LIMIT = 215;
const CLIPPED_LIMIT = 0.3;

/* Finding the apple, set on 25 real photos (2026-11-30): on a table, in a hand's shadow, on black
   leather, and the user's own bad shots. The apple is the largest patch whose colour differs from
   the photo's edges. Good photos had it at most 0.14 from the middle and at least 0.77 wide; the
   off-centre ones were 0.22 to 0.33 from the middle, and a far one 0.35 wide (shares of the
   photo's short side, which is also the square Pomologue keeps). */
const FIND_SIDE = 128; // long side of the copy searched
const EDGE_BAND = 3; // pixels at the edges of that copy taken as the background
// Darker pixels count as background: their colour is mostly noise. A deep red apple in shadow
// sits around 40, so the limit stays well below that.
const DIM_VALUE = 25;
const COLOUR_GAP = 0.11; // colour distance from the background; lower lets hand shadows in
const MIN_SIZE = 0.2; // a smaller patch is not taken for an apple (a reflection, say)
const MIN_SOLID = 0.5; // share of its bounding box an apple fills (a disc fills 0.79)
const OFF_CENTRE = 0.18;
const FAR_SIZE = 0.5;
// The apple's own brightness, so a dark background or a deep red skin is not called dark.
// The darkest good apple measured 56 (deep red, in a hand's shadow); the dark shots 31.
const APPLE_DARK = 45;

async function decode(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch (_) {
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext('2d').drawImage(image, 0, 0);
      return canvas;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

function resized(source, width, height, side) {
  const scale = Math.min(1, side / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d', { willReadFrequently: side === CHECK_SIDE });
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const toJpeg = (canvas, quality) => new Promise((resolve, reject) => {
  canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode'))), 'image/jpeg', quality);
});

/* Halves the picture until it fits, so every browser averages pixels rather than skipping some. */
function shrink(source, side) {
  let current = source;
  while (Math.max(current.width, current.height) > side) {
    const scale = Math.max(0.5, side / Math.max(current.width, current.height));
    const next = document.createElement('canvas');
    next.width = Math.max(1, Math.round(current.width * scale));
    next.height = Math.max(1, Math.round(current.height * scale));
    const context = next.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    context.drawImage(current, 0, 0, next.width, next.height);
    current = next;
  }
  return current;
}

function median(values) {
  const sorted = Float32Array.from(values).sort();
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/* Where the apple is: its middle's offset from the photo's middle and its width, as shares of the
   photo's short side, how much of its bounding box it fills, and how bright it is. Null when
   nothing stands out from the edges. */
export function findApple(canvas) {
  const small = shrink(canvas, FIND_SIDE);
  const { width, height } = small;
  const { data } = small.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height);
  const count = width * height;
  const value = new Uint8Array(count);
  const chroma = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const sum = Math.max(1, r + g + b);
    value[i] = Math.max(r, g, b);
    chroma[i * 3] = r / sum;
    chroma[i * 3 + 1] = g / sum;
    chroma[i * 3 + 2] = b / sum;
  }

  // The background's colour: the median of the lit pixels along the edges.
  const edge = [[], [], []];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inner = y >= EDGE_BAND && y < height - EDGE_BAND && x >= EDGE_BAND && x < width - EDGE_BAND;
      const i = y * width + x;
      if (inner || value[i] < DIM_VALUE) continue;
      for (let c = 0; c < 3; c += 1) edge[c].push(chroma[i * 3 + c]);
    }
  }
  const background = edge[0].length > 20 ? edge.map(median) : [1 / 3, 1 / 3, 1 / 3];
  const differs = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    const distance = Math.hypot(chroma[i * 3] - background[0], chroma[i * 3 + 1] - background[1], chroma[i * 3 + 2] - background[2]);
    differs[i] = value[i] >= DIM_VALUE && distance > COLOUR_GAP ? 1 : 0;
  }

  // The largest patch of touching pixels that differ.
  const region = new Int32Array(count);
  const queue = new Int32Array(count);
  let best = 0;
  let bestSize = 0;
  let label = 0;
  const flood = (start, accept, mark) => {
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    mark(start);
    while (head < tail) {
      const i = queue[head++];
      const x = i % width;
      const neighbours = [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width];
      for (const j of neighbours) {
        if (j >= 0 && j < count && accept(j)) {
          mark(j);
          queue[tail++] = j;
        }
      }
    }
    return tail;
  };
  for (let i = 0; i < count; i += 1) {
    if (!differs[i] || region[i]) continue;
    label += 1;
    const id = label;
    const size = flood(i, (j) => differs[j] && !region[j], (j) => { region[j] = id; });
    if (size > bestSize) { best = id; bestSize = size; }
  }
  if (!best) return null;

  // Fill its holes (the stem's hollow, a highlight): whatever the edges cannot reach is inside.
  const outside = new Uint8Array(count);
  const open = (j) => region[j] !== best && !outside[j];
  for (let i = 0; i < count; i += 1) {
    const x = i % width;
    const y = (i - x) / width;
    const onEdge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
    if (onEdge && open(i)) flood(i, open, (j) => { outside[j] = 1; });
  }
  let area = 0;
  let sumX = 0;
  let sumY = 0;
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  const shades = [];
  for (let i = 0; i < count; i += 1) {
    if (outside[i]) continue;
    const x = i % width;
    const y = (i - x) / width;
    area += 1;
    sumX += x;
    sumY += y;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    shades.push(value[i]);
  }
  const side = Math.min(width, height);
  const sorted = Uint8Array.from(shades).sort();
  return {
    dx: (sumX / area + 0.5 - width / 2) / side,
    dy: (sumY / area + 0.5 - height / 2) / side,
    size: Math.max(right - left + 1, bottom - top + 1) / side,
    solid: area / ((right - left + 1) * (bottom - top + 1)),
    value: sorted[Math.floor((sorted.length - 1) * 0.75)],
  };
}

export function analyse(canvas) {
  const { width, height } = canvas;
  const { data } = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height);
  const grey = new Float32Array(width * height);
  let sum = 0;
  let clipped = 0;
  for (let i = 0; i < grey.length; i += 1) {
    const value = data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114;
    grey[i] = value;
    sum += value;
    if (value < 8 || value > 248) clipped += 1;
  }
  const left = Math.floor(width * 0.2);
  const right = Math.floor(width * 0.8);
  const top = Math.floor(height * 0.2);
  const bottom = Math.floor(height * 0.8);
  let count = 0;
  let mean = 0;
  let square = 0;
  for (let y = Math.max(top, 1); y < Math.min(bottom, height - 1); y += 1) {
    for (let x = Math.max(left, 1); x < Math.min(right, width - 1); x += 1) {
      const at = y * width + x;
      const value = 4 * grey[at] - grey[at - 1] - grey[at + 1] - grey[at - width] - grey[at + width];
      mean += value;
      square += value * value;
      count += 1;
    }
  }
  const sharpness = count ? square / count - (mean / count) ** 2 : 0;
  const brightness = sum / grey.length;
  const clippedShare = clipped / grey.length;
  const apple = findApple(canvas);
  const found = apple && apple.size >= MIN_SIZE && apple.solid >= MIN_SOLID;
  const warnings = [];
  // Framing first: it is the commonest fault, and the first warning is the one read.
  if (found && Math.max(Math.abs(apple.dx), Math.abs(apple.dy)) > OFF_CENTRE) warnings.push('offcentre');
  else if (found && apple.size < FAR_SIZE) warnings.push('far');
  if (found ? apple.value < APPLE_DARK : brightness < DARK_LIMIT) warnings.push('dark');
  else if (brightness > BRIGHT_LIMIT || clippedShare > CLIPPED_LIMIT) warnings.push('bright');
  if (sharpness < BLUR_LIMIT) warnings.push('blurry');
  const round = (number) => Math.round(number * 100) / 100;
  return {
    sharpness: Math.round(sharpness * 10) / 10,
    brightness: Math.round(brightness),
    // Kept with the photo and in backups, so the limits can be checked again on more photos.
    framing: found
      ? { found: true, dx: round(apple.dx), dy: round(apple.dy), size: round(apple.size), value: apple.value }
      : { found: false },
    warnings,
  };
}

export async function processPhoto(file) {
  const source = await decode(file);
  const width = source.width;
  const height = source.height;
  try {
    const full = resized(source, width, height, MAX_SIDE);
    const blob = await toJpeg(full, 0.92);
    const thumb = await toJpeg(resized(full, full.width, full.height, THUMB_SIDE), 0.78);
    const quality = analyse(resized(full, full.width, full.height, CHECK_SIDE));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { blob, thumb, width: full.width, height: full.height, size: blob.size, crc: crc32(bytes), ...quality };
  } finally {
    source.close?.();
  }
}
