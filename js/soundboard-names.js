// Makes the name on a key from the name of its sound file. The soundboard and the image editor use it.
window.soundboardNames = (function () {
  const LABEL_LENGTH = 50;

  // DuckQuack.mp3 -> Duck Quack
  function makeLabel(name) {
    const text = name.replace(/\.\w+$/, '').replace(/[_-]+/g, ' ')
      .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .replace(/\s+/g, ' ').trim();
    return (text.charAt(0).toUpperCase() + text.slice(1)).slice(0, LABEL_LENGTH).trim() || 'Sound';
  }

  return { LABEL_LENGTH, makeLabel };
})();
