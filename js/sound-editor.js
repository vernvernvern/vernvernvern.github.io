(function () {
  const REPO = 'vernvernvern/vernvernvern.github.io';
  const FOLDER = 'snd';
  const API = `https://api.github.com/repos/${REPO}`;
  const KEY_LINK = 'https://github.com/settings/personal-access-tokens/new?' + new URLSearchParams({
    name: 'Sound editor',
    description: 'Lets the sound editor save sounds to the site',
    target_name: REPO.split('/')[0],
    expires_in: '90',
    contents: 'write',
  });
  const STORE = 'sound-editor-github-key';
  const RATE = 44100;
  const NUDGE = RATE / 100;
  const HISTORY_BYTES = 200e6; // a phone closes the page if it uses too much memory
  const KEY_STEPS = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -100, PageUp: 100 };
  const $ = id => document.getElementById(id);

  // ---------- State ----------

  // A track is never changed in place: each change makes a new track and a new list.
  // channels: one Float32Array for each channel, or null for an empty track. offset: where the track starts, in samples.
  let nextId = 1;
  const newTrack = () => ({ id: nextId++, name: '', channels: null, offset: 0, volume: 1, muted: false });

  let tracks = [newTrack()];
  let active = tracks[0].id;    // the chosen track
  let parts = {};               // the chosen part of each track, in samples from the start of the track
  let view = { a: 0, b: RATE }; // what the screen shows, in samples
  let fit = true;               // show all of the tracks
  let lastHandle = 'a';
  let undo = [];
  let redo = [];
  let kept = tracks;            // the tracks that were last opened, saved or downloaded
  let clipboard = null;
  let playing = null;
  let audioContext = null;
  let sounds = [];              // file names in the folder
  const loading = new Map();    // track id: the newest load for that track
  let busy = false;
  let githubKey = readKey();

  const current = () => tracks.find(t => t.id === active);
  const size = track => (track.channels ? track.channels[0].length : 0);
  const part = () => parts[active] || { a: 0, b: 0 };
  const filled = () => tracks.filter(t => t.channels);
  const contentEnd = () => Math.max(0, ...filled().map(t => t.offset + size(t)));
  // With more than one track, leave room at the end to move a track later.
  const timeline = () => Math.round(contentEnd() * (tracks.length > 1 ? 1.25 : 1)) || RATE;
  const canMove = track => Boolean(track.channels) && (tracks.length > 1 || track.offset > 0);
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

  function change(fields, id = active) {
    tracks = tracks.map(t => (t.id === id ? { ...t, ...fields } : t));
  }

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

  function time(samples) {
    const hundredths = Math.round(samples / RATE * 100);
    const minutes = Math.floor(hundredths / 6000);
    const seconds = ((hundredths % 6000) / 100).toFixed(2);
    return minutes ? `${minutes}:${seconds.padStart(5, '0')}` : seconds;
  }

  // ---------- Sound changes ----------
  // Each one gets the channels and the part, and gives back new channels, the new part and a message.
  // A string means that nothing changed.

  const joinFade = 88; // 2 ms, so that a cut does not click

  function smoothJoin(channel, at) {
    if (at <= 0 || at >= channel.length) return;
    for (let i = 0; i < joinFade; i++) {
      const gain = i / joinFade;
      if (at - 1 - i >= 0) channel[at - 1 - i] *= gain;
      if (at + i < channel.length) channel[at + i] *= gain;
    }
  }

  function join(pieces) {
    const out = new Float32Array(pieces.reduce((sum, p) => sum + p.length, 0));
    let at = 0;
    pieces.forEach(p => { out.set(p, at); at += p.length; });
    let edge = 0;
    pieces.slice(0, -1).forEach(p => { edge += p.length; smoothJoin(out, edge); });
    return out;
  }

  function peak(list, a, b) {
    let top = 0;
    for (const c of list) for (let i = a; i < b; i++) top = Math.max(top, Math.abs(c[i]));
    return top;
  }

  // change(sample, position from 0 to 1) for each sample from a to b
  function mapPart(list, a, b, change) {
    return list.map(c => {
      const out = c.slice();
      for (let i = a; i < b; i++) out[i] = change(c[i], (i - a) / (b - a));
      return out;
    });
  }

  function volume(list, { a, b }, wanted, message) {
    const top = peak(list, a, b);
    if (!top) return 'This part is silent';
    const gain = Math.min(wanted, 1 / top);
    if (wanted > 1 && gain < 1.005) return 'This part is as loud as it can be';
    return { channels: mapPart(list, a, b, s => s * gain), part: { a, b }, message };
  }

  function speed(list, { a, b }, rate, message) {
    const length = Math.max(1, Math.round((b - a) / rate));
    const changed = list.map(c => {
      const middle = new Float32Array(length);
      const at = i => c[clamp(i, a, b - 1)];
      for (let i = 0; i < length; i++) {
        const x = a + i * rate;
        const n = Math.floor(x);
        const t = x - n;
        const [p, q, r, s] = [at(n - 1), at(n), at(n + 1), at(n + 2)];
        middle[i] = q + 0.5 * t * (r - p + t * (2 * p - 5 * q + 4 * r - s + t * (3 * (q - r) + s - p)));
      }
      return join([c.subarray(0, a), middle, c.subarray(b)].filter(p => p.length));
    });
    return { channels: changed, part: { a, b: a + length }, message };
  }

  // With the whole sound chosen, a fade covers up to one second at the edge.
  function fadeLength(list, { a, b }) {
    return b - a < list[0].length ? b - a : Math.min(RATE, Math.round((b - a) / 3));
  }

  const edits = {
    keep(list, { a, b }) {
      if (b - a === list[0].length) return 'Move Start or End first';
      return {
        channels: list.map(c => {
          const out = c.slice(a, b);
          for (let i = 0; i < Math.min(joinFade, out.length); i++) {
            if (a > 0) out[i] *= i / joinFade;
            if (b < c.length) out[out.length - 1 - i] *= i / joinFade;
          }
          return out;
        }),
        part: { a: 0, b: b - a },
        message: 'Kept the part',
      };
    },
    remove(list, { a, b }) {
      if (list[0].length - (b - a) < NUDGE) return 'Move Start or End first';
      return {
        channels: list.map(c => join([c.subarray(0, a), c.subarray(b)].filter(p => p.length))),
        part: { a: 0, b: list[0].length - (b - a) },
        message: `Deleted ${time(b - a)} s`,
      };
    },
    copy(list, { a, b }) {
      clipboard = list.map(c => c.slice(a, b));
      return `Copied ${time(b - a)} s. You can paste it in any track`;
    },
    paste(list, { b }) {
      if (!clipboard) return 'Copy a part first';
      const count = Math.max(list.length, clipboard.length);
      const length = clipboard[0].length;
      return {
        channels: Array.from({ length: count }, (_, i) => {
          const c = list[i] || list[0];
          return join([c.subarray(0, b), clipboard[i] || clipboard[0], c.subarray(b)].filter(p => p.length));
        }),
        part: { a: b, b: b + length },
        message: `Pasted ${time(length)} s`,
      };
    },
    fadeIn(list, part) {
      const n = fadeLength(list, part);
      return { channels: mapPart(list, part.a, part.a + n, (s, x) => s * x), part, message: `Faded in over ${time(n)} s` };
    },
    fadeOut(list, part) {
      const n = fadeLength(list, part);
      return { channels: mapPart(list, part.b - n, part.b, (s, x) => s * (1 - x)), part, message: `Faded out over ${time(n)} s` };
    },
    louder: (list, part) => volume(list, part, 1.41, 'Louder'),
    quieter: (list, part) => volume(list, part, 1 / 1.41, 'Quieter'),
    loudest: (list, part) => volume(list, part, Infinity, 'As loud as it can be'),
    slower: (list, part) => speed(list, part, 1 / 1.1, 'Slower and lower'),
    faster: (list, part) => speed(list, part, 1.1, 'Faster and higher'),
    reverse(list, { a, b }) {
      return {
        channels: list.map(c => { const out = c.slice(); out.subarray(a, b).reverse(); return out; }),
        part: { a, b },
        message: 'Reversed',
      };
    },
  };

  // ---------- History ----------

  const snapshot = () => ({ tracks, active, parts: { ...parts } });

  function remember(before = snapshot()) {
    undo.push(before);
    redo = [];
  }

  function trimHistory() {
    const bytes = () => {
      const used = new Set([...undo, ...redo, { tracks }].flatMap(s => s.tracks.flatMap(t => t.channels || [])));
      return [...used].reduce((sum, c) => sum + c.length * 4, 0);
    };
    while (undo.length > 1 && bytes() > HISTORY_BYTES) undo.shift();
  }

  function restore(state) {
    ({ tracks, active } = state);
    parts = { ...state.parts };
    refresh();
  }

  function edit(name) {
    if (busy) return;
    stop();
    const track = current();
    let result;
    if (track.channels) result = edits[name](track.channels, part());
    else if (name === 'paste' && clipboard) {
      result = { channels: clipboard, part: { a: 0, b: clipboard[0].length }, message: `Pasted ${time(clipboard[0].length)} s` };
    } else result = 'Choose a sound for this track first';
    if (typeof result === 'string') return say(result);
    remember();
    change({ channels: result.channels, name: track.name || 'Pasted part' });
    parts[active] = result.part;
    trimHistory();
    refresh();
    say(result.message);
  }

  function step(from, to, message) {
    if (busy || !from.length) return;
    stop();
    to.push(snapshot());
    restore(from.pop());
    say(message);
  }

  // ---------- Tracks ----------

  function choose(id) {
    if (id === active) return;
    if (playing && playing.track) stop();
    active = id;
    lastHandle = 'a';
    refresh();
    if (!current().channels) $('sounds-panel').open = true;
  }

  $('add').addEventListener('click', () => {
    if (busy) return;
    stop();
    remember();
    const track = newTrack();
    tracks = [...tracks, track];
    active = track.id;
    refresh();
    $('sounds-panel').open = true;
    say(`Track ${tracks.length} added. Choose a sound for it`);
  });

  $('remove').addEventListener('click', () => {
    if (busy || tracks.length === 1) return;
    stop();
    remember();
    const at = tracks.findIndex(t => t.id === active);
    tracks = tracks.filter(t => t.id !== active);
    active = tracks[Math.min(at, tracks.length - 1)].id;
    refresh();
    say(`Track ${at + 1} removed`);
  });

  $('mute').addEventListener('click', () => {
    if (busy) return;
    stop();
    remember();
    change({ muted: !current().muted });
    refresh();
    say(`Track ${tracks.findIndex(t => t.id === active) + 1} is ${current().muted ? 'muted' : 'on'}`);
  });

  // One drag of the volume is one step to undo.
  let beforeVolume = null;
  $('volume').addEventListener('input', () => {
    if (busy) return refresh();
    stop();
    beforeVolume = beforeVolume || snapshot();
    change({ volume: $('volume').value / 100 });
    refresh();
  });
  $('volume').addEventListener('change', () => {
    if (beforeVolume) remember(beforeVolume);
    beforeVolume = null;
    refresh();
  });

  function shift(id, by) {
    const track = tracks.find(t => t.id === id);
    if (busy || !canMove(track) || track.offset + by < 0) return;
    stop();
    remember();
    active = id;
    change({ offset: track.offset + by });
    refresh();
  }

  // All tracks that are not muted, as one sound. If the sum is too loud, all of it gets quieter, so that it does not distort.
  let lastMix = {};
  function mix() {
    if (lastMix.tracks === tracks) return lastMix.channels;
    const heard = filled().filter(t => !t.muted && t.volume > 0);
    let channels = null;
    if (heard.length === 1 && !heard[0].offset && heard[0].volume === 1) channels = heard[0].channels;
    else if (heard.length) {
      const length = Math.max(...heard.map(t => t.offset + size(t)));
      channels = Array.from({ length: Math.max(...heard.map(t => t.channels.length)) }, (_, n) => {
        const out = new Float32Array(length);
        for (const { channels: list, offset, volume: gain } of heard) {
          const from = list[n] || list[0];
          for (let i = 0; i < from.length; i++) out[offset + i] += from[i] * gain;
        }
        return out;
      });
      const top = peak(channels, 0, length);
      if (top > 1) for (const c of channels) for (let i = 0; i < length; i++) c[i] /= top;
    }
    lastMix = { tracks, channels };
    return channels;
  }

  // ---------- Screen ----------

  const lanes = new Map(); // track id: the elements for that track
  const peakCache = new WeakMap();
  const BLOCK = 256;
  let drag = null;
  let pinch = null;

  // The highest level in each block of samples, so that a long sound draws fast
  function blocks(channels) {
    if (!peakCache.has(channels)) {
      const length = channels[0].length;
      const out = new Float32Array(Math.ceil(length / BLOCK));
      for (let i = 0; i < out.length; i++) out[i] = peak(channels, i * BLOCK, Math.min(length, (i + 1) * BLOCK));
      peakCache.set(channels, out);
    }
    return peakCache.get(channels);
  }

  function draw() {
    tracks.forEach(drawLane);
  }

  function drawLane(track) {
    const { canvas } = lanes.get(track.id) || {};
    if (!canvas || !canvas.clientWidth) return;
    const scale = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
    }
    const pen = canvas.getContext('2d');
    pen.setTransform(scale, 0, 0, scale, 0, 0);
    pen.clearRect(0, 0, width, height);

    const x = s => (s - view.a) / (view.b - view.a) * width;
    const chosenTrack = track.id === active;
    const { a: partA, b: partB } = part();
    const { channels, offset } = track;

    if (channels) {
      const length = size(track);
      const left = clamp(x(offset), 0, width);
      pen.fillStyle = 'rgb(38 48 26 / 0.1)';
      pen.fillRect(left, 0, clamp(x(offset + length), 0, width) - left, height);
      const from = clamp(x(offset + partA), 0, width);
      const to = clamp(x(offset + partB), 0, width);
      if (chosenTrack) {
        pen.fillStyle = 'rgb(255 255 255 / 0.38)';
        pen.fillRect(from, 0, to - from, height);
      }
      const perBar = (view.b - view.a) / width * 3;
      const fast = perBar > BLOCK * 2;
      const list = fast ? blocks(channels) : null;
      for (let bar = 0; bar < width; bar += 3) {
        const start = Math.floor(view.a + bar / 3 * perBar) - offset;
        const a = Math.max(0, start);
        const b = Math.min(length, Math.max(start + 1, Math.floor(start + perBar)));
        if (a >= b) continue;
        const top = fast ? peak([list], Math.floor(a / BLOCK), Math.ceil(b / BLOCK)) : peak(channels, a, b);
        const tall = Math.max(2, Math.min(1, top * track.volume) * (height - 8));
        const dark = !track.muted && (!chosenTrack || (bar + 1 >= from && bar + 1 <= to));
        pen.fillStyle = dark ? '#26301a' : 'rgb(38 48 26 / 0.38)';
        pen.fillRect(bar, (height - tall) / 2, 2, tall);
      }
    }

    if (playing && (!playing.track || playing.track === track.id)) {
      const at = x(playing.from + (audioContext.currentTime - playing.since) * RATE);
      pen.fillStyle = '#2456d6';
      pen.fillRect(at - 1.5, 0, 3, height);
    }

    if (!chosenTrack) return;
    for (const [handle, edge] of handles) {
      const place = x(offset + part()[edge]);
      handle.hidden = !channels || place < -0.5 || place > width + 0.5;
      handle.style.transform = `translateX(${place}px)`;
      handle.setAttribute('aria-valuemin', 0);
      handle.setAttribute('aria-valuemax', (size(track) / RATE).toFixed(2));
      handle.setAttribute('aria-valuenow', (part()[edge] / RATE).toFixed(2));
      handle.setAttribute('aria-valuetext', `${time(part()[edge])} seconds`);
    }
  }

  const handles = [['Start', 'a'], ['End', 'b']].map(([label, edge]) => {
    const handle = document.createElement('div');
    handle.className = `handle handle-${label.toLowerCase()}`;
    handle.tabIndex = 0;
    handle.setAttribute('role', 'slider');
    handle.setAttribute('aria-label', `${label} of the part`);
    handle.addEventListener('keydown', event => {
      const by = KEY_STEPS[event.key];
      if (!by || busy) return;
      event.preventDefault();
      stepEdge(edge, by * NUDGE);
    });
    return [handle, edge];
  });

  function makeLane(id) {
    const lane = document.createElement('div');
    lane.className = 'lane';
    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'track-name';
    const label = document.createElement('span');
    name.append(label);
    const wave = document.createElement('div');
    wave.className = 'wave';
    const canvas = document.createElement('canvas');
    wave.append(canvas);
    lane.append(name, wave);

    name.addEventListener('click', () => choose(id));
    name.addEventListener('keydown', event => {
      const by = { ArrowLeft: -1, ArrowRight: 1, PageDown: -100, PageUp: 100 }[event.key];
      if (!by) return;
      event.preventDefault();
      shift(id, by * NUDGE);
    });
    name.addEventListener('pointerdown', event => startMove(event, id, name));
    wave.addEventListener('pointerdown', event => {
      if (id === active) startEdge(event, wave);
    });
    wave.addEventListener('click', () => choose(id));
    for (const element of [name, wave]) {
      element.addEventListener('pointermove', event => { if (drag && event.pointerId === drag.id) drag.move(event); });
      element.addEventListener('pointerup', event => {
        if (!drag || event.pointerId !== drag.id) return;
        const { end } = drag;
        drag = null;
        if (end) end();
      });
      element.addEventListener('pointercancel', event => {
        if (!drag || event.pointerId !== drag.id) return;
        const { before } = drag; // it was a page scroll, not an edit
        drag = null;
        restore(before);
      });
    }
    return { lane, name, label, wave, canvas };
  }

  // Touch anywhere on the wave of the chosen track: the nearest edge moves.
  function startEdge(event, wave) {
    const track = current();
    if (event.button || drag || pinch || busy || !track.channels) return;
    const box = wave.getBoundingClientRect();
    const perPixel = (view.b - view.a) / box.width;
    const place = e => view.a + (e.clientX - box.left) * perPixel - track.offset;
    const at = place(event);
    const { a, b } = part();
    const edge = Math.abs(at - a) === Math.abs(at - b) ? lastHandle
      : Math.abs(at - a) < Math.abs(at - b) ? 'a' : 'b';
    // Near an edge, keep the distance to the finger so that the edge does not jump.
    const gap = Math.abs(at - part()[edge]) / perPixel < 28 ? part()[edge] - at : 0;
    drag = { id: event.pointerId, before: snapshot(), move: e => moveEdge(edge, place(e) + gap) };
    wave.setPointerCapture(event.pointerId);
    moveEdge(edge, at + gap);
  }

  // Drag the name of a track to move the track in time.
  function startMove(event, id, name) {
    const track = tracks.find(t => t.id === id);
    if (event.button || drag || pinch || busy || !canMove(track)) return;
    const perPixel = (view.b - view.a) / name.getBoundingClientRect().width;
    const before = snapshot();
    const edges = [0, ...filled().filter(t => t !== track).flatMap(t => [t.offset, t.offset + size(t)])];
    let moved = false;
    drag = {
      id: event.pointerId,
      before,
      keepView: true,
      move(e) {
        const pixels = e.clientX - event.clientX;
        if (!moved && Math.abs(pixels) < 4) return;
        if (!moved) stop();
        moved = true;
        active = id;
        let offset = Math.max(0, Math.round((track.offset + pixels * perPixel) / NUDGE) * NUDGE);
        // Hold at the start or end of another track.
        const near = edges.find(edge => Math.abs(edge - offset) / perPixel < 6);
        if (near !== undefined) offset = near;
        change({ offset }, id);
        refresh();
      },
      end() {
        if (moved) remember(before);
        refresh();
      },
    };
    name.setPointerCapture(event.pointerId);
  }

  // Two fingers: spread or pinch to zoom, move both to go along the sound.
  // These are touch events, because only they can stop the page from scrolling at the same time.
  function fingers(event) {
    const box = $('lanes').getBoundingClientRect();
    const [one, two] = event.touches;
    return {
      middle: ((one.clientX + two.clientX) / 2 - box.left) / box.width, // 0 is the left of the screen, 1 is the right
      apart: Math.max(20, Math.hypot(one.clientX - two.clientX, one.clientY - two.clientY)),
    };
  }

  function startPinch(event) {
    if (event.touches.length !== 2 || !contentEnd()) return;
    if (event.cancelable) event.preventDefault();
    if (drag) {
      const { before } = drag; // the first finger was part of the pinch, not an edit
      drag = null;
      restore(before);
    }
    const { middle, apart } = fingers(event);
    const length = view.b - view.a;
    pinch = { apart, length, at: view.a + middle * length };
  }

  function movePinch(event) {
    if (!pinch || event.touches.length !== 2) return;
    if (event.cancelable) event.preventDefault();
    const { middle, apart } = fingers(event);
    const length = clamp(pinch.length * pinch.apart / apart, RATE / 20, timeline());
    moveView(pinch.at - middle * length, length); // the same sound stays under the fingers
    refresh();
  }

  const endPinch = event => { if (event.touches.length < 2) pinch = null; };
  $('lanes').addEventListener('touchstart', startPinch, { passive: false });
  $('lanes').addEventListener('touchmove', movePinch, { passive: false });
  $('lanes').addEventListener('touchend', endPinch);
  $('lanes').addEventListener('touchcancel', endPinch);

  function refresh() {
    const track = current();
    const number = tracks.indexOf(track) + 1;

    if (!(drag && drag.keepView)) {
      if (fit) view = { a: 0, b: timeline() };
      else moveView(view.a, view.b - view.a);
    }

    for (const [id, { lane }] of lanes) {
      if (tracks.some(t => t.id === id)) continue;
      lane.remove();
      lanes.delete(id);
    }
    tracks.forEach((t, i) => {
      if (!lanes.has(t.id)) lanes.set(t.id, makeLane(t.id));
      const { lane, name, label, wave } = lanes.get(t.id);
      if ($('lanes').children[i] !== lane) $('lanes').insertBefore(lane, $('lanes').children[i] || null);
      label.textContent = `${i + 1} ${t.name || 'Empty'}${t.muted ? ' (muted)' : ''}`;
      name.setAttribute('aria-pressed', t.id === active);
      name.classList.toggle('movable', canMove(t));
      lane.classList.toggle('active', t.id === active);
      wave.classList.toggle('empty', !t.channels);
    });
    $('lanes').dataset.count = contentEnd() ? Math.min(3, tracks.length) : 3; // small lanes until a sound is open
    const { wave } = lanes.get(active);
    if (handles[0][0].parentNode !== wave) wave.append(...handles.map(([handle]) => handle));

    $('title').textContent = tracks.length === 1 ? '1 track' : `${tracks.length} tracks`;
    $('length').textContent = `${time(contentEnd())} s`;
    $('sounds-for').textContent = `Sound for track ${number}`;
    $('track-title').textContent = `Track ${number}`;
    $('start').textContent = time(part().a);
    $('end').textContent = time(part().b);
    $('position').textContent = time(track.offset);
    $('volume').value = track.volume * 100;
    $('mute').textContent = track.muted ? 'Unmute' : 'Mute';
    $('remove').disabled = tracks.length === 1;
    document.querySelectorAll('[data-shift]').forEach(button => { button.disabled = !canMove(track); });
    $('mixed').hidden = tracks.length === 1;

    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
    const shown = view.b - view.a;
    $('zoom-out').disabled = fit;
    $('zoom-in').disabled = shown <= RATE / 20 || !contentEnd();
    $('scroll').hidden = fit;
    if (!fit) $('scroll').value = view.a / (timeline() - shown) * 1000;
    draw();
  }

  function moveView(start, length) {
    const whole = timeline();
    length = Math.round(clamp(length, Math.min(RATE / 20, whole), whole));
    const a = Math.round(clamp(start, 0, whole - length));
    view = { a, b: a + length };
    fit = length >= whole;
  }

  function zoom(factor) {
    const length = (view.b - view.a) * factor;
    const track = current();
    const middle = track.channels ? track.offset + part()[lastHandle] : (view.a + view.b) / 2;
    moveView(middle - length / 2, length); // zoom at the edge that was moved last
    refresh();
  }

  function moveEdge(edge, to) {
    stop();
    lastHandle = edge;
    const { a, b } = part();
    const whole = size(current());
    const shortest = Math.min(NUDGE, whole);
    parts[active] = edge === 'a'
      ? { a: Math.round(clamp(to, 0, b - shortest)), b }
      : { a, b: Math.round(clamp(to, a + shortest, whole)) };
    refresh();
  }

  function stepEdge(edge, by) {
    if (busy || !current().channels) return;
    moveEdge(edge, part()[edge] + by);
    const at = current().offset + part()[edge];
    if (at < view.a || at > view.b) {
      moveView(at - (view.b - view.a) / 2, view.b - view.a);
      refresh();
    }
  }

  document.querySelectorAll('[data-nudge]').forEach(button => {
    const [edge, sign] = button.dataset.nudge.split(',');
    button.addEventListener('click', () => stepEdge(edge, sign * NUDGE));
  });
  document.querySelectorAll('[data-shift]').forEach(button => {
    button.addEventListener('click', () => {
      const by = button.dataset.shift * NUDGE;
      shift(active, Math.max(by, -current().offset));
    });
  });

  $('scroll').addEventListener('input', () => {
    const length = view.b - view.a;
    moveView($('scroll').value / 1000 * (timeline() - length), length);
    draw();
  });
  $('zoom-in').addEventListener('click', () => zoom(1 / 2));
  $('zoom-out').addEventListener('click', () => zoom(2));
  $('all').addEventListener('click', () => {
    if (busy) return;
    stop();
    parts[active] = { a: 0, b: size(current()) };
    fit = true;
    refresh();
  });
  $('undo').addEventListener('click', () => step(undo, redo, 'Undone'));
  $('redo').addEventListener('click', () => step(redo, undo, 'Redone'));
  document.querySelectorAll('[data-edit]').forEach(button => {
    button.addEventListener('click', () => edit(button.dataset.edit));
  });
  new ResizeObserver(draw).observe($('lanes'));

  // ---------- Play ----------

  const PLAY_LABELS = { 'play-all': 'Play all', 'play-part': 'Play part' };
  let playTurn = 0;

  // track: the only track to show the play line on, or null for all of them
  async function play(button, list, gain, from, track) {
    // Without this, an iPhone in silent mode plays nothing.
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    audioContext = audioContext || new AudioContext();
    const turn = ++playTurn;
    await audioContext.resume();
    if (turn !== playTurn) return;
    const buffer = audioContext.createBuffer(list.length, list[0].length, RATE);
    list.forEach((c, i) => buffer.copyToChannel(c, i));
    const source = audioContext.createBufferSource();
    const level = audioContext.createGain();
    level.gain.value = gain;
    source.buffer = buffer;
    source.connect(level).connect(audioContext.destination);
    source.onended = () => { if (playing && playing.source === source) stop(); };
    source.start();
    playing = { source, button, from, track, since: audioContext.currentTime };
    $(button).textContent = 'Stop';
    $(button).classList.add('playing');
    (function follow() {
      if (!playing || playing.source !== source) return;
      draw();
      requestAnimationFrame(follow);
    })();
  }

  function stop() {
    playTurn++; // also cancels a sound that did not start yet
    if (!playing) return;
    const { source, button } = playing;
    playing = null;
    source.stop();
    $(button).textContent = PLAY_LABELS[button];
    $(button).classList.remove('playing');
    draw();
  }

  function press(button, begin) {
    $(button).addEventListener('click', () => {
      const again = playing && playing.button === button;
      stop();
      if (!again) Promise.resolve(begin()).catch(() => say('The sound cannot play. Try again'));
    });
  }

  press('play-all', () => {
    if (!filled().length) return say('Choose a sound first');
    const list = mix();
    if (!list) return say('All tracks are muted');
    return play('play-all', list, 1, 0, null);
  });
  press('play-part', () => {
    const track = current();
    if (!track.channels) return say('Choose a sound for this track first');
    const { a, b } = part();
    return play('play-part', track.channels.map(c => c.subarray(a, b)), track.volume, track.offset + a, track.id);
  });

  // ---------- GitHub ----------

  function readKey() {
    try { return localStorage.getItem(STORE) || ''; } catch { return ''; }
  }

  function setKey(key) {
    githubKey = key;
    try {
      if (key) localStorage.setItem(STORE, key);
      else localStorage.removeItem(STORE);
    } catch { /* private browsing: the key works until the page closes */ }
    showGithub();
  }

  function showGithub() {
    $('github-setup').hidden = Boolean(githubKey);
    $('github-ready').hidden = !githubKey;
    if (githubKey) $('github').hidden = false;
  }

  class GithubError extends Error {
    constructor(status) {
      super({
        401: 'GitHub did not accept the key. It is wrong or too old. Make a new one below',
        403: 'The key cannot save. Make a new one with Contents set to Read and write',
        404: 'The key cannot reach the site files. Make a new one for the correct repository',
        409: 'The file changed on GitHub at the same time. Try again',
        413: 'The file is too large for GitHub. Choose MP3, or make it shorter',
        422: 'GitHub did not accept the file. Choose MP3, or make it shorter',
      }[status] || `GitHub has a problem (${status}). Try again later`);
      this.status = status;
    }
  }

  async function github(path, { key = githubKey, accept = 'application/vnd.github+json', ...options } = {}) {
    const response = await fetch(API + path, {
      ...options,
      cache: 'no-store',
      headers: { Accept: accept, Authorization: `Bearer ${key}`, 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!response.ok) throw new GithubError(response.status);
    return response;
  }

  const filePath = name => `${FOLDER}/${encodeURIComponent(name)}`;
  const listFolder = async () => (await github(`/contents/${FOLDER}`)).json();

  function explain(error) {
    if (error.status === 401) setKey('');
    if ([401, 403, 404].includes(error.status)) $('github').hidden = false;
    say(error instanceof GithubError ? error.message : 'No connection to GitHub. Check the internet, then try again');
  }

  $('key-link').href = KEY_LINK;
  $('repo-name').textContent = REPO.split('/')[1];

  $('key-form').addEventListener('submit', async event => {
    event.preventDefault();
    const key = $('key').value.trim();
    // Only characters that can be in a key; others cannot go in a request.
    if (!/^[\w-]+$/.test(key)) return say('That is not a GitHub key. Copy the full key, then paste it again');
    say('Checking the key');
    try {
      // A public repository can be read with any key, so test a write. A blob is in no commit, and changes no files.
      await github('/git/blobs', { key, method: 'POST', body: JSON.stringify({ content: 'Sound editor key test', encoding: 'utf-8' }) });
    } catch (error) {
      return explain(error);
    }
    $('key').value = '';
    setKey(key);
    say('Connected. Now you can save to the site');
    loadList();
  });

  $('forget').addEventListener('click', () => {
    setKey('');
    say('Key removed from this browser. To cancel the key, delete it on GitHub too');
  });

  // ---------- Open ----------

  const isSound = name => /\.(mp3|wav|m4a)$/i.test(name);

  async function loadList() {
    let names;
    try {
      if (!githubKey) throw new Error('No key');
      names = (await listFolder()).filter(f => f.type === 'file').map(f => f.name);
    } catch (error) {
      if (githubKey) explain(error);
      try {
        const response = await fetch('sounds.json', { cache: 'no-cache' });
        if (!response.ok) throw new Error(response.status);
        names = (await response.json()).map(path => path.split('/').pop());
      } catch {
        if (!sounds.length) say('The list of sounds did not load. Reload the page');
        return;
      }
    }
    sounds = names.filter(isSound).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true }));
    showList();
    showTarget();
  }

  function showList() {
    const find = $('search').value.trim().toLowerCase();
    const found = sounds.filter(name => name.toLowerCase().includes(find));
    $('sounds').replaceChildren(...found.map(name => {
      const [, base, type] = name.match(/^(.*)\.(\w+)$/);
      const button = document.createElement('button');
      button.type = 'button';
      const label = document.createElement('span');
      label.textContent = base;
      const kind = document.createElement('span');
      kind.className = 'type';
      kind.textContent = type.toUpperCase();
      button.append(label, kind);
      button.addEventListener('click', () => openSound(name, () => getFile(name)));
      const item = document.createElement('li');
      item.append(button);
      return item;
    }));
    if (!found.length && sounds.length) {
      const item = document.createElement('li');
      item.textContent = 'No sound has that name';
      $('sounds').append(item);
    }
  }

  // With a key, read from the repository: a new save is there at once, but takes a few minutes to reach the site.
  async function getFile(name) {
    if (githubKey) {
      try {
        return await (await github(`/contents/${filePath(name)}`, { accept: 'application/vnd.github.raw+json' })).arrayBuffer();
      } catch { /* use the site */ }
    }
    const response = await fetch(filePath(name), { cache: 'no-cache' });
    if (!response.ok) throw new Error(response.status);
    return response.arrayBuffer();
  }

  const unsaved = () => filled().length > 0 && tracks !== kept;

  // Puts a sound in the chosen track. Undo brings back what was there.
  async function openSound(fileName, read) {
    if (busy) return;
    const id = active;
    const turn = {};
    loading.set(id, turn);
    say(`Opening ${fileName}`);
    let decoded;
    try {
      const data = await read();
      decoded = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(data);
      if (!decoded.length) throw new Error('Empty');
    } catch {
      if (loading.get(id) === turn) say(`${fileName} did not open. It is not a sound file, or the internet stopped`);
      return;
    }
    const number = tracks.findIndex(t => t.id === id) + 1;
    if (loading.get(id) !== turn || !number) return;
    if (busy) return say('The editor was saving. Choose the sound again');
    stop();
    const clean = !unsaved();
    const before = filled().filter(t => t.id !== id);
    const first = !filled().length;
    if (!first) remember();
    const channels = Array.from({ length: Math.min(2, decoded.numberOfChannels) }, (_, i) => decoded.getChannelData(i));
    change({ channels, name: fileName }, id);
    parts[id] = { a: 0, b: channels[0].length };
    if (clean && !before.length) kept = tracks; // only an unchanged file is open
    fit = true;
    trimHistory();

    const [, base, type] = fileName.match(/^(.*?)(?:\.(\w+))?$/);
    if (!before.length) {
      $('filename').value = base;
      $('type').value = /^wav$/i.test(type) ? 'wav' : 'mp3';
    } else if (before.length === 1 && $('filename').value === before[0].name.replace(/\.\w+$/, '')) {
      $('filename').value += ' mix'; // so that a mix does not replace the first sound by accident
    }
    showTarget();
    refresh();
    if (matchMedia('(max-width: 699px)').matches) {
      $('sounds-panel').open = false; // make room for the tools
      scrollTo(0, 0);
    }
    say(tracks.length > 1 ? `Track ${number} is ready. Drag its name to move it in time` : `Drag the red edges to choose a part${matchMedia('(pointer: coarse)').matches ? '. Pinch to zoom' : ''}`);
  }

  $('file').addEventListener('change', () => {
    const file = $('file').files[0];
    $('file').value = '';
    if (file) openSound(file.name, () => file.arrayBuffer());
  });
  $('search').addEventListener('input', showList);

  // ---------- Save ----------

  // The name to save as. A name that differs only in capitals counts as the same file.
  function target() {
    const base = $('filename').value.trim().normalize('NFC');
    const name = `${base}.${$('type').value}`;
    const existing = sounds.find(s => s.toLowerCase() === name.toLowerCase());
    // GitHub Pages does not publish a file that starts with a dot, _ or #.
    const valid = Boolean(existing) || /^[\p{L}\p{N}][\p{L}\p{N}\p{M} _\-().,'!&+]*$/u.test(base);
    return { name: existing || name, replaces: Boolean(existing), valid };
  }

  function showTarget() {
    const { name, replaces } = target();
    $('save').textContent = replaces ? `Replace ${name} on site` : 'Save to site as a new sound';
  }

  function wavFile(channels) {
    const count = channels.length;
    const bytes = channels[0].length * count * 2;
    const data = new DataView(new ArrayBuffer(44 + bytes));
    const text = (at, value) => [...value].forEach((c, i) => data.setUint8(at + i, c.charCodeAt(0)));
    text(0, 'RIFF');
    data.setUint32(4, 36 + bytes, true);
    text(8, 'WAVEfmt ');
    data.setUint32(16, 16, true);
    data.setUint16(20, 1, true);
    data.setUint16(22, count, true);
    data.setUint32(24, RATE, true);
    data.setUint32(28, RATE * count * 2, true);
    data.setUint16(32, count * 2, true);
    data.setUint16(34, 16, true);
    text(36, 'data');
    data.setUint32(40, bytes, true);
    const samples = new Int16Array(data.buffer, 44); // phones and computers are little-endian, as is WAV
    channels.forEach((c, n) => toInt16(c, samples, n, count));
    return new Blob([data], { type: 'audio/wav' });
  }

  function toInt16(from, to, start = 0, step = 1) {
    for (let i = 0; i < from.length; i++) to[start + i * step] = Math.round(clamp(from[i], -1, 1) * 32767);
    return to;
  }

  function mp3File(channels) {
    return new Promise((resolve, reject) => {
      const worker = new Worker('js/sound-editor-mp3.js');
      const whole = channels.map(c => toInt16(c, new Int16Array(c.length)));
      worker.onmessage = event => { worker.terminate(); resolve(event.data); };
      worker.onerror = () => { worker.terminate(); reject(new Error('MP3')); };
      worker.postMessage({ channels: whole, rate: RATE }, whole.map(c => c.buffer));
    });
  }

  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function withFile(use) {
    if (busy) return;
    const { name, valid } = target();
    if (!valid) return say('Change the file name. Start with a letter or number, and use no / or other signs');
    if (!filled().length) return say('Choose a sound first');
    stop();
    const channels = mix();
    if (!channels) return say('All tracks are muted');
    busy = true;
    const made = tracks;
    try {
      say(`Making ${name}`);
      let blob;
      try {
        blob = await (name.toLowerCase().endsWith('.wav') ? wavFile(channels) : mp3File(channels));
      } catch {
        return say('The file was not made. Try the other type');
      }
      if (await use(name, blob)) kept = made;
    } finally {
      busy = false;
    }
  }

  $('download').addEventListener('click', () => withFile((name, blob) => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    say(`Downloaded ${name}`);
    return true;
  }));

  $('save').addEventListener('click', () => {
    if (!githubKey) {
      $('github').hidden = false;
      $('github').scrollIntoView();
      return say('Connect GitHub first. See the steps below');
    }
    if (!filled().length) return say('Choose a sound first');
    const { name, replaces, valid } = target();
    if (valid && replaces && !confirm(`Replace ${name} on the site?`)) return;
    withFile(async (name, blob) => {
      try {
        say(`Saving ${name}`);
        const old = (await listFolder()).find(f => f.name === name);
        if (old && !replaces) {
          sounds.push(name);
          showTarget();
          say(`${name} is already on the site. Press Replace, or change the name`);
          return false;
        }
        await github(`/contents/${filePath(name)}`, {
          method: 'PUT',
          body: JSON.stringify({
            message: `${old ? 'Update' : 'Add'} ${name} with the sound editor`,
            content: await toBase64(blob),
            ...(old && { sha: old.sha }),
          }),
        });
      } catch (error) {
        explain(error);
        return false;
      }
      if (!sounds.includes(name)) sounds.push(name);
      showList();
      showTarget();
      say(`Saved ${name}. The site shows it in a few minutes`);
      return true;
    });
  });

  $('filename').addEventListener('input', showTarget);
  $('type').addEventListener('change', showTarget);
  // An iPhone does not ask before it leaves a page, so the links ask. The browser then does not have to ask again.
  let leaving = false;
  document.querySelectorAll('.page-link').forEach(link => link.addEventListener('click', event => {
    if (unsaved() && !confirm('Your last edits are not saved. Leave the editor and lose them?')) event.preventDefault();
    else leaving = !(event.metaKey || event.ctrlKey || event.shiftKey); // these open a new tab
  }));
  addEventListener('pageshow', () => { leaving = false; });
  addEventListener('beforeunload', event => { if (unsaved() && !leaving) event.preventDefault(); });

  showGithub();
  if (location.hash === '#github') { // the soundboard links here to connect GitHub
    $('github').hidden = false;
    $('github').scrollIntoView();
  }
  showTarget();
  refresh();
  loadList();
})();
