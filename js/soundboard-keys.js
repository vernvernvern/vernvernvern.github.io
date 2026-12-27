// Add keys: make a key for an uploaded sound, and change the name of a key or remove it.
// Each sound in snd/ has a key, unless _data/keys.json says that the key was removed.
// A change is first kept in this browser. "Save to site" then puts the changes in _data/keys.json
// and the uploaded sounds in snd/, for all devices. GitHub Pages makes the keys from these.
(function () {
  const { GithubError, readKey, contents, upload, commit } = window.soundboardGithub;
  const { LABEL_LENGTH, makeLabel, addKey, removeKey, labelKey } = window.soundboard;
  const LIST = '_data/keys.json';
  const TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4' };
  const MAX_MB = 10; // each visitor loads each key's sound
  const PUBLISH_TIME = 24 * 60 * 60 * 1000; // after this, a saved change must be on the site
  const $ = id => document.getElementById(id);

  const board = document.querySelector('main');
  const now = $('now');
  const dialog = $('keys-dialog');
  const message = $('keys-message');

  const fileOf = element => element.dataset.sound.split('/').pop();
  const isSound = name => /\.(mp3|wav|m4a)$/i.test(name);
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();

  const site = new Map();    // sound file name -> { label, time, removed }: the keys on the site that can change
  const changes = new Map(); // sound file name -> { label, time, added, blob, removed, saved }: the changes in this browser
  const added = new Map();   // sound file name -> the element of its key on the board
  let sounds = null;         // the sound files on the site

  board.querySelectorAll('[data-added]').forEach(element => {
    const name = fileOf(element);
    site.set(name, { label: element.querySelector('.label').textContent, time: Number(element.dataset.added) });
    added.set(name, element);
  });

  try {
    JSON.parse(board.dataset.removed).forEach(({ sound, label, time }) => site.set(sound, { label, time, removed: true }));
  } catch {} // the list is only there after GitHub Pages makes the page

  // Makes the board show the change.
  function draw(name) {
    const change = changes.get(name) || site.get(name);
    const wanted = change && !change.removed;
    const element = added.get(name);
    if (!wanted) {
      if (element) removeKey(element);
      added.delete(name);
      return;
    }
    const { label } = change;
    if (element) labelKey(element, label);
    else added.set(name, addKey(`snd/${name}`, label, change.blob ? URL.createObjectURL(change.blob) : ''));
  }

  // ---------- This browser ----------

  let opened = null;
  function store(mode, use) {
    opened = opened || new Promise((resolve, reject) => {
      const request = indexedDB.open('soundboard-keys', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('keys');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return opened.then(database => new Promise((resolve, reject) => {
      const transaction = database.transaction('keys', mode);
      use(transaction.objectStore('keys'));
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    }));
  }

  // Returns false if the browser cannot keep the change, for example in private browsing.
  async function setChange(name, change) {
    if (change) change.added = (changes.get(name) || change).added || change.time; // keeps the order of the keys
    if (change) changes.set(name, change);
    else changes.delete(name);
    draw(name);
    try {
      await store('readwrite', keys => (change ? keys.put(change, name) : keys.delete(name)));
      return true;
    } catch {
      return false;
    }
  }

  async function loadChanges() {
    const found = new Map();
    await store('readonly', keys => {
      keys.openCursor().onsuccess = event => {
        const cursor = event.target.result;
        if (!cursor) return;
        found.set(cursor.key, cursor.value);
        cursor.continue();
      };
    });
    [...found].sort(([, a], [, b]) => a.added - b.added).forEach(([name, change]) => {
      const onSite = site.get(name);
      const published = onSite && onSite.time >= change.time;
      if (published || (change.saved && Date.now() - change.time > PUBLISH_TIME)) {
        store('readwrite', keys => keys.delete(name)).catch(() => {});
      } else {
        changes.set(name, change);
        draw(name);
      }
    });
  }

  function newTime(name) {
    const times = [site.get(name), changes.get(name)].map(entry => (entry ? entry.time + 1 : 0));
    return Math.max(Date.now(), ...times);
  }

  const labelOf = name => (changes.get(name) || site.get(name)).label;
  const unsaved = () => [...changes].filter(([, change]) => !change.saved);

  function setLabel(name, label) {
    const { blob = null } = changes.get(name) || {};
    return setChange(name, { label, blob, time: newTime(name), removed: false, saved: false });
  }

  function remove(name) {
    const change = changes.get(name);
    // The site does not have this key, so there is nothing to remove there.
    if (!site.has(name) && !(change && (change.saved || change.sent))) return setChange(name, null);
    return setChange(name, { label: labelOf(name), blob: null, time: newTime(name), removed: true, saved: false });
  }

  // ---------- Sounds ----------

  async function loadSounds() {
    const response = await fetch('sounds.json', { cache: 'no-cache' });
    if (!response.ok) throw new Error(response.status);
    sounds = (await response.json()).map(path => path.split('/').pop()).filter(isSound)
      .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true }));
  }

  // A file name that is safe in a link, and that no other sound has.
  function freeName(fileName) {
    const [, base, type] = fileName.normalize('NFC').match(/^(.*)\.(\w+)$/);
    const clean = base.replace(/[^\p{L}\p{N} _'-]+/gu, '-').replace(/^[^\p{L}\p{N}]+/u, '').trim().slice(0, 80).trim() || 'sound';
    const taken = [...sounds, ...changes.keys(), ...site.keys()];
    let name = `${clean}.${type.toLowerCase()}`;
    for (let i = 2; taken.some(other => same(other, name)); i++) name = `${clean} ${i}.${type.toLowerCase()}`;
    return name;
  }

  // Gives the reason that a file cannot be used, or '' if it is good.
  async function checkFile(file) {
    if (!isSound(file.name)) return `${file.name} is not an MP3, WAV, or M4A file`;
    if (file.size > MAX_MB * 1e6) return `${file.name} is too large. The limit is ${MAX_MB} MB`;
    try {
      const decoded = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await file.arrayBuffer());
      return decoded.length ? '' : `${file.name} has no sound in it`;
    } catch {
      return `${file.name} is not a sound that this browser can open`;
    }
  }

  // ---------- Listen ----------

  const preview = new Audio();
  let heard = null; // the button of the sound that plays

  function stopPreview() {
    preview.pause();
    if (heard) {
      heard.textContent = '▶';
      heard.setAttribute('aria-label', heard.getAttribute('aria-label').replace('Stop', 'Play'));
    }
    heard = null;
  }

  function listen(button, name) {
    const again = heard === button;
    stopPreview();
    if (again) return;
    heard = button;
    button.textContent = '■';
    button.setAttribute('aria-label', button.getAttribute('aria-label').replace('Play', 'Stop'));
    preview.src = `snd/${encodeURIComponent(name)}`;
    preview.play().catch(error => {
      if (error.name === 'AbortError') return; // stopped before the sound loaded
      stopPreview();
      say(`Can't play ${name}`);
    });
  }
  preview.addEventListener('ended', stopPreview);

  // ---------- The window ----------

  let busy = false;
  const say = text => { message.textContent = text; };

  function make(tag, className, text = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    if (tag === 'button') element.type = 'button';
    return element;
  }

  function addedRow(name) {
    const row = make('li', 'key-row');
    const input = make('input', 'key-label');
    input.value = labelOf(name);
    input.maxLength = LABEL_LENGTH;
    input.setAttribute('aria-label', `Name on the key for ${name}`);
    input.addEventListener('change', () => {
      const label = input.value.trim();
      if (!label || label === labelOf(name)) {
        input.value = labelOf(name);
        return;
      }
      input.value = label;
      setLabel(name, label).then(told('Name changed'));
      refreshButtons();
    });
    input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); });
    const button = make('button', 'row-button', 'Remove');
    button.setAttribute('aria-label', `Remove ${labelOf(name)}`);
    button.addEventListener('click', () => {
      const label = labelOf(name);
      const index = [...row.parentElement.children].indexOf(row);
      remove(name).then(told(`Removed ${label}`));
      refresh();
      focusRow('added-keys', index);
    });
    row.append(input, button);
    return row;
  }

  function soundRow(name, index) {
    const row = make('li', 'key-row');
    const label = makeLabel(name);
    const play = make('button', 'row-button row-play', '▶');
    play.setAttribute('aria-label', `Play ${label}`);
    play.addEventListener('click', () => listen(play, name));
    const button = make('button', 'row-button', 'Add');
    button.setAttribute('aria-label', `Add ${label}`);
    button.addEventListener('click', () => {
      setLabel(name, label).then(told(`Added ${label}`));
      refresh();
      focusRow('free-sounds', index);
    });
    row.append(play, make('span', 'key-label', label), button);
    return row;
  }

  // The pressed button is gone, so go to the one that took its place.
  function focusRow(list, index) {
    const buttons = $(list).querySelectorAll('.row-button:not(.row-play)');
    const next = buttons[Math.min(index, buttons.length - 1)] || $('keys-close');
    next.focus({ preventScroll: true });
  }

  // After a change: tells the person where the change is kept.
  const told = text => kept => say(!unsaved().length ? text
    : kept ? `${text} on this device. Press Save to site for all devices`
      : `${text} until you close this page. Press Save to site to keep it`);

  function refreshButtons() {
    $('keys-save').hidden = !unsaved().length;
    dialog.querySelectorAll('button:not(#keys-close), input').forEach(control => { control.disabled = busy; });
  }

  function refresh() {
    stopPreview();
    const find = $('keys-search').value.trim().toLowerCase();
    const matches = (name, label) => `${name} ${label}`.toLowerCase().includes(find);
    const names = [...added.keys()].filter(name => matches(name, labelOf(name)));
    $('added-title').hidden = !names.length;
    $('added-keys').replaceChildren(...names.map(addedRow));

    const used = [...board.querySelectorAll('[data-sound]')].map(fileOf);
    const free = (sounds || []).filter(name => !used.includes(name));
    const found = free.filter(name => matches(name, makeLabel(name)));
    $('free-sounds').replaceChildren(...found.map(soundRow));
    if (sounds && !found.length) {
      $('free-sounds').append(make('li', 'key-row', free.length ? 'No sound has that name' : 'All sounds have a key'));
    }
    refreshButtons();
  }

  async function open() {
    $('stop').click();
    $('keys-search').value = '';
    $('keys-connect').hidden = true;
    say(unsaved().length ? 'Some changes are only on this device' : 'Upload a sound, or change a key');
    dialog.showModal();
    refresh();
    try {
      await loadSounds();
      refresh();
    } catch {
      if (!sounds) say('The list of sounds did not load. Check the internet, then open this window again');
    }
  }

  async function work(start, use) {
    if (busy) return;
    busy = true;
    say(start);
    refreshButtons();
    let result;
    try {
      result = await use();
    } catch (error) {
      if (error instanceof GithubError || error instanceof NameError) result = error.message;
      else result = 'No connection. Check the internet, then try again';
      if (error.badKey) $('keys-connect').hidden = false;
    } finally {
      busy = false;
    }
    refresh();
    say(result);
  }

  $('keys-file').addEventListener('change', event => {
    const files = [...event.target.files];
    event.target.value = ''; // so that the same file can be chosen again
    if (!files.length) return;
    work('Reading the sound', async () => {
      if (!sounds) await loadSounds(); // to find a name that no other sound has
      const problems = [];
      const labels = [];
      let allKept = true;
      for (const file of files) {
        const problem = await checkFile(file);
        if (problem) {
          problems.push(problem);
          continue;
        }
        const name = freeName(file.name);
        const label = makeLabel(file.name);
        const blob = new Blob([await file.arrayBuffer()], { type: TYPES[name.split('.').pop()] });
        const kept = await setChange(name, { label, blob, time: newTime(name), removed: false, saved: false });
        allKept = allKept && kept;
        labels.push(label);
      }
      if (labels.length) told(`Added ${labels.length > 1 ? `${labels.length} keys` : labels[0]}`)(allKept);
      return [...problems, ...(labels.length ? [message.textContent] : [])].join('. ');
    });
  });

  // ---------- Save to site ----------

  class NameError extends Error {}

  async function makeFiles(head, list) {
    const files = [];
    const uploads = list.filter(([, change]) => change.blob && !change.removed);
    const folder = uploads.length ? await contents('snd', head, []) : [];
    for (const [name, { blob, label }] of uploads) {
      const sha = await upload(blob);
      const other = folder.find(file => same(file.name, name));
      if (other && other.sha !== sha) {
        throw new NameError(`The site has another sound with the file name ${name}. Remove the key ${label}, then upload the sound again`);
      }
      if (!other) files.push({ path: `snd/${name}`, sha });
    }

    const file = await contents(LIST, head, null);
    const bytes = file && Uint8Array.from(atob(file.content.replace(/\s/g, '')), letter => letter.charCodeAt(0));
    const keys = file ? JSON.parse(new TextDecoder().decode(bytes)) : [];
    for (const [name, { label, time, removed }] of list) {
      const index = keys.findIndex(key => key.sound === name);
      const key = { sound: name, label, time, ...(removed && { removed }) };
      if (index >= 0) keys[index] = key;
      else keys.push(key);
    }
    files.push({ path: LIST, content: `${JSON.stringify(keys, null, 2)}\n` });
    return files;
  }

  $('keys-save').addEventListener('click', () => {
    if (!readKey()) {
      $('keys-connect').hidden = false;
      return say('Connect GitHub first. Your keys stay on this device');
    }
    return work('Saving to the site', async () => {
      const list = unsaved();
      // If the answer of GitHub is lost, the site can have the keys. A later "Remove" must then remove them there too.
      list.forEach(([, change]) => { change.sent = true; });
      await commit('Change the added keys with the soundboard', head => makeFiles(head, list));
      for (const [name, change] of list) await setChange(name, { ...change, saved: true });
      $('keys-connect').hidden = true;
      return 'Saved. Other devices show it in a few minutes';
    }).then(() => $('keys-close').focus());
  });

  $('keys-search').addEventListener('input', refresh);
  $('add-keys').addEventListener('click', open);
  $('keys-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); }); // a press outside the window
  dialog.addEventListener('close', () => {
    stopPreview();
    now.textContent = 'Press a key';
  });

  loadChanges().catch(() => {}); // no storage in this browser: show the keys of the site
})();
