(function () {
  const { GithubError, readKey } = window.soundboardGithub;
  const { makeLabel } = window.soundboardNames;
  const {
    SIZE, ImageError, readList, urlOf, saveToSite, browserStore, readAll, keep, readKept, newTime,
    shrink, toBlob, transferSource, clipboardSource, openSource,
  } = window.soundboardPictures;
  const pixels = window.imagePixels;
  const WORK_SIZE = 1600; // px, the longest side while you edit: a phone closes the page if it uses too much memory
  const HISTORY_BYTES = 150e6;
  const MODEL_SIDE = 320; // the same as in js/image-editor-subject.js
  const GRIP = 26; // px on the screen: how near a press must be to move an edge of the frame
  const MAX_ZOOM = 12;
  const $ = id => document.getElementById(id);

  // ---------- State ----------

  let picture = null;   // an ImageData. Each change makes a new one.
  let mask = null;      // the selected pixels, or null
  let kept = null;      // the picture that was last opened, saved or downloaded
  let undo = [];
  let redo = [];
  let tool = 'crop';
  let mode = 'new';
  let shape = 'round';  // the eraser
  let pointer = null;   // where to show the outline of the eraser on the stage
  let frame = null;     // the crop frame, in pixels of the picture: { x, y, w, h }
  let view = { scale: 1, x: 0, y: 0 }; // where the picture is on the stage
  let fit = true;       // show all of the picture
  let busy = false;
  let targetChosen = false; // the person chose the key, and did not open its image
  let opening = null;   // the newest picture that is being opened
  const keys = new Map(); // sound file name -> { label, art, site, local }

  const stage = $('stage');
  const pen = stage.getContext('2d');
  const canvasOf = image => {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d').putImageData(image, 0, 0);
    return canvas;
  };
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const unsaved = () => picture !== kept;

  // The message is on the screen at the top. When that is out of view, also show it at the bottom of the window.
  let toastTimer = 0;
  function say(text) {
    $('message').textContent = text;
    $('toast').textContent = text;
    $('toast').hidden = $('message').getBoundingClientRect().bottom > 0;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function hide() {
      if (busy) toastTimer = setTimeout(hide, 1000);
      else $('toast').hidden = true;
    }, 6000);
  }

  // ---------- Screen ----------

  let shown = null;     // the picture as a canvas
  let overlay = null;   // the mask as a canvas
  let drawnMask = null;
  let previewTimer = 0;

  // Red and white stripes, so that you can see the selection on each colour
  function drawMask() {
    const { width, height } = picture;
    const image = new ImageData(width, height);
    const out = new Uint32Array(image.data.buffer); // ABGR
    const stripe = Math.max(2, Math.round(Math.max(width, height) / 90));
    const inside = i => mask[i] > 127;
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        if (!inside(i)) continue;
        const edge = !x || !y || x === width - 1 || y === height - 1
          || !inside(i - 1) || !inside(i + 1) || !inside(i - width) || !inside(i + width);
        out[i] = edge ? 0xff1c26d9 : Math.floor((x + y) / stripe) % 2 ? 0x8c1c26d9 : 0x66ffffff;
      }
    }
    return canvasOf(image);
  }

  function fitView() {
    const margin = 14; // room for the grips of the frame
    const [width, height] = [stage.clientWidth, stage.clientHeight];
    const scale = Math.min((width - margin * 2) / picture.width, (height - margin * 2) / picture.height, 4);
    return { scale, x: (width - picture.width * scale) / 2, y: (height - picture.height * scale) / 2 };
  }

  // Keeps the picture on the stage. In the direction where all of it fits, it stays in the middle.
  function moveView(scale, x, y) {
    const all = fitView();
    scale = clamp(scale, all.scale, Math.max(all.scale, MAX_ZOOM));
    fit = scale <= all.scale;
    if (fit) { view = all; return; }
    const place = (at, room, size) => (size <= room ? (room - size) / 2 : clamp(at, room - size - 14, 14));
    view = { scale, x: place(x, stage.clientWidth, picture.width * scale), y: place(y, stage.clientHeight, picture.height * scale) };
  }

  function zoomAt(factor, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    if (!picture) return;
    const scale = clamp(view.scale * factor, fitView().scale, MAX_ZOOM);
    moveView(scale, x - (x - view.x) * scale / view.scale, y - (y - view.y) * scale / view.scale);
    refresh();
  }

  function draw() {
    const ratio = window.devicePixelRatio || 1;
    const [width, height] = [stage.clientWidth, stage.clientHeight];
    if (stage.width !== Math.round(width * ratio) || stage.height !== Math.round(height * ratio)) {
      stage.width = Math.round(width * ratio);
      stage.height = Math.round(height * ratio);
    }
    pen.setTransform(ratio, 0, 0, ratio, 0, 0);
    pen.clearRect(0, 0, width, height);
    if (!picture) return;
    if (fit) view = fitView();
    const { scale, x, y } = view;
    const box = [x, y, picture.width * scale, picture.height * scale];

    // Squares show where the picture is clear
    pen.save();
    pen.beginPath();
    pen.rect(...box);
    pen.clip();
    pen.fillStyle = '#fff';
    pen.fillRect(...box);
    pen.fillStyle = '#cfd6c2';
    const square = 9;
    for (let row = 0; row * square < height; row++) {
      for (let column = row % 2; column * square < width; column += 2) pen.fillRect(column * square, row * square, square, square);
    }
    pen.imageSmoothingEnabled = scale < 3; // show the pixels when they are large
    pen.imageSmoothingQuality = 'high';
    pen.drawImage((drag && drag.canvas) || shown, ...box);
    if (mask && tool !== 'crop' && tool !== 'eraser') {
      if (drawnMask !== mask) { overlay = drawMask(); drawnMask = mask; }
      pen.drawImage(overlay, ...box);
    }
    pen.restore();

    if (tool === 'crop') drawFrame(x + frame.x * scale, y + frame.y * scale, frame.w * scale, frame.h * scale, box);
    if (drag && drag.path) drawPath();
    if (tool === 'eraser' && pointer) drawEraser();
  }

  function drawFrame(x, y, w, h, box) {
    pen.save();
    pen.beginPath();
    pen.rect(...box);
    pen.rect(x, y, w, h);
    pen.fillStyle = 'rgb(18 8 26 / 0.62)';
    pen.fill('evenodd');
    pen.restore();
    pen.strokeStyle = '#d9261c';
    pen.lineWidth = 2;
    pen.strokeRect(x, y, w, h);
    pen.lineWidth = 7;
    const long = Math.min(22, w / 2, h / 2);
    pen.beginPath();
    for (const [cx, cy, dx, dy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]]) {
      pen.moveTo(cx + dx * long, cy);
      pen.lineTo(cx, cy);
      pen.lineTo(cx, cy + dy * long);
    }
    pen.stroke();
  }

  // The outline shows exactly which pixels the eraser covers
  function drawEraser() {
    const box = eraserAt(toPixels(pointer));
    const size = box.size * view.scale;
    for (const [colour, width] of [['#fff', 4], ['#d9261c', 2]]) {
      pen.beginPath();
      const [x, y] = [view.x + box.x * view.scale, view.y + box.y * view.scale];
      if (box.round) pen.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
      else pen.rect(x, y, size, size);
      pen.strokeStyle = colour;
      pen.lineWidth = width;
      pen.stroke();
    }
  }

  function drawPath() {
    const { path } = drag;
    pen.beginPath();
    if (tool === 'box') {
      const { x, y, w, h } = boxOf(path[0], path[path.length - 1]);
      pen.rect(view.x + x * view.scale, view.y + y * view.scale, w * view.scale, h * view.scale);
    } else {
      path.forEach(p => pen.lineTo(view.x + p.x * view.scale, view.y + p.y * view.scale));
      pen.closePath();
    }
    pen.fillStyle = 'rgb(217 38 28 / 0.25)';
    pen.fill();
    pen.strokeStyle = '#fff';
    pen.lineWidth = 4;
    pen.stroke();
    pen.strokeStyle = '#d9261c';
    pen.lineWidth = 2;
    pen.stroke();
  }

  function refresh() {
    stage.classList.toggle('empty', !picture);
    $('length').textContent = picture ? `${picture.width} × ${picture.height}` : '';
    $('crop-tools').hidden = tool !== 'crop';
    $('eraser-tools').hidden = tool !== 'eraser';
    $('select-tools').hidden = tool === 'crop' || tool === 'eraser';
    $('range-field').hidden = tool !== 'colour';
    document.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === tool));
    document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === mode));
    document.querySelectorAll('[data-shape]').forEach(b => b.setAttribute('aria-pressed', b.dataset.shape === shape));
    $('size-text').textContent = `${$('size').value} px`;
    draw();
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
    $('zoom-in').disabled = !picture || view.scale >= MAX_ZOOM;
    $('zoom-out').disabled = !picture || fit;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(showPreview, 60);
  }

  // The key as it will look on the soundboard
  function showPreview() {
    const key = document.createElement('div');
    key.className = 'key';
    if (picture) {
      const image = new Image();
      image.alt = '';
      image.src = shrink(shown, SIZE).toDataURL();
      key.append(image);
    }
    const label = document.createElement('span');
    label.className = 'label';
    const chosen = keys.get($('target').value);
    label.textContent = chosen ? chosen.label : 'Key';
    key.classList.toggle('key-long', label.textContent.length > 20 || /\S{11}/.test(label.textContent));
    key.append(label);
    $('preview').replaceChildren(key);
  }

  new ResizeObserver(draw).observe(stage);

  // ---------- History ----------

  const snapshot = () => ({ picture, mask });
  const wholeFrame = () => ({ x: 0, y: 0, w: picture.width, h: picture.height });

  function show(state) {
    const changed = state.picture !== picture;
    const resized = changed && (!picture || state.picture.width !== picture.width || state.picture.height !== picture.height);
    ({ picture, mask } = state);
    if (changed) shown = canvasOf(picture);
    if (resized) {
      frame = wholeFrame();
      fit = true;
    }
    refresh();
  }

  function apply(state) {
    undo.push(snapshot());
    redo = [];
    show({ ...snapshot(), ...state });
    const bytes = () => {
      const used = new Set([...undo, snapshot()].flatMap(s => [s.picture.data, s.mask]).filter(Boolean));
      return [...used].reduce((sum, list) => sum + list.length, 0);
    };
    while (undo.length > 1 && bytes() > HISTORY_BYTES) undo.shift();
  }

  function step(from, to, message) {
    if (busy || drag || !from.length) return;
    to.push(snapshot());
    show(from.pop());
    say(message);
  }

  $('undo').addEventListener('click', () => step(undo, redo, 'Undone'));
  $('redo').addEventListener('click', () => step(redo, undo, 'Redone'));
  $('zoom-in').addEventListener('click', () => zoomAt(1.6));
  $('zoom-out').addEventListener('click', () => zoomAt(1 / 1.6));
  document.addEventListener('keydown', event => {
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z' || event.target.closest('input:not([type=range]):not([type=file]), select')) return;
    event.preventDefault();
    (event.shiftKey ? $('redo') : $('undo')).click();
  });

  // ---------- The subject ----------

  let worker = null;

  // Gives a mask of the subject, or null if there is no clear subject.
  async function findSubject() {
    // The model does not know clear pixels, so put the picture on grey.
    const small = document.createElement('canvas');
    small.width = MODEL_SIDE;
    small.height = MODEL_SIDE;
    const context = small.getContext('2d', { willReadFrequently: true });
    context.fillStyle = '#808080';
    context.fillRect(0, 0, MODEL_SIDE, MODEL_SIDE);
    context.imageSmoothingQuality = 'high';
    context.drawImage(shown, 0, 0, MODEL_SIDE, MODEL_SIDE);
    const { data, width, height } = picture;
    try {
      worker = worker || new Worker('js/image-editor-subject.js');
      const answer = await new Promise((resolve, reject) => {
        worker.onmessage = event => (event.data.error ? reject(new Error(event.data.error)) : resolve(event.data));
        worker.onerror = () => reject(new Error('Worker'));
        worker.postMessage({ small: context.getImageData(0, 0, MODEL_SIDE, MODEL_SIDE).data, data, width, height });
      });
      return answer.mask;
    } catch {
      if (worker) worker.terminate();
      worker = null; // so that the next press loads it again
      throw new ImageError('The subject finder did not start. Check the internet, then try again');
    }
  }

  async function subjectMask() {
    say(worker ? 'Finding the subject' : 'Finding the subject. The first time takes longer');
    const found = await findSubject();
    if (!found || pixels.share(picture, found) < 0.002) {
      throw new ImageError('No clear subject found. Use Box or Draw to select it');
    }
    return found;
  }

  const FIX = 'To fix it, press Undo, then Select subject';

  // ---------- Edits ----------
  // Each one gives the new picture, the new mask, or both, and a message. A string means that nothing changed.

  const edits = {
    crop() {
      const { x, y, w, h } = frame;
      if (w === picture.width && h === picture.height) return 'Drag the red corners first';
      return { picture: cut(frame), mask: null, message: `Cropped to ${w} × ${h}` };
    },
    trim() {
      const box = pixels.content(picture);
      if (!box) return 'The image is empty';
      if (box.w === picture.width && box.h === picture.height) return 'There are no empty edges';
      return { picture: cut(box), mask: null, message: 'Empty edges cut' };
    },
    erase() {
      if (!mask) return 'Select a part first';
      return { picture: pixels.erase(picture, mask), mask: null, message: 'Part deleted' };
    },
    keep() {
      if (!mask) return 'Select a part first';
      return { picture: pixels.erase(picture, pixels.swap(mask)), mask: null, message: 'Kept the part. All the rest is deleted' };
    },
    swap() {
      if (!mask) return 'Select a part first';
      return { mask: some(pixels.swap(mask)), message: 'Selection swapped' };
    },
    all: () => ({ mask: new Uint8ClampedArray(picture.width * picture.height).fill(255), message: 'All selected' }),
    none: () => (mask ? { mask: null, message: 'Nothing is selected' } : 'Nothing is selected'),
    async find() {
      const found = await subjectMask();
      return { mask: some(pixels.combine(mask, found, mode)), message: 'Subject selected. Press Keep part, or fix it with Add and Take away' };
    },
    async subject() {
      const found = await subjectMask();
      return { picture: pixels.erase(picture, pixels.swap(found)), mask: null, message: `Only the subject is left. ${FIX}` };
    },
    async background() {
      const plain = pixels.plainBackground(picture);
      if (plain && plain.clear) return 'The background is already clear';
      // If almost all of the picture is one plain area, the colour is not only the background.
      if (plain && pixels.share(picture, plain.mask) < 0.995) {
        return { picture: pixels.eraseBackground(picture, plain), mask: null, message: 'Background removed' };
      }
      const found = await subjectMask();
      return { picture: pixels.erase(picture, pixels.swap(found)), mask: null, message: `Background removed. ${FIX}` };
    },
  };

  const cut = ({ x, y, w, h }) => shown.getContext('2d').getImageData(x, y, w, h);
  const some = list => (list && list.some(value => value > 127) ? list : null);

  async function edit(name) {
    if (busy || drag) return;
    if (!picture) return say('Choose an image first');
    busy = true;
    try {
      const result = await edits[name]();
      if (typeof result === 'string') return say(result);
      const { message, ...state } = result;
      if (name === 'find' && tool === 'crop') tool = 'draw';
      apply(state);
      say(message);
    } catch (error) {
      say(error instanceof ImageError ? error.message : 'That did not work. Try again');
    } finally {
      busy = false;
    }
  }

  document.querySelectorAll('[data-edit]').forEach(button => button.addEventListener('click', () => edit(button.dataset.edit)));

  const TOOL_HELP = {
    crop: 'Drag the red corners, then press Crop to frame',
    box: 'Drag a box over the part',
    draw: 'Draw a line around the part',
    colour: 'Press a color in the image',
    eraser: 'Drag over the part to erase it',
  };
  document.querySelectorAll('[data-tool]').forEach(button => button.addEventListener('click', () => {
    if (drag) return;
    tool = button.dataset.tool;
    pointer = null;
    refresh();
    say(picture ? TOOL_HELP[tool] : 'Choose an image first');
  }));
  document.querySelectorAll('[data-mode]').forEach(button => button.addEventListener('click', () => {
    mode = button.dataset.mode;
    refresh();
  }));

  document.querySelectorAll('[data-shape]').forEach(button => button.addEventListener('click', () => {
    shape = button.dataset.shape;
    showSize();
  }));
  document.querySelectorAll('[data-size]').forEach(button => button.addEventListener('click', () => {
    $('size').value = Number($('size').value) + Number(button.dataset.size);
    showSize();
  }));
  $('size').addEventListener('input', showSize);

  // Shows the new eraser in the middle of the stage for a moment.
  let sizeTimer = 0;
  function showSize() {
    pointer = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
    refresh();
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(() => { pointer = null; draw(); }, 1500);
  }

  $('square').addEventListener('click', () => {
    if (!picture) return say('Choose an image first');
    const side = Math.min(frame.w, frame.h);
    frame = { x: frame.x + Math.floor((frame.w - side) / 2), y: frame.y + Math.floor((frame.h - side) / 2), w: side, h: side };
    refresh();
    say(`Square of ${side} × ${side}. Press Crop to frame`);
  });

  // ---------- Press and drag on the picture ----------

  const pointers = new Map(); // the fingers on the stage
  // One finger: { path } for a selection, { grab, from, frame } for the crop frame, { canvas, at, changed } for the eraser
  let drag = null;
  let pinch = null; // two fingers

  function pointAt(event) {
    const box = stage.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  const toPixels = ({ x, y }) => ({ x: (x - view.x) / view.scale, y: (y - view.y) / view.scale }); // can be outside the picture
  const toPicture = ({ x, y }) => ({
    x: clamp((x - view.x) / view.scale, 0, picture.width),
    y: clamp((y - view.y) / view.scale, 0, picture.height),
  });

  // Whole pixels, and at least one
  function boxOf(a, b) {
    const x = Math.min(Math.floor(Math.min(a.x, b.x)), picture.width - 1);
    const y = Math.min(Math.floor(Math.min(a.y, b.y)), picture.height - 1);
    return { x, y, w: Math.max(1, Math.ceil(Math.max(a.x, b.x)) - x), h: Math.max(1, Math.ceil(Math.max(a.y, b.y)) - y) };
  }

  // Which edges of the frame are near the press: { x: -1, 0 or 1, y: -1, 0 or 1 }, or null
  function grabAt({ x, y }) {
    const left = view.x + frame.x * view.scale;
    const top = view.y + frame.y * view.scale;
    const right = left + frame.w * view.scale;
    const bottom = top + frame.h * view.scale;
    if (x < left - GRIP || x > right + GRIP || y < top - GRIP || y > bottom + GRIP) return null;
    const near = (at, low, high) => {
      const reach = Math.min(GRIP, (high - low) / 3); // in a small frame, leave room to move it
      if (at < low + reach) return -1;
      return at > high - reach ? 1 : 0;
    };
    return { x: near(x, left, right), y: near(y, top, bottom) };
  }

  function dragFrame(at) {
    const { grab, from, frame: old } = drag;
    const dx = Math.round((at.x - from.x) / view.scale);
    const dy = Math.round((at.y - from.y) / view.scale);
    const move = (side, start, length, by, whole) => {
      if (!grab.x && !grab.y) return [clamp(start + by, 0, whole - length), length];
      if (side < 0) {
        const next = clamp(start + by, 0, start + length - 1);
        return [next, start + length - next];
      }
      return [start, side ? clamp(length + by, 1, whole - start) : length];
    };
    const [x, w] = move(grab.x, old.x, old.w, dx, picture.width);
    const [y, h] = move(grab.y, old.y, old.h, dy, picture.height);
    frame = { x, y, w, h };
  }

  // The square of whole pixels that the eraser covers. In a square of 1 or 2 pixels there is no room for a circle.
  function eraserAt({ x, y }) {
    const size = Number($('size').value);
    return { x: Math.round(x - size / 2), y: Math.round(y - size / 2), size, round: shape === 'round' && size > 2 };
  }

  // Erases from the last point to this one. The picture itself changes when the finger goes up.
  function eraseTo(to) {
    const context = drag.canvas.getContext('2d');
    context.globalCompositeOperation = 'destination-out';
    const from = drag.at || to;
    const { size, round } = eraserAt(to);
    const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (round ? Math.max(1, size / 12) : 1)) || 1;
    for (let i = drag.at ? 1 : 0; i <= steps; i++) {
      const { x, y } = eraserAt({ x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps });
      if (x + size <= 0 || y + size <= 0 || x >= picture.width || y >= picture.height) continue;
      drag.changed = true;
      if (round) {
        context.beginPath();
        context.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
        context.fill();
      } else context.fillRect(x, y, size, size);
    }
    drag.at = to;
  }

  function startPinch() {
    pointer = null;
    if (drag && drag.frame) ({ frame } = drag);
    drag = null; // the first finger was the start of a pinch
    const [a, b] = [...pointers.values()];
    pinch = { gap: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, view };
  }

  stage.addEventListener('pointerdown', event => {
    if (!picture || busy || pointers.size > 1 || (event.pointerType === 'mouse' && event.button)) return;
    const at = pointAt(event);
    pointers.set(event.pointerId, at);
    stage.setPointerCapture(event.pointerId);
    if (pointers.size === 2) startPinch();
    else if (tool === 'crop') {
      const grab = grabAt(at);
      if (grab) drag = { grab, from: at, frame };
    } else if (tool === 'eraser') {
      clearTimeout(sizeTimer);
      pointer = at;
      drag = { canvas: canvasOf(picture), at: null, changed: false };
      eraseTo(toPixels(at));
    } else drag = { path: [toPicture(at)], from: at };
    draw();
  });

  stage.addEventListener('pointermove', event => {
    const at = pointAt(event);
    if (!pointers.has(event.pointerId)) {
      if (tool !== 'eraser' || !picture || event.pointerType === 'touch') return;
      clearTimeout(sizeTimer);
      pointer = at; // a mouse shows the eraser before the press
      return draw();
    }
    pointers.set(event.pointerId, at);
    if (pinch) {
      const [a, b] = [...pointers.values()];
      if (!b) return;
      const scale = clamp(pinch.view.scale * Math.hypot(a.x - b.x, a.y - b.y) / pinch.gap, fitView().scale, MAX_ZOOM);
      const ratio = scale / pinch.view.scale;
      moveView(scale, (a.x + b.x) / 2 - (pinch.x - pinch.view.x) * ratio, (a.y + b.y) / 2 - (pinch.y - pinch.view.y) * ratio);
    } else if (drag && drag.path) {
      drag.moved = drag.moved || Math.hypot(at.x - drag.from.x, at.y - drag.from.y) > 5;
      if (tool === 'colour') return;
      drag.path.push(toPicture(at));
    } else if (drag && drag.canvas) {
      pointer = at;
      eraseTo(toPixels(at));
    } else if (drag) {
      dragFrame(at);
      $('message').textContent = `${frame.w} × ${frame.h}`;
    }
    draw();
  });

  function select(path, moved) {
    const { width, height } = picture;
    if (tool !== 'colour' && !moved) return say(TOOL_HELP[tool]);
    if (tool === 'colour' && moved) return say('Press one point, and do not drag');
    let found;
    if (tool === 'colour') {
      const { x, y } = boxOf(path[0], path[0]);
      const start = y * width + x;
      found = pixels.flood(picture, [start], [pixels.colourAt(picture.data, start)], Number($('range').value));
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      context.beginPath();
      if (tool === 'box') {
        const { x, y, w, h } = boxOf(path[0], path[path.length - 1]);
        context.rect(x, y, w, h);
      } else path.forEach(p => context.lineTo(p.x, p.y));
      context.fill();
      const { data } = context.getImageData(0, 0, width, height);
      found = new Uint8ClampedArray(width * height).map((_, i) => data[i * 4 + 3]);
    }
    const next = some(pixels.combine(mask, found, mode));
    if (!next && !mask) return say(mode === 'remove' ? 'Nothing is selected. Press New first' : TOOL_HELP[tool]);
    apply({ mask: next });
    say(next ? 'Press Delete part or Keep part' : 'Nothing is selected');
  }

  function release(event) {
    if (!pointers.delete(event.pointerId)) return;
    if (pinch) {
      if (!pointers.size) pinch = null; // wait for both fingers
      return refresh();
    }
    const done = drag;
    drag = null;
    if (event.pointerType !== 'mouse') pointer = null;
    if (done && done.changed && event.type === 'pointerup') {
      apply({ picture: done.canvas.getContext('2d').getImageData(0, 0, picture.width, picture.height) });
      say('Erased');
    } else if (done && done.path && event.type === 'pointerup') select(done.path, done.moved);
    else if (done && done.frame && event.type === 'pointerup' && frame !== done.frame) say(`${frame.w} × ${frame.h}. Press Crop to frame`);
    refresh();
  }
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);
  stage.addEventListener('pointerleave', () => {
    if (drag) return;
    pointer = null;
    draw();
  });

  stage.addEventListener('wheel', event => {
    if (!picture || !event.ctrlKey) return; // a pinch on a trackpad. Without ctrlKey, the wheel scrolls the page.
    event.preventDefault();
    const { x, y } = pointAt(event);
    zoomAt(Math.exp(-event.deltaY / 100), x, y);
  }, { passive: false });

  // The arrow keys move the crop frame. With Shift, they change its size.
  stage.addEventListener('keydown', event => {
    const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!by || !picture || tool !== 'crop' || drag || busy) return;
    event.preventDefault();
    const size = Math.max(1, Math.round(Math.max(picture.width, picture.height) / 100));
    const side = event.shiftKey ? 1 : 0;
    drag = { grab: { x: by[0] ? side : 0, y: by[1] ? side : 0 }, from: { x: 0, y: 0 }, frame };
    dragFrame({ x: by[0] * size * view.scale, y: by[1] * size * view.scale });
    drag = null;
    refresh();
    say(`${frame.w} × ${frame.h}. Press Crop to frame`);
  });

  // ---------- Open ----------

  // Puts a picture in the editor. source: { file } or { links }, or a promise for that
  async function open(name, source, key = '') {
    if (busy) return;
    if (picture && unsaved() && !confirm('Your last edits are not saved. Open another image and lose them?')) return;
    const turn = {};
    opening = turn;
    say(`Opening ${name}`);
    let image;
    let still = false;
    try {
      const from = await source;
      image = await openSource(from);
      still = Boolean(from.file && from.file.type === 'image/gif') || /\.gif$/i.test((from.links || [''])[0]);
    } catch (error) {
      if (opening === turn) say(error instanceof ImageError ? error.message : `${name} did not open. Try again`);
      return;
    }
    if (opening !== turn) return;
    if (busy) return say('The editor was busy. Choose the image again');
    const canvas = shrink(image, WORK_SIZE);
    const next = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    undo = [];
    redo = [];
    picture = null; // a new picture gets a new frame and a new view
    show({ picture: next, mask: null });
    kept = picture;
    $('title').textContent = name;
    $('filename').value = name.replace(/\.\w{2,4}$/, '').replace(/[^\p{L}\p{N} _().,'!&+-]+/gu, '').trim() || 'image';
    if (key || !targetChosen) $('target').value = key; // a new image must not go to the key of the last image by accident
    if (key) targetChosen = false;
    refresh();
    if (!matchMedia('(min-width: 700px) and (max-width: 899px)').matches) { // there, the list is beside the tools
      $('pictures-panel').open = false; // make room for the tools
      scrollTo(0, 0);
    }
    say(still ? 'This image moves. The editor makes a still image from it' : TOOL_HELP[tool]);
  }

  const openFrom = source => open((source.file && source.file.name) || 'New image', source);

  $('file').addEventListener('change', () => {
    const [file] = $('file').files;
    if (file) openFrom({ file });
    $('file').value = ''; // so that the same file can be chosen again
  });
  $('paste').hidden = !(navigator.clipboard && navigator.clipboard.read);
  $('paste').addEventListener('click', () => open('New image', clipboardSource()));
  document.addEventListener('paste', event => {
    if (event.target instanceof Element && event.target.closest('input')) return;
    event.preventDefault();
    openFrom(transferSource(event.clipboardData));
  });
  document.addEventListener('dragover', event => {
    event.preventDefault(); // without this, a drop opens the picture in place of the page
    document.body.classList.add('drop');
  });
  document.addEventListener('dragleave', event => { if (!event.relatedTarget) document.body.classList.remove('drop'); });
  document.addEventListener('drop', event => {
    event.preventDefault();
    document.body.classList.remove('drop');
    openFrom(transferSource(event.dataTransfer));
  });

  // ---------- The keys on the soundboard ----------

  const fileOf = sound => sound.split('/').pop();

  // The soundboard page has the keys, so read them from there. Then add the changes that are only in this browser.
  async function loadKeys() {
    const response = await fetch('./', { cache: 'no-cache' });
    if (!response.ok) throw new Error(response.status);
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const site = readList(page.querySelector('main').dataset.images);
    page.querySelectorAll('main [data-sound]').forEach(element => {
      const name = fileOf(element.getAttribute('data-sound'));
      const image = element.querySelector('img');
      keys.set(name, {
        label: element.querySelector('.label').textContent || makeLabel(name),
        art: image ? image.getAttribute('src') : '',
        site: site.get(name) || null,
        local: null,
      });
    });
    const none = () => new Map(); // no storage in this browser
    const [changes, pictures] = await Promise.all([readAll(browserStore('keys')).catch(none), readKept().catch(none)]);
    changes.forEach(({ label, removed }, name) => {
      if (removed) keys.delete(name);
      else keys.set(name, { art: '', site: site.get(name) || null, local: null, ...keys.get(name), label });
    });
    pictures.forEach((local, name) => {
      const key = keys.get(name);
      if (key && !(key.site && key.site.time >= local.time)) key.local = local;
    });
  }

  // Where the picture of a key is: { file } or { links }, or null if the key has no picture
  function sourceOf({ art, site, local }) {
    if (local && local.blob) return { file: local.blob };
    const link = !local && site ? urlOf(site) : art;
    return link ? { links: [link] } : null;
  }

  const openKey = name => open(keys.get(name).label, sourceOf(keys.get(name)), name);

  function showKeys() {
    const chosen = $('target').value;
    $('target').replaceChildren(new Option('Choose a key', ''), ...[...keys].map(([name, { label }]) => new Option(label, name)));
    $('target').value = keys.has(chosen) ? chosen : '';

    const find = $('search').value.trim().toLowerCase();
    const found = [...keys].filter(([name, key]) => sourceOf(key) && `${name} ${key.label}`.toLowerCase().includes(find));
    $('pictures').querySelectorAll('img').forEach(image => URL.revokeObjectURL(image.src));
    $('pictures').replaceChildren(...found.map(([name, key]) => {
      const { file, links } = sourceOf(key);
      const image = new Image();
      image.alt = '';
      image.loading = 'lazy';
      image.src = file ? URL.createObjectURL(file) : links[0];
      const label = document.createElement('span');
      label.textContent = key.label;
      const button = document.createElement('button');
      button.type = 'button';
      button.append(image, label);
      button.addEventListener('click', () => openKey(name));
      const item = document.createElement('li');
      item.append(button);
      return item;
    }));
    if (!found.length && keys.size) {
      const item = document.createElement('li');
      item.textContent = 'No key has that name';
      $('pictures').append(item);
    }
  }
  $('search').addEventListener('input', showKeys);
  $('target').addEventListener('change', () => {
    targetChosen = true;
    refresh();
  });

  // ---------- Save ----------

  // Gives false, with a message, if there is nothing to save.
  function ready() {
    if (busy) return false;
    if (!picture) say('Choose an image first');
    else if (!pixels.content(picture)) say('The image is empty. Press Undo');
    else return true;
    return false;
  }

  $('save').addEventListener('click', async () => {
    if (!ready()) return;
    const name = $('target').value;
    const key = keys.get(name);
    if (!key) {
      $('target').focus();
      return say('Choose a key on the soundboard first');
    }
    busy = true;
    const made = picture;
    $('connect').hidden = true;
    say(`Saving to ${key.label}`);
    try {
      const local = { blob: await toBlob(shrink(shown, SIZE)), time: newTime(key.site, key.local), saved: false };
      // First on this device, so that the picture is not lost if GitHub does not answer.
      const onDevice = await keep(name, local);
      key.local = local;
      if (onDevice) kept = made;
      if (!readKey()) {
        $('connect').hidden = false;
        say(onDevice ? 'The key has the image on this device. Connect GitHub, then save again for all devices' : 'Connect GitHub first');
        return;
      }
      await saveToSite(name, local, 'image editor');
      key.local = { ...local, saved: true };
      await keep(name, key.local);
      kept = made;
      say(`Saved to ${key.label}. Other devices show it in a few minutes`);
    } catch (error) {
      if (error.badKey) $('connect').hidden = false;
      say(error instanceof GithubError || error instanceof ImageError ? error.message
        : 'No connection. Check the internet, then try again');
    } finally {
      busy = false;
      showKeys();
    }
  });

  $('download').addEventListener('click', async () => {
    if (!ready()) return;
    const base = $('filename').value.trim().replace(/[/\\:*?"<>|]+/g, '-') || 'image';
    const name = `${base}.${$('type').value}`;
    const canvas = document.createElement('canvas');
    canvas.width = picture.width;
    canvas.height = picture.height;
    const context = canvas.getContext('2d');
    if ($('type').value === 'jpg') { // a JPG cannot be clear
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(shown, 0, 0);
    const made = picture;
    const blob = await new Promise(resolve => { canvas.toBlob(resolve, $('type').value === 'jpg' ? 'image/jpeg' : 'image/png', 0.92); });
    if (!blob) return say('The browser did not make the image. Try again');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    kept = made;
    say(`Downloaded ${name}`);
  });

  // An iPhone does not ask before it leaves a page, so the links ask. The browser then does not have to ask again.
  let leaving = false;
  document.querySelectorAll('.page-link, #connect').forEach(link => link.addEventListener('click', event => {
    if (unsaved() && !confirm('Your last edits are not saved. Leave the editor and lose them?')) event.preventDefault();
    else leaving = !(event.metaKey || event.ctrlKey || event.shiftKey); // these open a new tab
  }));
  addEventListener('pageshow', () => { leaving = false; });
  addEventListener('beforeunload', event => { if (unsaved() && !leaving) event.preventDefault(); });

  refresh();
  loadKeys().then(() => {
    showKeys();
    const [, name] = location.hash.match(/^#key=(.+)$/) || []; // "Edit this image" on the soundboard links here
    const wanted = name && decodeURIComponent(name);
    if (keys.has(wanted) && sourceOf(keys.get(wanted)) && !picture) openKey(wanted);
    else refresh();
  }).catch(() => say('The list of keys did not load. You can still open an image from this device'));
})();
