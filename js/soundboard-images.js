// Edit images: change the picture on a key. js/soundboard-pictures.js reads, keeps and saves the pictures.
(function () {
  const { GithubError, readKey } = window.soundboardGithub;
  const { SIZE, ImageError, readList, urlOf, saveToSite, keep, readKept, newTime, shrink, toBlob, transferSource, clipboardSource, openSource } = window.soundboardPictures;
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
  const sitePictures = readList(board.dataset.images); // sound file name -> the picture on the site: { time, path }

  function register(element) {
    const name = element.dataset.sound.split('/').pop();
    const key = {
      element,
      art: element.querySelector('img, .emoji'),
      word: element.classList.contains('key-word'),
      site: sitePictures.get(name) || null,
      local: null, // the picture in this browser: { time, blob, saved }. With no blob, the key has its original picture.
      url: '',
    };
    keys.set(name, key);
    if (key.site) draw(key);
  }

  function draw(key) {
    if (key.url) URL.revokeObjectURL(key.url);
    key.url = key.local && key.local.blob ? URL.createObjectURL(key.local.blob) : '';
    const source = key.local ? key.url : key.site && urlOf(key.site);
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

  // Returns false if the browser cannot keep the picture, for example in private browsing.
  async function setLocal(name, local) {
    const key = keys.get(name);
    key.local = local;
    draw(key);
    return keep(name, local);
  }

  async function loadLocal() {
    const found = await readKept();
    found.forEach((local, name) => {
      const key = keys.get(name);
      if (!key || key.local) return;
      const published = key.site ? key.site.time >= local.time : local.saved && !local.blob;
      if (published || (local.saved && Date.now() - local.time > PUBLISH_TIME)) {
        keep(name, null);
      } else {
        key.local = local;
        draw(key);
      }
    });
  }

  // ---------- Read a picture ----------

  async function read(source) {
    const image = await openSource(source); // also makes sure that a GIF is a picture
    const { file } = source;
    if (file && file.type === 'image/gif' && file.size <= GIF_BYTES) return new Blob([file], { type: file.type }); // keeps the movement
    return toBlob(shrink(image, SIZE));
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
    const picture = preview.querySelector('img');
    $('image-edit').hidden = !picture;
    $('image-edit').href = `image-editor.html#key=${encodeURIComponent(editing)}`;
    $('image-reset').hidden = !(key.local ? key.local.blob : key.site);
    dialog.querySelectorAll('button:not(#image-close), input').forEach(control => { control.disabled = busy; });
  }

  function open(name) {
    if (dialog.open || busy) return;
    editing = name;
    const { element, local } = keys.get(name);
    const label = element.querySelector('.label').textContent;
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

  // source: where the picture is, or a promise for that
  const change = source => work('Reading the image', async name => {
    const blob = await read(await source);
    const { site, local } = keys.get(name);
    const kept = await setLocal(name, { blob, time: newTime(site, local), saved: false });
    say(kept ? 'Changed on this device. Press Save to site for all devices'
      : 'Changed until you close this page. Press Save to site to keep it');
  });

  $('image-file').addEventListener('change', event => {
    const [file] = event.target.files;
    if (file) change({ file });
    event.target.value = ''; // so that the same file can be chosen again
  });

  $('image-paste').hidden = !(navigator.clipboard && navigator.clipboard.read);
  $('image-paste').addEventListener('click', () => change(clipboardSource()));

  $('image-reset').addEventListener('click', () => work('Changing the image', async name => {
    const key = keys.get(name);
    const onSite = key.site || (key.local && key.local.saved);
    await setLocal(name, onSite ? { blob: null, time: newTime(key.site, key.local), saved: false } : null);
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
        await saveToSite(name, local, 'soundboard');
      } catch (error) {
        if (error.badKey) $('image-connect').hidden = false;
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
    const source = transferSource(event.dataTransfer);
    open(name);
    change(source);
  });

  document.addEventListener('paste', event => {
    const name = busy ? '' : dialog.open ? editing : nameAt(document.activeElement);
    if (!name) return;
    event.preventDefault();
    const source = transferSource(event.clipboardData);
    open(name);
    change(source);
  });

  // ---------- Start ----------

  board.querySelectorAll('[data-sound]').forEach(register);
  loadLocal().catch(() => {}); // no storage in this browser: show the site pictures

  // "Add keys" adds and removes keys while the page is open.
  board.addEventListener('key-added', event => {
    register(event.target);
    loadLocal().catch(() => {});
  });
  board.addEventListener('key-removed', event => keys.delete(event.target.dataset.sound.split('/').pop()));
})();
