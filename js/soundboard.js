(function () {
  const now = document.getElementById('now');
  const level = document.getElementById('level');
  const players = [];
  let current = null;
  let frame = 0;
  const nameOf = key => key.querySelector('.label').textContent;

  function show(player) {
    current = player;
    now.textContent = player ? player.name : 'Press a key';
    cancelAnimationFrame(frame);
    if (player) frame = requestAnimationFrame(drawLevel);
    else level.style.width = '0';
  }

  function drawLevel() {
    if (!current) return;
    const { audio } = current;
    level.style.width = audio.duration ? `${(audio.currentTime / audio.duration) * 100}%` : '0';
    if (!audio.paused) frame = requestAnimationFrame(drawLevel);
  }

  function release(player) {
    player.key.classList.remove('playing');
    // Sounds can overlap, so go back to one that still plays.
    if (current === player) show(players.find(p => p.key.classList.contains('playing')) || null);
  }

  // A browser can have only so many sounds open at one time, and all the sounds together are a large download.
  // So a sound is opened when its key comes into view or is pressed, and the oldest ones are closed again.
  const MAX_OPEN = 30;
  const opened = new Set();

  function openSound(player, pressed) {
    if (!opened.delete(player)) {
      if (opened.size >= MAX_OPEN) {
        const unused = [...opened].filter(other => other.audio.paused);
        const oldest = unused.find(other => !other.visible) || (pressed && unused[0]);
        if (oldest) closeSound(oldest);
        else if (!pressed) return;
      }
      player.audio.src = player.source;
    }
    opened.add(player); // at the end, as the newest
  }

  function closeSound(player) {
    if (!opened.delete(player)) return;
    player.audio.removeAttribute('src');
    player.audio.load();
  }

  const watcher = new IntersectionObserver(entries => entries.forEach(entry => {
    const player = players.find(p => p.key === entry.target);
    if (!player) return;
    player.visible = entry.isIntersecting;
    if (player.visible) openSound(player);
  }), { rootMargin: '200px 0px' });

  function makePlayer(key, source) {
    const audio = new Audio();
    audio.preload = 'auto';
    const player = {
      key,
      audio,
      source: source || key.dataset.sound.split('/').map(encodeURIComponent).join('/'),
      visible: false,
      get name() { return nameOf(key); },
    };
    players.push(player);
    watcher.observe(key);

    key.addEventListener('click', () => {
      openSound(player, true);
      audio.currentTime = 0;
      key.classList.add('playing');
      audio.play().catch(error => {
        if (error.name === 'AbortError') return; // Stop was pressed before the sound loaded
        release(player);
        now.textContent = `Can't play ${player.name}`;
      });
      show(player);
    });
    audio.addEventListener('ended', () => release(player));
    // The phone can pause a sound too, for example for a call. This event arrives late,
    // so ignore it if the key was pressed again.
    audio.addEventListener('pause', () => { if (audio.paused && !audio.ended) release(player); });
  }

  document.querySelectorAll('[data-sound]').forEach(key => makePlayer(key));

  document.getElementById('stop').addEventListener('click', () => {
    players.forEach(player => {
      player.audio.pause();
      player.key.classList.remove('playing');
    });
    show(null);
  });

  // Move keys: drag a key to a new place. The order is kept in this browser only.
  const STORE = 'soundboard-order';
  const EDGE = 70; // px from the display or the bottom of the window where a drag scrolls the page
  const board = document.querySelector('main');
  const deck = document.querySelector('.deck'); // the display and Stop
  const moveButton = document.getElementById('move');
  const resetButton = document.getElementById('reset-order');
  const moveBar = document.getElementById('move-bar');
  const original = [...board.querySelectorAll('.key')];
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let order = original;
  let moving = false;
  let drag = null;
  let saved = null; // the ids of the keys in the person's order
  try {
    saved = JSON.parse(localStorage.getItem(STORE));
  } catch (error) {} // storage is off, or the value is damaged

  const idOf = key => key.dataset.sound;
  const isOriginal = () => order.every((key, i) => key === original[i]);

  function loadOrder() {
    if (!Array.isArray(saved)) return original;
    const keys = [...new Set(saved)].map(id => original.find(key => idOf(key) === id)).filter(Boolean);
    // A key added to the page after the save goes next to the key that it follows on the page.
    // A key from "Add keys" goes at the end.
    original.forEach((key, i) => {
      if (keys.includes(key)) return;
      if ('added' in key.dataset) keys.push(key);
      else keys.splice(i ? keys.indexOf(original[i - 1]) + 1 : 0, 0, key);
    });
    return keys;
  }

  function saveOrder() {
    saved = isOriginal() ? null : order.map(idOf);
    try {
      if (saved) localStorage.setItem(STORE, JSON.stringify(saved));
      else localStorage.removeItem(STORE);
      return true;
    } catch (error) {
      now.textContent = "Can't save the order";
      return false;
    }
  }

  // Changes the layout, then slides each key from its old place to its new one.
  function slide(change, except) {
    const before = new Map(original.map(key => [key, key.getBoundingClientRect()]));
    change();
    if (reducedMotion.matches) return;
    original.forEach(key => {
      if (key === except) return;
      key.getAnimations().forEach(animation => { if (animation.id === 'slide') animation.cancel(); });
      const from = before.get(key);
      const to = key.getBoundingClientRect();
      const x = from.left - to.left;
      const y = from.top - to.top;
      if (Math.abs(x) < 1 && Math.abs(y) < 1) return;
      key.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }],
        { id: 'slide', duration: 160, easing: 'ease-out' });
    });
  }

  // The board gets higher with the number of rows. css/soundboard.css uses these numbers.
  function countRows() {
    [3, 6].forEach(columns => board.style.setProperty(`--rows-${columns}`, Math.ceil(order.length / columns)));
  }

  function placeKeys() {
    const focused = document.activeElement;
    const scroll = window.scrollY;
    original.forEach(key => { key.style.order = ''; });
    board.append(...order);
    countRows();
    if (window.scrollY !== scroll) window.scrollTo(0, scroll); // the board was empty for a moment, so the page got shorter
    if (board.contains(focused)) focused.focus({ preventScroll: true });
    resetButton.hidden = !moving || isOriginal();
  }

  function moveTo(key, index) {
    order = order.filter(other => other !== key);
    order.splice(index, 0, key);
  }

  function announce(key) {
    now.textContent = `${order.indexOf(key) + 1}/${order.length} ${nameOf(key)}`;
  }

  function updateDrag() {
    const { key, slots, pointer, grab } = drag;
    const box = board.getBoundingClientRect();
    const x = pointer.x - box.left - grab.x;
    const y = pointer.y - box.top - grab.y;
    const distance = slot => Math.hypot(slot.x - x, slot.y - y);
    const target = slots.reduce((best, slot, i) => (distance(slot) < distance(slots[best]) ? i : best), 0);
    if (target !== order.indexOf(key)) {
      moveTo(key, target);
      // Only the CSS order changes here. If the key moves in the page itself, the browser can end the drag.
      slide(() => order.forEach((other, i) => { other.style.order = i; }), key);
      announce(key);
    }
    key.style.transform = `translate(${x - slots[target].x}px, ${y - slots[target].y}px) scale(1.06)`;
  }

  function scrollAtEdge() {
    if (!drag) return;
    const bottom = moveBar.getBoundingClientRect().top;
    const { y } = drag.pointer;
    const top = deck.getBoundingClientRect().bottom + EDGE;
    const past = y < top ? y - top : Math.max(0, y - (bottom - EDGE));
    if (past) {
      const start = window.scrollY;
      window.scrollBy(0, Math.max(-12, Math.min(12, past / 5)));
      if (window.scrollY !== start) updateDrag();
    }
    drag.frame = requestAnimationFrame(scrollAtEdge);
  }

  function endDrag(event) {
    if (!drag || (event && event.pointerId !== drag.id)) return;
    const { key, frame: dragFrame } = drag;
    drag = null;
    cancelAnimationFrame(dragFrame);
    slide(() => {
      key.classList.remove('dragging');
      key.style.transform = '';
      placeKeys();
    });
    saveOrder();
  }

  board.addEventListener('pointerdown', event => {
    const key = event.target.closest('.key');
    if (!moving || drag || !key || event.button !== 0) return;
    original.forEach(other => other.getAnimations().forEach(animation => animation.finish()));
    const box = board.getBoundingClientRect();
    // All places have the same size, so they stay correct while the keys change places.
    const slots = order.map(other => {
      const rect = other.getBoundingClientRect();
      return { x: rect.left - box.left, y: rect.top - box.top };
    });
    const slot = slots[order.indexOf(key)];
    drag = {
      id: event.pointerId,
      key,
      slots,
      pointer: { x: event.clientX, y: event.clientY },
      grab: { x: event.clientX - box.left - slot.x, y: event.clientY - box.top - slot.y },
    };
    key.setPointerCapture(event.pointerId);
    key.classList.add('dragging');
    announce(key);
    updateDrag();
    drag.frame = requestAnimationFrame(scrollAtEdge);
  });
  board.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    drag.pointer = { x: event.clientX, y: event.clientY };
    updateDrag();
  });
  board.addEventListener('pointerup', endDrag);
  board.addEventListener('pointercancel', endDrag);

  // While keys are moved, a press must not play a sound.
  board.addEventListener('click', event => {
    if (moving) event.stopPropagation();
  }, true);

  // The arrow keys move the key that has the focus.
  board.addEventListener('keydown', event => {
    const key = event.target.closest('.key');
    if (!moving || drag || !key) return;
    const columns = getComputedStyle(board).gridTemplateColumns.split(' ').length;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = order.indexOf(key) + step;
    if (index < 0 || index >= order.length) return;
    moveTo(key, index);
    slide(placeKeys);
    key.scrollIntoView({ block: 'nearest' });
    announce(key);
    saveOrder();
  });

  moveButton.addEventListener('click', () => {
    endDrag();
    if (!moving) document.getElementById('stop').click();
    moving = !moving;
    document.body.classList.toggle('moving', moving);
    moveButton.textContent = moving ? 'Done' : 'Move keys';
    resetButton.hidden = !moving || isOriginal();
    now.textContent = moving ? 'Drag a key to move it' : 'Press a key';
  });

  resetButton.addEventListener('click', () => {
    endDrag();
    order = [...original];
    slide(placeKeys);
    moveButton.focus({ preventScroll: true }); // the reset button is now hidden
    if (saveOrder()) now.textContent = 'Original order';
  });

  // ---------- For "Add keys" (js/soundboard-keys.js) ----------

  function labelKey(key, label) {
    key.querySelector('.label').textContent = label;
    key.classList.toggle('key-long', label.length > 20 || /\S{11}/.test(label)); // a long name or word gets small letters
  }

  const LABEL_LENGTH = 50;

  // DuckQuack.mp3 -> Duck Quack
  function makeLabel(name) {
    const text = name.replace(/\.\w+$/, '').replace(/[_-]+/g, ' ')
      .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .replace(/\s+/g, ' ').trim();
    return (text.charAt(0).toUpperCase() + text.slice(1)).slice(0, LABEL_LENGTH).trim() || 'Sound';
  }

  let pictures = {}; // sound file name -> its picture in img/keys/
  try {
    pictures = JSON.parse(board.dataset.pictures) || {};
  } catch {} // the list is only there after GitHub Pages makes the page

  // source: where the sound is, if it is not on the site yet
  function addKey(sound, label, source) {
    const key = document.createElement('button');
    key.type = 'button';
    const picture = !source && pictures[sound.split('/').pop()];
    key.className = picture ? 'key' : 'key key-word';
    key.dataset.sound = sound;
    key.dataset.added = '';
    const text = document.createElement('span');
    text.className = 'label';
    if (picture) {
      const image = new Image();
      image.alt = '';
      image.src = `img/keys/${picture}`;
      key.append(image);
    }
    key.append(text);
    labelKey(key, label);
    makePlayer(key, source);
    original.push(key);
    order = loadOrder();
    placeKeys();
    key.dispatchEvent(new CustomEvent('key-added', { bubbles: true }));
    return key;
  }

  function removeKey(key) {
    const [player] = players.splice(players.findIndex(p => p.key === key), 1);
    player.audio.pause();
    release(player);
    watcher.unobserve(key);
    closeSound(player);
    key.dispatchEvent(new CustomEvent('key-removed', { bubbles: true }));
    original.splice(original.indexOf(key), 1);
    order = loadOrder();
    key.remove();
    placeKeys();
  }

  window.soundboard = { LABEL_LENGTH, makeLabel, addKey, removeKey, labelKey };

  // A key that was made from a file in snd/ has no name yet.
  original.filter(key => 'added' in key.dataset)
    .forEach(key => labelKey(key, nameOf(key) || makeLabel(key.dataset.sound.split('/').pop())));
  order = loadOrder();
  if (isOriginal()) countRows();
  else placeKeys();
  moveBar.hidden = false;
})();
