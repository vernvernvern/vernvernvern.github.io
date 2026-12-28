// A worker that finds the main subject of a picture. All of the work is on this device: the picture is not sent anywhere.
// Gets { small, data, width, height }: the picture as SIDE x SIDE pixels, and in full. Both are RGBA.
// Gives { mask }: 0 to 255 for each pixel of the full picture, or null if there is no clear subject.
importScripts('vendor/onnxruntime/ort.wasm.min.js');

const SIDE = 320; // the picture size of the model
const MEAN = [0.485, 0.456, 0.406];
const SPREAD = [0.229, 0.224, 0.225];

ort.env.wasm.numThreads = 1; // more threads need page headers that GitHub Pages cannot send
ort.env.wasm.wasmPaths = new URL('vendor/onnxruntime/', location.href).href;
const model = ort.InferenceSession.create(new URL('vendor/u2netp/u2netp.onnx', location.href).href);
model.catch(() => {}); // each request gets this error too

async function findSubject(small) {
  const pixels = SIDE * SIDE;
  const input = new Float32Array(pixels * 3);
  let top = 1;
  for (let i = 0; i < small.length; i++) if (i % 4 < 3) top = Math.max(top, small[i]);
  for (let i = 0; i < pixels; i++) {
    for (let c = 0; c < 3; c++) input[c * pixels + i] = (small[i * 4 + c] / top - MEAN[c]) / SPREAD[c];
  }
  const session = await model;
  const result = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, SIDE, SIDE]) });
  return result[session.outputNames[0]].data;
}

// The mean of the square around each pixel
function blur(from, width, height, radius) {
  const rows = new Float32Array(from.length);
  const out = new Float32Array(from.length);
  const pass = (input, output, count, length, step, next) => {
    for (let line = 0; line < count; line++) {
      const start = line * next;
      let sum = 0;
      let n = 0;
      for (let i = 0; i < Math.min(radius, length); i++) { sum += input[start + i * step]; n++; }
      for (let i = 0; i < length; i++) {
        if (i + radius < length) { sum += input[start + (i + radius) * step]; n++; }
        if (i - radius > 0) { sum -= input[start + (i - radius - 1) * step]; n--; }
        output[start + i * step] = sum / n;
      }
    }
  };
  pass(from, rows, height, width, 1, width);
  pass(rows, out, width, height, width, 1);
  return out;
}

// Makes the small mask larger, then moves its soft edge to the edges in the picture (a guided filter).
function fitMask(mask, data, width, height) {
  const count = width * height;
  const large = new Float32Array(count);
  for (let y = 0; y < height; y++) {
    const v = Math.min(SIDE - 1, Math.max(0, (y + 0.5) * SIDE / height - 0.5));
    const y0 = Math.floor(v);
    const y1 = Math.min(SIDE - 1, y0 + 1);
    for (let x = 0; x < width; x++) {
      const u = Math.min(SIDE - 1, Math.max(0, (x + 0.5) * SIDE / width - 0.5));
      const x0 = Math.floor(u);
      const x1 = Math.min(SIDE - 1, x0 + 1);
      const upper = mask[y0 * SIDE + x0] * (1 - u + x0) + mask[y0 * SIDE + x1] * (u - x0);
      const lower = mask[y1 * SIDE + x0] * (1 - u + x0) + mask[y1 * SIDE + x1] * (u - x0);
      large[y * width + x] = upper * (1 - v + y0) + lower * (v - y0);
    }
  }
  const light = new Float32Array(count);
  for (let i = 0; i < count; i++) light[i] = (data[i * 4] * 0.3 + data[i * 4 + 1] * 0.59 + data[i * 4 + 2] * 0.11) / 255;
  const radius = Math.max(2, Math.round(Math.max(width, height) / 120));
  const mean = values => blur(values, width, height, radius);
  const meanLight = mean(light);
  const meanMask = mean(large);
  const a = mean(light.map((value, i) => value * large[i]));
  const b = mean(light.map(value => value * value));
  for (let i = 0; i < count; i++) {
    a[i] = (a[i] - meanLight[i] * meanMask[i]) / (b[i] - meanLight[i] * meanLight[i] + 0.0005);
    b[i] = meanMask[i] - a[i] * meanLight[i];
  }
  const slope = mean(a);
  const base = mean(b);
  const out = new Uint8ClampedArray(count);
  for (let i = 0; i < count; i++) out[i] = ((slope[i] * light[i] + base[i]) - 0.25) * 2 * 255; // a harder edge, with no thin haze
  return out;
}

onmessage = async ({ data: { small, data, width, height } }) => {
  try {
    const found = await findSubject(small);
    let low = Infinity;
    let high = 0;
    for (const value of found) { low = Math.min(low, value); high = Math.max(high, value); }
    const mask = high < 0.4 ? null : fitMask(found.map(value => (value - low) / (high - low)), data, width, height);
    postMessage({ mask }, mask ? [mask.buffer] : []);
  } catch (error) {
    postMessage({ error: String(error) });
  }
};
