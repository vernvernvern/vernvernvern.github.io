(function () {
  const now = document.getElementById('now');
  const level = document.getElementById('level');
  const players = [];
  let current = null;
  let frame = 0;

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

  document.querySelectorAll('[data-sound]').forEach(key => {
    const audio = new Audio(key.dataset.sound);
    audio.preload = 'auto';
    const player = { key, audio, name: key.querySelector('.label').textContent };
    players.push(player);

    key.addEventListener('click', () => {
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
  });

  document.getElementById('stop').addEventListener('click', () => {
    players.forEach(player => {
      player.audio.pause();
      player.key.classList.remove('playing');
    });
    show(null);
  });
})();
