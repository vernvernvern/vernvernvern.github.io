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
  const MAX_LAYERS = 8;
  const SELECT_TOOLS = ['box', 'draw', 'colour'];
  const PIXEL_EDITS = ['erase', 'keep', 'swap', 'all', 'find', 'subject', 'background'];
  const HIDDEN = 'This layer is hidden. Press Show first';
  const $ = id => document.getElementById(id);

  // ---------- State ----------

  // A layer is never changed in place: each change makes a new layer and a new list.
  // picture: an ImageData. x, y: where its top left corner is on the image. scale: its size on the image.
  // color: the color of a layer that is one color, for example '#ffc21a', or ''.
  let nextId = 1;
  let doc = null;       // the size of the image: { width, height }, or null when no image is open
  let layers = [];      // the bottom layer is first
  let active = 0;       // the id of the chosen layer. The tools change only this one.
  let mask = null;      // the selected pixels of the chosen layer, or null
  let kept = layers;    // the layers that were last opened, saved or downloaded
  let undo = [];
  let redo = [];
  let tool = 'crop';
  let mode = 'new';
  let shape = 'round';  // the eraser
  let pointer = null;   // where to show the outline of the eraser on the stage
  let openAs = 'new';   // what a chosen image becomes: 'new' or 'layer'
  let frame = null;     // the crop frame, in pixels of the image: { x, y, w, h }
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
  const unsaved = () => layers !== kept;
  const current = () => layers.find(layer => layer.id === active);
  const change = (fields, id = active) => layers.map(layer => (layer.id === id ? { ...layer, ...fields } : layer));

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

  let canvases = new Map(); // each picture of the layers as a canvas
  let drawnLayers = null;
  let drawnActive = 0;
  let overlay = null;   // the mask as a canvas
  let drawnMask = null;
  let previewTimer = 0;

  function canvasFor(picture) {
    if (!canvases.has(picture)) canvases.set(picture, canvasOf(picture));
    return canvases.get(picture);
  }

  // All the layers as one canvas
  function flatten() {
    const canvas = document.createElement('canvas');
    canvas.width = doc.width;
    canvas.height = doc.height;
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    layers.filter(layer => !layer.hidden).forEach(({ picture, x, y, scale }) => {
      context.drawImage(canvasFor(picture), x, y, picture.width * scale, picture.height * scale);
    });
    return canvas;
  }
  const flatPixels = () => flatten().getContext('2d').getImageData(0, 0, doc.width, doc.height);

  // Red and white stripes, so that you can see the selection on each colour
  function drawMask() {
    const { width, height } = current().picture;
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
    const scale = Math.min((width - margin * 2) / doc.width, (height - margin * 2) / doc.height, 4);
    return { scale, x: (width - doc.width * scale) / 2, y: (height - doc.height * scale) / 2 };
  }

  // Keeps the picture on the stage. In the direction where all of it fits, it stays in the middle.
  function moveView(scale, x, y) {
    const all = fitView();
    scale = clamp(scale, all.scale, Math.max(all.scale, MAX_ZOOM));
    fit = scale <= all.scale;
    if (fit) { view = all; return; }
    const place = (at, room, size) => (size <= room ? (room - size) / 2 : clamp(at, room - size - 14, 14));
    view = { scale, x: place(x, stage.clientWidth, doc.width * scale), y: place(y, stage.clientHeight, doc.height * scale) };
  }

  function zoomAt(factor, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    if (!doc) return;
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
    if (!doc) return;
    if (fit) view = fitView();
    const { scale, x, y } = view;
    const box = [x, y, doc.width * scale, doc.height * scale];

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
    pen.imageSmoothingQuality = 'high';
    for (const layer of layers) {
      if (layer.hidden) continue;
      const chosen = layer.id === active;
      const { picture, x: left, y: top, scale: size } = chosen && drag && drag.place ? { ...layer, ...drag.place } : layer;
      const place = [x + left * scale, y + top * scale, picture.width * size * scale, picture.height * size * scale];
      pen.imageSmoothingEnabled = scale * size < 3; // show the pixels when they are large
      pen.drawImage((chosen && drag && drag.canvas) || canvasFor(picture), ...place);
      if (!chosen || !mask || !SELECT_TOOLS.includes(tool)) continue;
      if (drawnMask !== mask) { overlay = drawMask(); drawnMask = mask; }
      pen.drawImage(overlay, ...place);
    }
    pen.restore();

    if (tool === 'crop') drawFrame(x + frame.x * scale, y + frame.y * scale, frame.w * scale, frame.h * scale, box);
    if (tool === 'move') drawFrame(...stageBox({ ...current(), ...(drag && drag.place) }));
    if (drag && drag.path) drawPath();
    if (tool === 'eraser' && pointer) drawEraser();
  }

  // Where a layer is on the stage: [x, y, width, height]
  const stageBox = ({ picture, x, y, scale }) => [
    view.x + x * view.scale, view.y + y * view.scale,
    picture.width * scale * view.scale, picture.height * scale * view.scale,
  ];

  function shade(x, y, w, h, box) {
    pen.beginPath();
    pen.rect(...box);
    pen.rect(x, y, w, h);
    pen.fillStyle = 'rgb(18 8 26 / 0.62)';
    pen.fill('evenodd');
  }

  // box: the image. The part of it that is not in the frame gets dark.
  function drawFrame(x, y, w, h, box) {
    if (box) shade(x, y, w, h, box);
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
    stage.classList.toggle('empty', !doc);
    $('length').textContent = doc ? `${doc.width} × ${doc.height}` : '';
    $('crop-tools').hidden = tool !== 'crop';
    $('eraser-tools').hidden = tool !== 'eraser';
    $('select-tools').hidden = !SELECT_TOOLS.includes(tool);
    $('move-tools').hidden = tool !== 'move';
    $('range-field').hidden = tool !== 'colour';
    document.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === tool));
    document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === mode));
    document.querySelectorAll('[data-shape]').forEach(b => b.setAttribute('aria-pressed', b.dataset.shape === shape));
    $('size-text').textContent = `${$('size').value} px`;
    draw();
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
    $('zoom-in').disabled = !doc || view.scale >= MAX_ZOOM;
    $('zoom-out').disabled = !doc || fit;
    showLayers();
    showOpenAs();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(showPreview, 60);
  }

  // The key as it will look on the soundboard
  function showPreview() {
    const key = document.createElement('div');
    key.className = 'key';
    if (doc) {
      const image = new Image();
      image.alt = '';
      image.src = shrink(flatten(), SIZE).toDataURL();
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

  function thumbnail({ picture }) {
    const [width, height] = [44, 36];
    const canvas = document.createElement('canvas');
    canvas.width = width * 2;
    canvas.height = height * 2;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const scale = Math.min(canvas.width / picture.width, canvas.height / picture.height);
    const [w, h] = [picture.width * scale, picture.height * scale];
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(canvasFor(picture), (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    return canvas;
  }

  function showLayers() {
    $('layer-tools').hidden = !doc;
    if (!doc) return;
    $('layer-size').textContent = `${Math.round(current().scale * 100)}%`;
    if (drawnLayers === layers && drawnActive === active) return;
    drawnLayers = layers;
    drawnActive = active;
    const at = layers.indexOf(current());
    document.querySelector('[data-edit=up]').disabled = at === layers.length - 1;
    document.querySelector('[data-edit=down]').disabled = !at;
    document.querySelector('[data-edit=removeLayer]').disabled = layers.length === 1;
    if (current().color) $('color').value = current().color;
    const focused = document.activeElement.id;
    $('layers').replaceChildren(...[...layers].reverse().map(layer => {
      const row = document.createElement('li');
      row.classList.toggle('active', layer.id === active);
      row.classList.toggle('layer-hidden', layer.hidden);
      const name = document.createElement('button');
      name.type = 'button';
      name.id = `layer-${layer.id}`;
      name.className = 'layer-name';
      name.setAttribute('aria-pressed', layer.id === active);
      const label = document.createElement('span');
      label.textContent = layer.name;
      name.append(thumbnail(layer), label);
      name.addEventListener('click', () => choose(layer.id));
      const eye = document.createElement('button');
      eye.type = 'button';
      eye.id = `eye-${layer.id}`;
      eye.className = 'layer-eye';
      eye.textContent = layer.hidden ? 'Show' : 'Hide';
      eye.setAttribute('aria-label', `${eye.textContent} ${layer.name}`);
      eye.addEventListener('click', () => {
        if (busy || drag) return;
        apply({ layers: change({ hidden: !layer.hidden }, layer.id) });
        say(layer.hidden ? `${layer.name} is on` : `${layer.name} is hidden`);
      });
      row.append(name, eye);
      return row;
    }));
    if (/^(layer|eye)-/.test(focused) && $(focused)) $(focused).focus({ preventScroll: true });
  }

  function choose(id) {
    if (busy || drag || id === active) return;
    active = id;
    mask = null; // a selection is for one layer
    refresh();
    say(`${current().name}: the tools now change this layer`);
  }

  // With an image open, a chosen image can also become a new layer.
  function showOpenAs() {
    if (!doc) openAs = 'new';
    $('open-as').hidden = !doc;
    document.querySelectorAll('[data-open-as]').forEach(b => b.setAttribute('aria-pressed', b.dataset.openAs === openAs));
    $('pictures-for').textContent = openAs === 'layer' ? 'Image for the new layer' : 'Choose an image';
  }
  document.querySelectorAll('[data-open-as]').forEach(button => button.addEventListener('click', () => {
    openAs = button.dataset.openAs;
    refresh();
  }));
  $('add-image').addEventListener('click', () => {
    if (busy) return;
    if (layers.length >= MAX_LAYERS) return say(FULL);
    openAs = 'layer';
    $('pictures-panel').open = true;
    refresh();
    $('pictures-for').scrollIntoView({ block: 'start' });
    say('Choose an image for the new layer');
  });

  new ResizeObserver(draw).observe(stage);

  // ---------- History ----------

  const snapshot = () => ({ doc, layers, active, mask });

  function show(state) {
    const resized = !doc || state.doc.width !== doc.width || state.doc.height !== doc.height;
    ({ doc, layers, active, mask } = state);
    canvases = new Map([...canvases].filter(([picture]) => layers.some(layer => layer.picture === picture)));
    if (resized) {
      frame = { x: 0, y: 0, w: doc.width, h: doc.height };
      fit = true;
    }
    refresh();
  }

  function remember(before) {
    undo.push(before);
    redo = [];
    const bytes = () => {
      const used = new Set([...undo, snapshot()].flatMap(s => [s.mask, ...s.layers.map(layer => layer.picture.data)]).filter(Boolean));
      return [...used].reduce((sum, list) => sum + list.length, 0);
    };
    while (undo.length > 1 && bytes() > HISTORY_BYTES) undo.shift();
  }

  function apply(state) {
    const before = snapshot();
    show({ ...before, ...state });
    remember(before);
    refresh(); // Undo is now possible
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
    context.drawImage(canvasFor(current().picture), 0, 0, MODEL_SIDE, MODEL_SIDE);
    const { data, width, height } = current().picture;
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
    if (current().color) throw new ImageError(ONE_COLOR);
    say(worker ? 'Finding the subject' : 'Finding the subject. The first time takes longer');
    const found = await findSubject();
    if (!found || pixels.share(current().picture, found) < 0.002) {
      throw new ImageError('No clear subject found. Use Box or Draw to select it');
    }
    return found;
  }

  const ONE_COLOR = 'This layer is one color. Choose an image layer first';
  const FULL = `You can have ${MAX_LAYERS} layers. Delete one first`;
  const FIX = 'To fix it, press Undo, then Select subject';

  // ---------- Edits ----------
  // Each one gives the changed parts of the state, and a message. A string means that nothing changed.

  const newLayer = fields => ({ id: nextId++, x: 0, y: 0, scale: 1, hidden: false, color: '', ...fields });
  const paint = picture => ({ layers: change({ picture }), mask: null });

  function solid(color, width, height) {
    const picture = new ImageData(width, height);
    new Uint32Array(picture.data.buffer).fill(new Uint32Array(new Uint8ClampedArray([...rgb(color), 255]).buffer)[0]);
    return picture;
  }
  const rgb = color => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16));

  // Cuts the image, and each layer, to the box. A layer outside the box becomes one clear pixel.
  function cut(box) {
    return layers.map(layer => {
      const { picture, x, y, scale } = layer;
      const side = (start, length, at, size) => {
        const from = clamp(Math.floor((start - at) / scale), 0, size - 1);
        return [from, clamp(Math.ceil((start + length - at) / scale), from + 1, size) - from];
      };
      const outside = x >= box.x + box.w || y >= box.y + box.h || x + picture.width * scale <= box.x || y + picture.height * scale <= box.y;
      if (outside) return { ...layer, picture: new ImageData(1, 1), x: 0, y: 0, scale: 1 };
      const [left, width] = side(box.x, box.w, x, picture.width);
      const [top, height] = side(box.y, box.h, y, picture.height);
      return {
        ...layer,
        picture: canvasFor(picture).getContext('2d').getImageData(left, top, width, height),
        x: x + left * scale - box.x,
        y: y + top * scale - box.y,
      };
    });
  }
  const cropTo = box => ({ doc: { width: box.w, height: box.h }, layers: cut(box), mask: null });

  // Changes the size of a layer. The middle of it stays in place.
  function resize(layer, scale) {
    const { width, height } = layer.picture;
    const low = Math.min(1, 4 / Math.min(width, height));
    const high = Math.max(1, 4 * Math.max(doc.width, doc.height) / Math.max(width, height));
    const next = clamp(scale, low, high);
    return {
      scale: next,
      x: Math.round(layer.x + width * (layer.scale - next) / 2),
      y: Math.round(layer.y + height * (layer.scale - next) / 2),
    };
  }
  const middle = ({ picture }, scale) => ({
    scale,
    x: Math.round((doc.width - picture.width * scale) / 2),
    y: Math.round((doc.height - picture.height * scale) / 2),
  });
  const ratios = ({ picture }) => [doc.width / picture.width, doc.height / picture.height];

  function reorder(by, message) {
    const at = layers.indexOf(current());
    const list = layers.filter(layer => layer.id !== active);
    list.splice(at + by, 0, current());
    return { layers: list, message };
  }

  const edits = {
    crop() {
      if (frame.w === doc.width && frame.h === doc.height) return 'Drag the red corners first';
      return { ...cropTo(frame), message: `Cropped to ${frame.w} × ${frame.h}` };
    },
    trim() {
      const box = pixels.content(flatPixels());
      if (!box) return 'The image is empty';
      if (box.w === doc.width && box.h === doc.height) return 'There are no empty edges';
      return { ...cropTo(box), message: 'Empty edges cut' };
    },
    erase() {
      if (!mask) return 'Select a part first';
      return { ...paint(pixels.erase(current().picture, mask)), message: 'Part deleted' };
    },
    keep() {
      if (!mask) return 'Select a part first';
      return { ...paint(pixels.erase(current().picture, pixels.swap(mask))), message: 'Kept the part. All the rest is deleted' };
    },
    swap() {
      if (!mask) return 'Select a part first';
      return { mask: some(pixels.swap(mask)), message: 'Selection swapped' };
    },
    all: () => ({ mask: new Uint8ClampedArray(current().picture.width * current().picture.height).fill(255), message: 'All selected' }),
    none: () => (mask ? { mask: null, message: 'Nothing is selected' } : 'Nothing is selected'),
    async find() {
      const found = await subjectMask();
      return { mask: some(pixels.combine(mask, found, mode)), message: 'Subject selected. Press Keep part, or fix it with Add and Take away' };
    },
    async subject() {
      const found = await subjectMask();
      return { ...paint(pixels.erase(current().picture, pixels.swap(found))), message: `Only the subject is left. ${FIX}` };
    },
    async background() {
      const { picture, color } = current();
      if (color) return ONE_COLOR;
      const plain = pixels.plainBackground(picture);
      if (plain && plain.clear) return 'The background is already clear';
      // If almost all of the picture is one plain area, the color is not only the background.
      if (plain && pixels.share(picture, plain.mask) < 0.995) {
        return { ...paint(pixels.eraseBackground(picture, plain)), message: 'Background removed' };
      }
      const found = await subjectMask();
      return { ...paint(pixels.erase(picture, pixels.swap(found))), message: `Background removed. ${FIX}` };
    },

    center: () => ({ layers: change(middle(current(), current().scale)), message: 'Layer centered' }),
    fit: () => ({ layers: change(middle(current(), Math.min(...ratios(current())))), message: 'The layer fits inside the image' }),
    fill: () => ({ layers: change(middle(current(), Math.max(...ratios(current())))), message: 'The layer fills the image' }),
    smaller: () => ({ layers: change(resize(current(), current().scale / 1.1)), message: 'Smaller' }),
    larger: () => ({ layers: change(resize(current(), current().scale * 1.1)), message: 'Larger' }),

    up: () => reorder(1, 'Layer moved up'),
    down: () => reorder(-1, 'Layer moved down'),
    removeLayer() {
      const at = layers.indexOf(current());
      const list = layers.filter(layer => layer.id !== active);
      return { layers: list, active: list[Math.max(0, at - 1)].id, mask: null, message: `${current().name} deleted` };
    },
    // Below the chosen layer, because a color on top hides all of the image.
    addColor() {
      if (layers.length >= MAX_LAYERS) return FULL;
      const color = $('color').value;
      const layer = newLayer({ name: 'Color', color, picture: solid(color, doc.width, doc.height) });
      const list = [...layers];
      list.splice(layers.indexOf(current()), 0, layer);
      return { layers: list, active: layer.id, mask: null, message: 'Color added behind the layer. You see it where that layer is clear' };
    },
  };

  const some = list => (list && list.some(value => value > 127) ? list : null);

  async function edit(name) {
    if (busy || drag) return;
    if (!doc) return say('Choose an image first');
    if (current().hidden && PIXEL_EDITS.includes(name)) return say(HIDDEN);
    busy = true;
    try {
      const result = await edits[name]();
      if (typeof result === 'string') return say(result);
      const { message, ...state } = result;
      if (name === 'find' && !SELECT_TOOLS.includes(tool)) tool = 'draw';
      apply(state);
      say(message);
    } catch (error) {
      say(error instanceof ImageError ? error.message : 'That did not work. Try again');
    } finally {
      busy = false;
    }
  }

  document.querySelectorAll('[data-edit]').forEach(button => button.addEventListener('click', () => edit(button.dataset.edit)));

  // A change of the color changes the chosen layer, if that is a color. One use of the color window is one step to undo.
  let beforeColor = null;
  $('color').addEventListener('input', () => {
    if (!doc || busy || drag || !current().color) return;
    beforeColor = beforeColor || snapshot();
    const color = $('color').value;
    const picture = pixels.recolor(current().picture, rgb(color));
    show({ ...snapshot(), layers: change({ color, picture }) });
  });
  $('color').addEventListener('change', () => {
    if (!beforeColor) return;
    remember(beforeColor);
    beforeColor = null;
    refresh();
    say('Color changed');
  });

  const TOOL_HELP = {
    crop: 'Drag the red corners, then press Crop to frame',
    move: 'Drag the layer to move it. Drag a corner to change its size',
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
    say(doc ? TOOL_HELP[tool] : 'Choose an image first');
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
    if (!doc) return say('Choose an image first');
    const side = Math.min(frame.w, frame.h);
    frame = { x: frame.x + Math.floor((frame.w - side) / 2), y: frame.y + Math.floor((frame.h - side) / 2), w: side, h: side };
    refresh();
    say(`Square of ${side} × ${side}. Press Crop to frame`);
  });

  // ---------- Press and drag on the picture ----------

  const pointers = new Map(); // the fingers on the stage
  // One finger: { path } for a selection, { grab, from, frame } for the crop frame, { canvas, at, changed } for the eraser,
  // { layer, corner, from, place } to move a layer
  let drag = null;
  let pinch = null; // two fingers

  function pointAt(event) {
    const box = stage.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  const toPixels = ({ x, y }) => ({ x: (x - view.x) / view.scale, y: (y - view.y) / view.scale }); // can be outside the image
  const toPicture = ({ x, y }) => ({
    x: clamp((x - view.x) / view.scale, 0, doc.width),
    y: clamp((y - view.y) / view.scale, 0, doc.height),
  });

  // Whole pixels, and at least one
  function boxOf(a, b) {
    const x = Math.min(Math.floor(Math.min(a.x, b.x)), doc.width - 1);
    const y = Math.min(Math.floor(Math.min(a.y, b.y)), doc.height - 1);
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
    const [x, w] = move(grab.x, old.x, old.w, dx, doc.width);
    const [y, h] = move(grab.y, old.y, old.h, dy, doc.height);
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
    const { picture, x: left, y: top, scale } = current();
    context.globalCompositeOperation = 'destination-out';
    context.setTransform(1 / scale, 0, 0, 1 / scale, -left / scale, -top / scale); // the eraser is in pixels of the image
    const from = drag.at || to;
    const { size, round } = eraserAt(to);
    const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (round ? Math.max(1, size / 12) : 1)) || 1;
    for (let i = drag.at ? 1 : 0; i <= steps; i++) {
      const { x, y } = eraserAt({ x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps });
      if (x + size <= left || y + size <= top || x >= left + picture.width * scale || y >= top + picture.height * scale) continue;
      drag.changed = true;
      if (round) {
        context.beginPath();
        context.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
        context.fill();
      } else context.fillRect(x, y, size, size);
    }
    drag.at = to;
  }

  // Which corner of the layer is near the press: { x: 0 or 1, y: 0 or 1 }, or null
  function cornerAt(at) {
    const [x, y, w, h] = stageBox(current());
    const near = (value, low, high) => (Math.abs(value - low) < Math.abs(value - high) ? 0 : 1);
    const corner = { x: near(at.x, x, x + w), y: near(at.y, y, y + h) };
    const reach = clamp(Math.min(w, h) / 3, 12, GRIP); // on a small layer, leave room to move it
    return Math.hypot(at.x - x - corner.x * w, at.y - y - corner.y * h) <= reach ? corner : null;
  }

  function moveLayer(at) {
    const { layer, corner, from } = drag;
    const dx = (at.x - from.x) / view.scale;
    const dy = (at.y - from.y) / view.scale;
    if (!corner) {
      drag.place = { x: Math.round(layer.x + dx), y: Math.round(layer.y + dy), scale: layer.scale };
      return;
    }
    // The other corner stays in place, and the shape stays the same.
    const w = layer.picture.width * layer.scale * (corner.x ? 1 : -1);
    const h = layer.picture.height * layer.scale * (corner.y ? 1 : -1);
    const grown = Math.max(0, ((w + dx) * w + (h + dy) * h) / (w * w + h * h));
    const { scale } = resize(layer, layer.scale * grown);
    const move = side => side * (layer.scale - scale);
    drag.place = {
      scale,
      x: Math.round(layer.x + (corner.x ? 0 : move(layer.picture.width))),
      y: Math.round(layer.y + (corner.y ? 0 : move(layer.picture.height))),
    };
  }

  function startPinch() {
    pointer = null;
    if (drag && drag.frame) ({ frame } = drag);
    drag = null; // the first finger was the start of a pinch
    const [a, b] = [...pointers.values()];
    pinch = { gap: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, view };
  }

  stage.addEventListener('pointerdown', event => {
    if (!doc || busy || pointers.size > 1 || (event.pointerType === 'mouse' && event.button)) return;
    if (current().hidden && tool !== 'crop') return say(HIDDEN);
    const at = pointAt(event);
    pointers.set(event.pointerId, at);
    stage.setPointerCapture(event.pointerId);
    if (pointers.size === 2) startPinch();
    else if (tool === 'crop') {
      const grab = grabAt(at);
      if (grab) drag = { grab, from: at, frame };
    } else if (tool === 'move') drag = { layer: current(), corner: cornerAt(at), from: at, place: null };
    else if (tool === 'eraser') {
      clearTimeout(sizeTimer);
      pointer = at;
      drag = { canvas: canvasOf(current().picture), at: null, changed: false };
      eraseTo(toPixels(at));
    } else drag = { path: [toPicture(at)], from: at };
    draw();
  });

  stage.addEventListener('pointermove', event => {
    const at = pointAt(event);
    if (!pointers.has(event.pointerId)) {
      if (tool !== 'eraser' || !doc || event.pointerType === 'touch') return;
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
    } else if (drag && drag.layer) {
      moveLayer(at);
      $('layer-size').textContent = `${Math.round(drag.place.scale * 100)}%`;
    } else if (drag) {
      dragFrame(at);
      $('message').textContent = `${frame.w} × ${frame.h}`;
    }
    draw();
  });

  function select(path, moved) {
    const { picture, x: left, y: top, scale } = current();
    const { width, height } = picture;
    if (tool !== 'colour' && !moved) return say(TOOL_HELP[tool]);
    if (tool === 'colour' && moved) return say('Press one point, and do not drag');
    let found;
    if (tool === 'colour') {
      const x = Math.floor((path[0].x - left) / scale);
      const y = Math.floor((path[0].y - top) / scale);
      if (x < 0 || y < 0 || x >= width || y >= height) return say('The chosen layer is not there. Press on the layer');
      const start = y * width + x;
      found = pixels.flood(picture, [start], [pixels.colourAt(picture.data, start)], Number($('range').value));
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      context.setTransform(1 / scale, 0, 0, 1 / scale, -left / scale, -top / scale); // the path is in pixels of the image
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
      apply({ layers: change({ picture: done.canvas.getContext('2d').getImageData(0, 0, done.canvas.width, done.canvas.height) }) });
      say('Erased');
    } else if (done && done.place && event.type === 'pointerup') {
      apply({ layers: change(done.place) });
      say(done.corner ? 'Layer size changed' : 'Layer moved');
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
    if (!doc || !event.ctrlKey) return; // a pinch on a trackpad. Without ctrlKey, the wheel scrolls the page.
    event.preventDefault();
    const { x, y } = pointAt(event);
    zoomAt(Math.exp(-event.deltaY / 100), x, y);
  }, { passive: false });

  // The arrow keys move the crop frame, or the layer. With Shift, they change the size of the frame.
  stage.addEventListener('keydown', event => {
    const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!by || !doc || !['crop', 'move'].includes(tool) || drag || busy) return;
    event.preventDefault();
    if (tool === 'move') {
      apply({ layers: change({ x: current().x + by[0], y: current().y + by[1] }) });
      return say('Layer moved');
    }
    const size = Math.max(1, Math.round(Math.max(doc.width, doc.height) / 100));
    const side = event.shiftKey ? 1 : 0;
    drag = { grab: { x: by[0] ? side : 0, y: by[1] ? side : 0 }, from: { x: 0, y: 0 }, frame };
    dragFrame({ x: by[0] * size * view.scale, y: by[1] * size * view.scale });
    drag = null;
    refresh();
    say(`${frame.w} × ${frame.h}. Press Crop to frame`);
  });

  // ---------- Open ----------

  // Puts an image in the editor, as a new image or as a new layer. source: { file } or { links }, or a promise for that
  async function open(name, source, key = '') {
    if (busy) return;
    const asLayer = Boolean(doc) && openAs === 'layer';
    if (asLayer && layers.length >= MAX_LAYERS) return say(FULL);
    if (!asLayer && unsaved() && !confirm('Your last edits are not saved. Open another image and lose them?')) return;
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
    if (asLayer) {
      if (drag) return say('Choose the image again');
      const layer = newLayer({ name, picture: next });
      const size = Math.min(1, ...ratios(layer));
      tool = 'move';
      openAs = 'new';
      apply({ layers: [...layers, { ...layer, ...middle(layer, size) }], active: layer.id, mask: null });
    } else {
      const layer = newLayer({ name, picture: next });
      undo = [];
      redo = [];
      doc = null; // a new image gets a new frame and a new view
      show({ doc: { width: next.width, height: next.height }, layers: [layer], active: layer.id, mask: null });
      kept = layers;
      $('title').textContent = name;
      $('filename').value = name.replace(/\.\w{2,4}$/, '').replace(/[^\p{L}\p{N} _().,'!&+-]+/gu, '').trim() || 'image';
      if (key || !targetChosen) $('target').value = key; // a new image must not go to the key of the last image by accident
      if (key) targetChosen = false;
    }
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
    if (!doc) say('Choose an image first');
    else if (!pixels.content(flatPixels())) say('The image is empty. Press Undo');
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
    const made = layers;
    $('connect').hidden = true;
    say(`Saving to ${key.label}`);
    try {
      const local = { blob: await toBlob(shrink(flatten(), SIZE)), time: newTime(key.site, key.local), saved: false };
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
    canvas.width = doc.width;
    canvas.height = doc.height;
    const context = canvas.getContext('2d');
    if ($('type').value === 'jpg') { // a JPG cannot be clear
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(flatten(), 0, 0);
    const made = layers;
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
    if (keys.has(wanted) && sourceOf(keys.get(wanted)) && !doc) openKey(wanted);
    else refresh();
  }).catch(() => say('The list of keys did not load. You can still open an image from this device'));
})();
