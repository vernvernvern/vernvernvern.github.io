// Worker: turns samples into an MP3, so that the page stays responsive.
importScripts('vendor/lamejs.iife.js');

onmessage = ({ data: { channels, rate } }) => {
  const encoder = new lamejs.Mp3Encoder(channels.length, rate, channels.length === 2 ? 192 : 128);
  const parts = [];
  const step = 1152 * 40;
  for (let i = 0; i < channels[0].length; i += step) {
    parts.push(encoder.encodeBuffer(...channels.map(c => c.subarray(i, i + step))));
  }
  parts.push(encoder.flush());
  postMessage(new Blob(parts, { type: 'audio/mpeg' }));
};
