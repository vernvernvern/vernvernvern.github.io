// The changes that the image editor makes to pixels. A picture is an ImageData, and is never changed in place.
// A mask has one number for each pixel: 0 is not selected, 255 is fully selected.
window.imagePixels = (function () {
  const copy = picture => new ImageData(new Uint8ClampedArray(picture.data), picture.width, picture.height);

  // Makes the pixels in the mask clear.
  function erase(picture, mask) {
    const out = copy(picture);
    for (let i = 0; i < mask.length; i++) if (mask[i]) out.data[i * 4 + 3] = picture.data[i * 4 + 3] * (255 - mask[i]) / 255;
    return out;
  }

  // Gives all pixels a new color. What is clear stays clear.
  function recolor(picture, [r, g, b]) {
    const out = copy(picture);
    for (let i = 0; i < out.data.length; i += 4) {
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
    }
    return out;
  }

  const swap = mask => mask.map(value => 255 - value);

  // mode: 'new', 'add' or 'remove'
  function combine(old, mask, mode) {
    if (mode === 'new' || (!old && mode === 'add')) return mask;
    if (!old) return null;
    return old.map((value, i) => (mode === 'add' ? Math.max(value, mask[i]) : Math.min(value, 255 - mask[i])));
  }

  // The smallest box around the pixels where test(i) is true, or null
  function bounds(width, height, test) {
    let [left, top, right, bottom] = [width, height, -1, -1];
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        if (!test(i)) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = y;
      }
    }
    return right < 0 ? null : { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
  }

  const content = picture => bounds(picture.width, picture.height, i => picture.data[i * 4 + 3] > 8);

  // How different a pixel is from a colour: 0 to 255. Clear pixels are all the same.
  function difference(data, i, [r, g, b, a]) {
    const at = i * 4;
    if (data[at + 3] < 8 || a < 8) return data[at + 3] < 8 && a < 8 ? 0 : 255;
    return Math.max(Math.abs(data[at] - r), Math.abs(data[at + 1] - g), Math.abs(data[at + 2] - b), Math.abs(data[at + 3] - a));
  }

  const colourAt = (data, i) => [...data.subarray(i * 4, i * 4 + 4)];

  // Selects the pixels that touch a start pixel, directly or through others, and that look like one of the colours.
  function flood({ data, width, height }, starts, colours, range) {
    const count = width * height;
    const mask = new Uint8ClampedArray(count);
    const seen = new Uint8Array(count);
    const stack = new Int32Array(count);
    let size = 0;
    const far = i => Math.min(...colours.map(colour => difference(data, i, colour)));
    const edge = [];
    const visit = i => {
      if (seen[i]) return;
      seen[i] = 1;
      if (far(i) <= range) {
        mask[i] = 255;
        stack[size++] = i;
      } else edge.push(i);
    };
    starts.forEach(visit);
    while (size) {
      const i = stack[--size];
      const x = i % width;
      if (x > 0) visit(i - 1);
      if (x < width - 1) visit(i + 1);
      if (i >= width) visit(i - width);
      if (i < count - width) visit(i + width);
    }
    // A pixel at the edge is often a mix of the two sides, so select a part of it.
    for (const i of edge) mask[i] = 255 * (1 - (far(i) - range) / (range + 24));
    return mask;
  }

  function borderOf({ width, height }) {
    const border = [];
    for (let x = 0; x < width; x++) border.push(x, (height - 1) * width + x);
    for (let y = 1; y < height - 1; y++) border.push(y * width, y * width + width - 1);
    return border;
  }

  // Finds a plain background: at most three colours that cover almost all of the border.
  // Gives { mask }, { clear: true } if the background is already clear, or null if the background is not plain.
  function plainBackground(picture, range = 26) {
    const { data } = picture;
    const border = borderOf(picture);
    const solid = border.filter(i => data[i * 4 + 3] >= 8);
    if (solid.length < border.length * 0.4) return { clear: true };
    const colours = [];
    let left = solid;
    while (colours.length < 3 && left.length > solid.length * 0.08) {
      // The most common colour, in steps of 16
      const groups = new Map();
      for (const i of left) {
        const group = colourAt(data, i).map(value => value >> 4).join();
        if (groups.has(group)) groups.get(group).push(i);
        else groups.set(group, [i]);
      }
      const [members] = [...groups.values()].sort((a, b) => b.length - a.length);
      const colour = [0, 1, 2, 3].map(c => members.reduce((sum, i) => sum + data[i * 4 + c], 0) / members.length);
      const rest = left.filter(i => difference(data, i, colour) > range);
      if (left.length - rest.length < solid.length * 0.08) break; // no common colour
      colours.push(colour);
      left = rest;
    }
    if (left.length > solid.length * 0.15) return null;
    const other = new Set(left);
    const starts = border.filter(i => !other.has(i));
    return { mask: flood(picture, starts, [...colours, [0, 0, 0, 0]], range), colour: colours[0] };
  }

  // Erases a plain background. Pixels at the edge also lose the colour of the background, so no line stays.
  function eraseBackground(picture, { mask, colour }) {
    const out = erase(picture, mask);
    for (let i = 0; i < mask.length; i++) {
      const part = mask[i] / 255;
      if (!part || part === 1) continue;
      for (let c = 0; c < 3; c++) out.data[i * 4 + c] = (picture.data[i * 4 + c] - colour[c] * part) / (1 - part);
    }
    return out;
  }

  // How much of the picture that you can see is in the mask: 0 to 1
  function share({ data }, mask) {
    let all = 0;
    let inside = 0;
    for (let i = 0; i < mask.length; i++) {
      all += data[i * 4 + 3];
      inside += data[i * 4 + 3] * mask[i] / 255;
    }
    return all ? inside / all : 0;
  }

  return { erase, recolor, swap, combine, bounds, content, flood, colourAt, plainBackground, eraseBackground, share };
})();
