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
  const $ = id => document.getElementById(id);

  // ---------- State ----------

  let channels = null;          // one Float32Array for each channel; an edit always makes new arrays
  let part = { a: 0, b: 0 };    // the chosen part, in samples
  let view = { a: 0, b: 0 };    // what the screen shows, in samples
  let lastHandle = 'a';
  let undo = [];
  let redo = [];
  let kept = null;              // the channels that were last opened, saved or downloaded
  let clipboard = null;
  let playing = null;
  let audioContext = null;
  let sounds = [];              // file names in the folder
  let opening = 0;
  let busy = false;
  let githubKey = readKey();

  const size = () => channels[0].length;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const shortest = () => Math.min(NUDGE, size());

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
      return `Copied ${time(b - a)} s. You can paste it here or in another sound`;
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

  const snapshot = () => ({ channels, part: { ...part } });

  function trimHistory() {
    const bytes = () => [...undo, ...redo].reduce((sum, s) => sum + s.channels.length * s.channels[0].length * 4, 0);
    while (undo.length > 1 && bytes() > HISTORY_BYTES) undo.shift();
  }

  function restore(state) {
    const sameLength = size() === state.channels[0].length;
    channels = state.channels;
    part = { ...state.part };
    if (!sameLength) view = { a: 0, b: size() };
    refresh();
  }

  function edit(name) {
    if (busy) return;
    stop();
    const result = edits[name](channels, part);
    if (typeof result === 'string') return say(result);
    undo.push(snapshot());
    redo = [];
    trimHistory();
    restore(result);
    say(result.message);
  }

  function step(from, to, message) {
    if (busy || !from.length) return;
    stop();
    to.push(snapshot());
    restore(from.pop());
    say(message);
  }

  // ---------- Screen ----------

  const canvas = $('canvas');
  const peakCache = new WeakMap();
  const BLOCK = 256;

  // The highest level in each block of samples, so that a long sound draws fast
  function blocks() {
    if (!peakCache.has(channels)) {
      const out = new Float32Array(Math.ceil(size() / BLOCK));
      for (let i = 0; i < out.length; i++) out[i] = peak(channels, i * BLOCK, Math.min(size(), (i + 1) * BLOCK));
      peakCache.set(channels, out);
    }
    return peakCache.get(channels);
  }

  function draw() {
    if (!channels || !canvas.clientWidth) return;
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
    const from = clamp(x(part.a), 0, width);
    const to = clamp(x(part.b), 0, width);
    pen.fillStyle = 'rgb(255 255 255 / 0.32)';
    pen.fillRect(from, 0, to - from, height);

    const perBar = (view.b - view.a) / width * 3;
    const fast = perBar > BLOCK * 2;
    const list = fast ? blocks() : null;
    for (let left = 0; left < width; left += 3) {
      const a = Math.floor(view.a + left / 3 * perBar);
      const b = Math.min(size(), Math.max(a + 1, Math.floor(a + perBar)));
      if (a >= size()) break;
      const top = fast ? peak([list], Math.floor(a / BLOCK), Math.ceil(b / BLOCK)) : peak(channels, a, b);
      const tall = Math.max(2, Math.min(1, top) * (height - 8));
      const chosen = left + 1 >= from && left + 1 <= to;
      pen.fillStyle = chosen ? '#26301a' : 'rgb(38 48 26 / 0.38)';
      pen.fillRect(left, (height - tall) / 2, 2, tall);
    }

    if (playing) {
      const at = x(playing.from + (audioContext.currentTime - playing.since) * RATE);
      pen.fillStyle = '#2456d6';
      pen.fillRect(at - 1.5, 0, 3, height);
    }

    for (const [id, edge] of [['handle-start', 'a'], ['handle-end', 'b']]) {
      const place = x(part[edge]);
      const handle = $(id);
      handle.hidden = place < -0.5 || place > width + 0.5;
      handle.style.transform = `translateX(${place}px)`;
      handle.setAttribute('aria-valuemin', 0);
      handle.setAttribute('aria-valuemax', (size() / RATE).toFixed(2));
      handle.setAttribute('aria-valuenow', (part[edge] / RATE).toFixed(2));
      handle.setAttribute('aria-valuetext', `${time(part[edge])} seconds`);
    }
  }

  function refresh() {
    $('length').textContent = `${time(size())} s`;
    $('start').textContent = time(part.a);
    $('end').textContent = time(part.b);
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
    const shown = view.b - view.a;
    const zoomed = shown < size();
    $('zoom-out').disabled = !zoomed;
    $('zoom-in').disabled = shown <= RATE / 20;
    $('scroll').hidden = !zoomed;
    if (zoomed) $('scroll').value = view.a / (size() - shown) * 1000;
    draw();
  }

  function moveView(start, length) {
    length = Math.round(clamp(length, Math.min(RATE / 20, size()), size()));
    const a = Math.round(clamp(start, 0, size() - length));
    view = { a, b: a + length };
  }

  function zoom(factor) {
    const length = (view.b - view.a) * factor;
    moveView(part[lastHandle] - length / 2, length); // zoom at the edge that was moved last
    refresh();
  }

  function moveEdge(edge, to) {
    stop();
    lastHandle = edge;
    part[edge] = Math.round(edge === 'a'
      ? clamp(to, 0, part.b - shortest())
      : clamp(to, part.a + shortest(), size()));
    refresh();
  }

  function stepEdge(edge, by) {
    moveEdge(edge, part[edge] + by);
    if (part[edge] < view.a || part[edge] > view.b) {
      moveView(part[edge] - (view.b - view.a) / 2, view.b - view.a);
      refresh();
    }
  }

  // Touch anywhere on the wave: the nearest edge moves.
  const wave = $('wave');
  let drag = null;

  wave.addEventListener('pointerdown', event => {
    if (event.button || drag || busy) return;
    const box = wave.getBoundingClientRect();
    const perPixel = (view.b - view.a) / box.width;
    const at = view.a + (event.clientX - box.left) * perPixel;
    const edge = Math.abs(at - part.a) === Math.abs(at - part.b) ? lastHandle
      : Math.abs(at - part.a) < Math.abs(at - part.b) ? 'a' : 'b';
    // Near an edge, keep the distance to the finger so that the edge does not jump.
    const offset = Math.abs(at - part[edge]) / perPixel < 28 ? part[edge] - at : 0;
    drag = { id: event.pointerId, edge, offset, perPixel, left: box.left, before: { ...part } };
    wave.setPointerCapture(event.pointerId);
    moveEdge(edge, at + offset);
  });
  wave.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    moveEdge(drag.edge, view.a + (event.clientX - drag.left) * drag.perPixel + drag.offset);
  });
  wave.addEventListener('pointerup', event => { if (drag && event.pointerId === drag.id) drag = null; });
  wave.addEventListener('pointercancel', event => {
    if (!drag || event.pointerId !== drag.id) return;
    part = drag.before; // it was a page scroll, not an edit
    drag = null;
    refresh();
  });

  for (const [id, edge] of [['handle-start', 'a'], ['handle-end', 'b']]) {
    $(id).addEventListener('keydown', event => {
      const by = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -100, PageUp: 100 }[event.key];
      if (!by || busy) return;
      event.preventDefault();
      stepEdge(edge, by * NUDGE);
    });
  }

  document.querySelectorAll('[data-nudge]').forEach(button => {
    const [edge, sign] = button.dataset.nudge.split(',');
    button.addEventListener('click', () => { if (!busy) stepEdge(edge, sign * NUDGE); });
  });

  $('scroll').addEventListener('input', () => {
    const length = view.b - view.a;
    moveView($('scroll').value / 1000 * (size() - length), length);
    draw();
  });
  $('zoom-in').addEventListener('click', () => zoom(1 / 2));
  $('zoom-out').addEventListener('click', () => zoom(2));
  $('all').addEventListener('click', () => {
    if (busy) return;
    stop();
    part = { a: 0, b: size() };
    view = { ...part };
    refresh();
  });
  $('undo').addEventListener('click', () => step(undo, redo, 'Undone'));
  $('redo').addEventListener('click', () => step(redo, undo, 'Redone'));
  document.querySelectorAll('[data-edit]').forEach(button => {
    button.addEventListener('click', () => edit(button.dataset.edit));
  });
  new ResizeObserver(draw).observe(wave);

  // ---------- Play ----------

  async function play() {
    // Without this, an iPhone in silent mode plays nothing.
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    audioContext = audioContext || new AudioContext();
    const { a, b } = part;
    const wanted = channels;
    await audioContext.resume();
    if (playing || wanted !== channels || $('editor').hidden) return;
    const buffer = audioContext.createBuffer(channels.length, b - a, RATE);
    channels.forEach((c, i) => buffer.copyToChannel(c.subarray(a, b), i));
    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContext.destination);
    source.onended = () => { if (playing && playing.source === source) stop(); };
    source.start();
    playing = { source, from: a, since: audioContext.currentTime };
    $('play').textContent = 'Stop';
    $('play').classList.add('playing');
    (function follow() {
      if (!playing) return;
      draw();
      requestAnimationFrame(follow);
    })();
  }

  function stop() {
    if (!playing) return;
    const { source } = playing;
    playing = null;
    source.stop();
    $('play').textContent = 'Play';
    $('play').classList.remove('playing');
    draw();
  }

  $('play').addEventListener('click', () => {
    if (playing) stop();
    else play().catch(() => say('The sound cannot play. Try again'));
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
    say(channels ? 'Connected. Now you can save to the site' : 'Connected. Choose a sound to edit');
    loadList();
  });

  $('forget').addEventListener('click', () => {
    setKey('');
    say('Key removed from this browser. To cancel the key, delete it on GitHub too');
  });

  // ---------- Open ----------

  const isSound = name => /\.(mp3|wav)$/i.test(name);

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

  const unsaved = () => Boolean(channels) && channels !== kept;

  async function openSound(fileName, read) {
    if (busy) return;
    if (unsaved() && !confirm('Your last edits are not saved. Open another sound and lose them?')) return;
    const turn = ++opening;
    say(`Opening ${fileName}`);
    let decoded;
    try {
      const data = await read();
      decoded = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(data);
      if (!decoded.length) throw new Error('Empty');
    } catch {
      if (turn === opening) say(`${fileName} did not open. It is not a sound file, or the internet stopped`);
      return;
    }
    if (turn !== opening) return;
    channels = Array.from({ length: Math.min(2, decoded.numberOfChannels) }, (_, i) => decoded.getChannelData(i));
    kept = channels;
    undo = [];
    redo = [];
    part = { a: 0, b: size() };
    view = { ...part };
    lastHandle = 'a';
    const [, base, type] = fileName.match(/^(.*?)(?:\.(\w+))?$/);
    $('name').textContent = fileName;
    $('filename').value = base;
    $('type').value = /^wav$/i.test(type) ? 'wav' : 'mp3';
    show('editor');
    showTarget();
    refresh();
    say('Drag the red edges to choose a part');
  }

  function show(panel) {
    $('library').hidden = panel !== 'library';
    $('editor').hidden = panel !== 'editor';
    $('wave').hidden = panel !== 'editor';
    if (panel === 'library') $('scroll').hidden = true;
    $('github').hidden = panel !== 'library' || !githubKey;
    $('back').hidden = !channels;
    scrollTo(0, 0);
  }

  $('file').addEventListener('change', () => {
    const file = $('file').files[0];
    $('file').value = '';
    if (file) openSound(file.name, () => file.arrayBuffer());
  });
  $('search').addEventListener('input', showList);
  $('open').addEventListener('click', () => {
    if (busy) return;
    stop();
    show('library');
    say('Choose a sound to edit');
  });
  $('back').addEventListener('click', () => {
    opening++;
    show('editor');
    refresh();
    say('Drag the red edges to choose a part');
  });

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

  function wavFile() {
    const count = channels.length;
    const bytes = size() * count * 2;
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

  function mp3File() {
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
    stop();
    busy = true;
    const made = channels;
    try {
      say(`Making ${name}`);
      let blob;
      try {
        blob = await (name.toLowerCase().endsWith('.wav') ? wavFile() : mp3File());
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
      $('name').textContent = name;
      showList();
      showTarget();
      say(`Saved ${name}. The site shows it in a few minutes`);
      return true;
    });
  });

  $('filename').addEventListener('input', showTarget);
  $('type').addEventListener('change', showTarget);
  addEventListener('beforeunload', event => { if (unsaved()) event.preventDefault(); });

  showGithub();
  show('library');
  loadList();
})();
