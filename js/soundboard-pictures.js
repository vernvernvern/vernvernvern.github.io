// Reads, keeps and saves the pictures on the keys. "Edit images" and the image editor use it.
// A new picture is first kept in this browser. A save then puts it in img/custom/ on GitHub, for all devices.
// The file name is <sound file>.<time>.<type>, so the page knows the key, and which picture is newer.
window.soundboardPictures = (function () {
  const { contents, upload, commit } = window.soundboardGithub;
  const FOLDER = 'img/custom';
  const SIZE = 480; // px, the longest side of a saved picture

  class ImageError extends Error {}

  // ---------- The site ----------

  function readName(path) {
    const [, name, time] = path.match(/([^/]+)\.(\d+)\.\w+$/) || [];
    return { name, time: Number(time), path };
  }

  // list: the paths of the files in img/custom/, as JSON. Gives sound file name -> its newest picture: { time, path }
  function readList(list) {
    const found = new Map();
    try {
      JSON.parse(list).map(readName).forEach(({ name, time, path }) => {
        const other = found.get(name);
        if (!other || other.time < time) found.set(name, { time, path });
      });
    } catch {} // the list is only there after GitHub Pages makes the page
    return found;
  }

  const urlOf = ({ path }) => encodeURI(path.replace(/^\//, ''));

  // Adds the new picture and removes the old one. With no blob, the key gets its original picture back.
  function saveToSite(name, { blob, time }, tool) {
    return commit(`${blob ? 'Change' : 'Reset'} the image for ${name} with the ${tool}`, async head => {
      const old = (await contents(FOLDER, head, [])).filter(file => readName(file.path).name === name);
      const files = old.map(file => ({ path: file.path, sha: null }));
      if (blob) {
        const type = blob.type.split('/')[1].replace('jpeg', 'jpg');
        files.push({ path: `${FOLDER}/${name}.${time}.${type}`, sha: await upload(blob) });
      }
      return files;
    });
  }

  // ---------- This browser ----------

  // Gives a function that uses a store in this browser. The database has the name soundboard-<name>.
  function browserStore(name) {
    let opened = null;
    return (mode, use) => {
      opened = opened || new Promise((resolve, reject) => {
        const request = indexedDB.open(`soundboard-${name}`, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return opened.then(database => new Promise((resolve, reject) => {
        const transaction = database.transaction(name, mode);
        const result = use(transaction.objectStore(name));
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error);
      }));
    };
  }

  // Gives all that is in a store: sound file name -> value
  async function readAll(store) {
    const found = new Map();
    await store('readonly', values => {
      values.openCursor().onsuccess = event => {
        const cursor = event.target.result;
        if (!cursor) return;
        found.set(cursor.key, cursor.value);
        cursor.continue();
      };
    });
    return found;
  }

  // A picture in this browser is { time, blob, saved }. With no blob, the key has its original picture.
  const imageStore = browserStore('images');

  // Returns false if the browser cannot keep the picture, for example in private browsing.
  async function keep(name, local) {
    try {
      await imageStore('readwrite', images => (local ? images.put(local, name) : images.delete(name)));
      return true;
    } catch {
      return false;
    }
  }

  const readKept = () => readAll(imageStore);

  // Later than the picture on the site and the picture in this browser. Each one can be missing.
  const newTime = (...pictures) => Math.max(Date.now(), ...pictures.map(picture => (picture ? picture.time + 1 : 0)));

  // ---------- Read a picture ----------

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

  // A canvas with the picture. The longest side is not more than `size`.
  function shrink(picture, size) {
    const width = picture.naturalWidth || picture.width || size; // some SVG pictures have no size
    const height = picture.naturalHeight || picture.height || size;
    const scale = Math.min(1, size / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  async function toBlob(canvas) {
    const make = type => new Promise(resolve => { canvas.toBlob(resolve, type, 0.85); });
    let blob = await make('image/webp');
    if (blob && blob.type !== 'image/webp') { // Safari cannot make WebP, and makes PNG
      const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
      let solid = true;
      for (let i = 3; i < data.length && solid; i += 4) solid = data[i] === 255;
      if (solid) blob = await make('image/jpeg');
    }
    if (!blob) throw new ImageError('The browser did not make the image. Try again');
    return blob;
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

  // A source is { file } or { links }.
  // For a drop or a paste. The browser empties the data after the event, so this reads all of it at once.
  function transferSource(data) {
    const file = [...data.files].find(f => f.type.startsWith('image/'));
    if (file) return { file };
    if (data.files.length) return { file: data.files[0] };
    return { links: findLinks(data.getData('text/html'), data.getData('text/uri-list') || data.getData('text/plain')) };
  }

  async function clipboardSource() {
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
      if (type) return { file: await item.getType(type) };
    }
    return { links: findLinks(await read('text/html'), await read('text/uri-list') || await read('text/plain')) };
  }

  // Gives an image element that can be copied.
  async function openSource({ file, links }) {
    if (file) {
      const url = URL.createObjectURL(file);
      try {
        return await loadImage(url);
      } catch {
        throw new ImageError('This file is not an image that the browser can open');
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    if (!links.length) throw new ImageError('No image found. Copy the image itself, then paste it');
    for (const link of links) {
      try {
        return await loadImage(link);
      } catch {} // try the next link
    }
    throw new ImageError('That site does not let this page copy the image. Save the image, then choose the file');
  }

  return {
    SIZE, ImageError, readList, urlOf, saveToSite, browserStore, readAll, keep, readKept, newTime,
    shrink, toBlob, transferSource, clipboardSource, openSource,
  };
})();
