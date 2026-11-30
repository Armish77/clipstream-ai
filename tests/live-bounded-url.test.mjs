import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateStreamUrl, validateBoundedMediaUrl } from '../server/live.js';

const HLS = 'https://ntv1.akamaized.net/hls/live/2014075/NASA-NTV1-HLS/master.m3u8';

test('unbounded validator still rejects direct HLS (platform-only product rule)', () => {
  assert.throws(() => validateStreamUrl(HLS), /YouTube, Twitch, or Kick/);
});

test('unbounded validator still accepts platform live URLs', () => {
  assert.equal(validateStreamUrl('https://www.twitch.tv/somechannel'), 'https://www.twitch.tv/somechannel');
  assert.equal(validateStreamUrl('https://www.youtube.com/watch?v=abc123'), 'https://www.youtube.com/watch?v=abc123');
});

test('bounded validator accepts an approved direct HLS URL', () => {
  assert.equal(validateBoundedMediaUrl(HLS), HLS);
});

test('bounded validator still rejects unsafe URLs', () => {
  assert.throws(() => validateBoundedMediaUrl('http://example.com/x.m3u8')); // not https
  assert.throws(() => validateBoundedMediaUrl('https://user:pass@example.com/x.m3u8')); // credentials
  assert.throws(() => validateBoundedMediaUrl('https://example.com:8443/x.m3u8')); // explicit port
  assert.throws(() => validateBoundedMediaUrl('not a url'));
});
