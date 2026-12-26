// Edit images: change the picture on a key.
// A new picture is first kept in this browser. "Save to site" then puts it in img/custom/ on GitHub, for all devices.
// The file name is <sound file>.<time>.<type>, so the page knows the key, and which picture is newer.
(function () {
  const REPO = 'vernvernvern/vernvernvern.github.io';
  const BRANCH = 'master';
  const FOLDER = 'img/custom';
  const API = `https://api.github.com/repos/${REPO}`;
  const KEY_STORE = 'sound-editor-github-key'; // the sound editor puts the GitHub key here
  const SIZE = 480; // px, the longest side of a saved picture
  const GIF_BYTES = 3e6; // a larger GIF becomes a still picture
  const PUBLISH_TIME = 24 * 60 * 60 * 1000; // after this, a saved picture must be on the site
  const $ = id => document.getElementById(id);

  const board = document.querySelector('main');
  const now = $('now');
  const dialog = $('image-dialog');
  const message = $('image-message');
  const editButton = $('images');

  // ---------- Keys ----------

  const keys = new Map(); // sound file name -> what the key shows
  board.querySelectorAll('[data-sound]').forEach(element => {
    const art = element.querySelector('img, .emoji');
    keys.set(element.dataset.sound.split('/').pop(), {
      element,
      label: element.querySelector('.label').textContent,
      art,
      word: element.classList.contains('key-word'),
      site: null,  // the picture on the site: { time, path }
      local: null, // the picture in this browser: { time, blob, saved }. With no blob, the key has its original picture.
      url: '',
    });
  });

  function readName(path) {
    const [, name, time] = path.match(/([^/]+)\.(\d+)\.\w+$/) || [];
    return { name, time: Number(time), path };
  }

  function draw(key) {
    if (key.url) URL.revokeObjectURL(key.url);
    key.url = key.local && key.local.blob ? URL.createObjectURL(key.local.blob) : '';
    const source = key.local ? key.url : key.site && encodeURI(key.site.path.replace(/^\//, ''));
    let art = key.art;
    if (source) {
      art = new Image();
      art.alt = '';
      art.src = source;
    }
    key.element.querySelectorAll('img, .emoji').forEach(old => old.remove());
    if (art) key.element.prepend(art);
    key.element.classList.toggle('key-word', key.word && !source);
  }

  // ---------- This browser ----------

  let opened = null;
  function store(mode, use) {
    opened = opened || new Promise((resolve, reject) => {
      const request = indexedDB.open('soundboard-images', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('images');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return opened.then(database => new Promise((resolve, reject) => {
      const transaction = database.transaction('images', mode);
      const result = use(transaction.objectStore('images'));
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
    }));
  }

  // Returns false if the browser cannot keep the picture, for example in private browsing.
  async function setLocal(name, local) {
    const key = keys.get(name);
    key.local = local;
    draw(key);
    try {
      await store('readwrite', images => (local ? images.put(local, name) : images.delete(name)));
      return true;
    } catch {
      return false;
    }
  }

  async function loadLocal() {
    const found = new Map();
    await store('readonly', images => {
      images.openCursor().onsuccess = event => {
        const cursor = event.target.result;
        if (!cursor) return;
        found.set(cursor.key, cursor.value);
        cursor.continue();
      };
    });
    found.forEach((local, name) => {
      const key = keys.get(name);
      if (!key || key.local) return;
      const published = key.site ? key.site.time >= local.time : local.saved && !local.blob;
      if (published || (local.saved && Date.now() - local.time > PUBLISH_TIME)) {
        store('readwrite', images => images.delete(name)).catch(() => {});
      } else {
        key.local = local;
        draw(key);
      }
    });
  }

  // ---------- Read a picture ----------

  class ImageError extends Error {}

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      const timer = setTimeout(() => { image.src = ''; reject(new Error('Too slow')); }, 15000);
      image.crossOrigin = 'anonymous'; // without this, a picture from another site cannot be copied
      image.onload = () => { clearTimeout(timer); resolve(image); };
      image.onerror = () => { clearTimeout(timer); reject(new Error('Not loaded')); };
      image.src = url;
    });
  }

  async function shrink(url) {
    const image = await loadImage(url);
    const width = image.naturalWidth || SIZE; // some SVG pictures have no size
    const height = image.naturalHeight || SIZE;
    const scale = Math.min(1, SIZE / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const make = type => new Promise(resolve => { canvas.toBlob(resolve, type, 0.85); });
    let blob = await make('image/webp');
    if (blob && blob.type !== 'image/webp') { // Safari cannot make WebP, and makes PNG
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let solid = true;
      for (let i = 3; i < data.length && solid; i += 4) solid = data[i] === 255;
      if (solid) blob = await make('image/jpeg');
    }
    if (!blob) throw new Error('Not made');
    return blob;
  }

  async function fromFile(file) {
    if (file.type === 'image/gif' && file.size <= GIF_BYTES) {
      const url = URL.createObjectURL(file);
      try {
        await loadImage(url); // makes sure that it is a picture
      } catch {
        throw new ImageError('This file is not an image that the browser can open');
      } finally {
        URL.revokeObjectURL(url);
      }
      return new Blob([file], { type: file.type }); // keeps the movement
    }
    const url = URL.createObjectURL(file);
    try {
      return await shrink(url);
    } catch {
      throw new ImageError('This file is not an image that the browser can open');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // A picture from a web page can come as a link and not as a file.
  function findLinks(html, text) {
    const links = [];
    const page = new DOMParser().parseFromString(html || '', 'text/html');
    const add = link => { if (/^(https:\/\/|data:image\/)/i.test(link || '') && !links.includes(link)) links.push(link); };
    const addPage = link => {
      try {
        add(new URL(link).searchParams.get('imgurl')); // Google Images puts the full picture in its link
      } catch {} // not a link
    };
    page.querySelectorAll('a[href]').forEach(a => addPage(a.getAttribute('href')));
    page.querySelectorAll('img[src]').forEach(img => add(img.getAttribute('src')));
    (text || '').split(/\s+/).forEach(link => { addPage(link); add(link); });
    return links.slice(0, 4);
  }

  async function fromLinks(links) {
    if (!links.length) throw new ImageError('No image found. Copy the image itself, then paste it');
    for (const link of links) {
      try {
        return await shrink(link);
      } catch {} // try the next link
    }
    throw new ImageError('That site does not let this page copy the image. Save the image, then choose the file');
  }

  // For a drop or a paste. The browser empties the data after the event, so read all of it first.
  function fromTransfer(data) {
    const file = [...data.files].find(f => f.type.startsWith('image/'));
    if (file) return fromFile(file);
    if (data.files.length) return Promise.reject(new ImageError('This file is not an image'));
    return fromLinks(findLinks(data.getData('text/html'), data.getData('text/uri-list') || data.getData('text/plain')));
  }

  async function fromClipboard() {
    let items;
    try {
      items = await navigator.clipboard.read();
    } catch {
      throw new ImageError('The browser did not allow the paste. Try again, or choose a file');
    }
    const read = async type => {
      const item = items.find(i => i.types.includes(type));
      return item ? (await item.getType(type)).text() : '';
    };
    for (const item of items) {
      const type = item.types.find(t => t.startsWith('image/'));
      if (type) return fromFile(await item.getType(type));
    }
    return fromLinks(findLinks(await read('text/html'), await read('text/uri-list') || await read('text/plain')));
  }

  // ---------- GitHub ----------

  class GithubError extends Error {
    constructor(status) {
      super({
        401: 'GitHub did not accept the key. Connect GitHub again',
        403: 'The GitHub key cannot save. Connect GitHub again with a new key',
        404: 'The GitHub key cannot reach the site files. Connect GitHub again with a new key',
        409: 'The site changed at the same time. Try again',
        422: 'The site changed at the same time. Try again',
      }[status] || `GitHub has a problem (${status}). Try again later`);
      this.status = status;
    }
  }

  function readKey() {
    try { return localStorage.getItem(KEY_STORE) || ''; } catch { return ''; }
  }

  async function github(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(API + path, {
      method,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${readKey()}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new GithubError(response.status);
    return response.json();
  }

  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // Adds the new picture and removes the old one in one commit, so the site is published one time.
  async function commit(name, { blob, time }) {
    const head = (await github(`/git/ref/heads/${BRANCH}`)).object.sha;
    const files = await github(`/contents/${FOLDER}?ref=${head}`).catch(error => {
      if (error.status === 404) return []; // no picture was saved before
      throw error;
    });
    const tree = files.filter(file => readName(file.path).name === name)
      .map(file => ({ path: file.path, mode: '100644', type: 'blob', sha: null }));
    if (blob) {
      const { sha } = await github('/git/blobs', { content: await toBase64(blob), encoding: 'base64' });
      const type = blob.type.split('/')[1].replace('jpeg', 'jpg');
      tree.push({ path: `${FOLDER}/${name}.${time}.${type}`, mode: '100644', type: 'blob', sha });
    }
    if (!tree.length) return;
    const base = (await github(`/git/commits/${head}`)).tree.sha;
    const next = await github('/git/trees', { base_tree: base, tree });
    const made = await github('/git/commits', {
      message: `${blob ? 'Change' : 'Reset'} the image for ${name} with the soundboard`,
      tree: next.sha,
      parents: [head],
    });
    await github(`/git/refs/heads/${BRANCH}`, { sha: made.sha }, 'PATCH');
  }

  // ---------- The image window ----------

  let editing = ''; // the sound file name of the key in the window
  let busy = false;

  function say(text) {
    message.textContent = text;
    if (!dialog.open) now.textContent = text;
  }

  function refresh() {
    const key = keys.get(editing);
    const preview = key.element.cloneNode(true);
    preview.removeAttribute('data-sound');
    preview.classList.remove('playing', 'drop');
    preview.tabIndex = -1;
    $('image-preview').replaceChildren(preview);
    $('image-save').hidden = !key.local || key.local.saved;
    $('image-reset').hidden = !(key.local ? key.local.blob : key.site);
    dialog.querySelectorAll('button:not(#image-close), input').forEach(control => { control.disabled = busy; });
  }

  function open(name) {
    if (dialog.open || busy) return;
    editing = name;
    const { label, local } = keys.get(name);
    $('image-title').textContent = label;
    $('image-search').href = 'https://www.google.com/search?' + new URLSearchParams({ udm: '2', q: label });
    $('image-connect').hidden = true;
    message.textContent = local && !local.saved ? 'This image is only on this device' : 'Choose a new image';
    dialog.showModal();
    refresh();
  }

  async function work(start, use) {
    if (busy) return;
    busy = true;
    say(start);
    refresh();
    try {
      await use(editing);
    } catch (error) {
      if (error instanceof ImageError || error instanceof GithubError) say(error.message);
      else say('No connection. Check the internet, then try again');
    } finally {
      busy = false;
      refresh();
    }
  }

  const newTime = key => Math.max(Date.now(), (key.site ? key.site.time : 0) + 1, (key.local ? key.local.time : 0) + 1);

  // reading: a promise for the picture
  const change = reading => work('Reading the image', async name => {
    const blob = await reading;
    const kept = await setLocal(name, { blob, time: newTime(keys.get(name)), saved: false });
    say(kept ? 'Changed on this device. Press Save to site for all devices'
      : 'Changed until you close this page. Press Save to site to keep it');
  });

  $('image-file').addEventListener('change', event => {
    const [file] = event.target.files;
    if (file) change(fromFile(file));
    event.target.value = ''; // so that the same file can be chosen again
  });

  $('image-paste').hidden = !(navigator.clipboard && navigator.clipboard.read);
  $('image-paste').addEventListener('click', () => change(fromClipboard()));

  $('image-reset').addEventListener('click', () => work('Changing the image', async name => {
    const key = keys.get(name);
    const onSite = key.site || (key.local && key.local.saved);
    await setLocal(name, onSite ? { blob: null, time: newTime(key), saved: false } : null);
    say(onSite ? 'Original image on this device. Press Save to site for all devices' : 'Original image');
    $('image-close').focus(); // this button is now hidden
  }));

  $('image-save').addEventListener('click', () => {
    if (!readKey()) {
      $('image-connect').hidden = false;
      return say('Connect GitHub first. Your image stays on this device');
    }
    return work('Saving to the site', async name => {
      const { local } = keys.get(name);
      try {
        await commit(name, local).catch(error => {
          if (error.status !== 409 && error.status !== 422) throw error;
          return commit(name, local); // another save came first, so start again from the new files
        });
      } catch (error) {
        if ([401, 403, 404].includes(error.status)) $('image-connect').hidden = false;
        throw error;
      }
      await setLocal(name, { ...local, saved: true });
      $('image-connect').hidden = true;
      say('Saved. Other devices show it in a few minutes');
      $('image-close').focus();
    });
  });

  $('image-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); }); // a press outside the window
  dialog.addEventListener('close', () => {
    now.textContent = document.body.classList.contains('picturing') ? 'Press a key to edit' : 'Press a key';
  });

  // ---------- Edit images, drop and paste on the board ----------

  editButton.addEventListener('click', () => {
    const on = document.body.classList.toggle('picturing');
    if (on) $('stop').click();
    editButton.textContent = on ? 'Done' : 'Edit images';
    now.textContent = on ? 'Press a key to edit' : 'Press a key';
  });

  const nameAt = target => {
    const element = target instanceof Element && target.closest('main [data-sound]');
    return element ? element.dataset.sound.split('/').pop() : '';
  };

  // While images are edited, a press opens the window and plays no sound.
  board.addEventListener('click', event => {
    if (!document.body.classList.contains('picturing')) return;
    event.stopPropagation();
    const name = nameAt(event.target);
    if (name) open(name);
  }, true);

  let over = null;
  function mark(element) {
    if (over === element) return;
    if (over) over.classList.remove('drop');
    over = element;
    if (over) over.classList.add('drop');
  }

  const dropName = event => (busy ? '' : dialog.open ? editing : nameAt(event.target));

  document.addEventListener('dragover', event => {
    event.preventDefault(); // without this, a drop next to a key opens the picture in place of the page
    const name = dropName(event);
    event.dataTransfer.dropEffect = name ? 'copy' : 'none';
    mark(name ? (dialog.open ? dialog : keys.get(name).element) : null);
  });
  document.addEventListener('dragleave', event => { if (!event.relatedTarget) mark(null); });
  document.addEventListener('drop', event => {
    event.preventDefault();
    mark(null);
    const name = dropName(event);
    if (!name) return;
    const reading = fromTransfer(event.dataTransfer);
    open(name);
    change(reading);
  });

  document.addEventListener('paste', event => {
    const name = busy ? '' : dialog.open ? editing : nameAt(document.activeElement);
    if (!name) return;
    event.preventDefault();
    const reading = fromTransfer(event.clipboardData);
    open(name);
    change(reading);
  });

  // ---------- Start ----------

  try {
    JSON.parse(board.dataset.images).map(readName).forEach(({ name, time, path }) => {
      const key = keys.get(name);
      if (key && (!key.site || key.site.time < time)) key.site = { time, path };
    });
  } catch {} // the list is only there after GitHub Pages makes the page
  keys.forEach(key => { if (key.site) draw(key); });
  loadLocal().catch(() => {}); // no storage in this browser: show the site pictures
})();
