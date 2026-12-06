// Source quality selection (Phase 5): the quality→format-selector
// mapping, the per-call provider override, and the fail-fast network
// flags every yt-dlp download now carries.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { qualityFormatSelector, SOURCE_QUALITIES, YtdlpProvider } from '../server/acquisition.js';

describe('qualityFormatSelector', () => {
  it('returns null for auto and for invalid values (provider default applies)', () => {
    assert.equal(qualityFormatSelector('auto'), null);
    assert.equal(qualityFormatSelector(''), null);
    assert.equal(qualityFormatSelector(undefined), null);
    assert.equal(qualityFormatSelector('2160'), null);
    assert.equal(qualityFormatSelector('720p'), null);
  });

  it('maps each fixed tier to an AVC1-first selector capped at that height', () => {
    for (const q of ['360', '480', '720', '1080']) {
      const sel = qualityFormatSelector(q);
      assert.ok(sel.startsWith(`bv*[height<=${q}][vcodec^=avc1]+ba[ext=m4a]/`), sel);
      assert.ok(sel.endsWith('/bv*+ba/b'), sel);
      // No tier may request a height above its own cap (no silent upscale).
      assert.ok(!sel.includes(`height<=${Number(q) + 1}`), sel);
    }
  });

  it('exposes exactly the six user-facing qualities, audio-first included', () => {
    assert.deepEqual([...SOURCE_QUALITIES], ['auto', 'audio', '360', '480', '720', '1080']);
  });
});

describe('YtdlpProvider quality + network args', () => {
  it('uses the per-call selector when one is given, else its configured default', () => {
    const provider = new YtdlpProvider();
    const custom = qualityFormatSelector('480');
    const withQ = provider.buildArgs({ sourceUrl: 'https://example.com/v', outputTemplate: 'o.%(ext)s', formatSelector: custom });
    assert.equal(withQ[withQ.indexOf('-f') + 1], custom);
    const withoutQ = provider.buildArgs({ sourceUrl: 'https://example.com/v', outputTemplate: 'o.%(ext)s' });
    assert.equal(withoutQ[withoutQ.indexOf('-f') + 1], provider.formatSelector);
  });

  it('carries fail-fast network flags so a dead mirror cannot burn the deadline', () => {
    const provider = new YtdlpProvider();
    const args = provider.buildArgs({ sourceUrl: 'https://example.com/v', outputTemplate: 'o.%(ext)s' });
    assert.equal(args[args.indexOf('--socket-timeout') + 1], '20');
    assert.equal(args[args.indexOf('--retries') + 1], '3');
    assert.equal(args[args.indexOf('--fragment-retries') + 1], '3');
  });
});

import { ErrorClassifier, ERROR_CODES } from '../server/acquisition.js';

describe('ErrorClassifier precedence (regression: --socket-timeout in the command echo)', () => {
  it('classifies a bot-wall refusal as BOTWALL even when the message contains "timeout"', () => {
    const err = new Error("Command failed: yt-dlp --socket-timeout 20 --retries 3 -f x -- https://www.youtube.com/watch?v=jNQXAC9IVRw\nERROR: [youtube] jNQXAC9IVRw: Sign in to confirm you're not a bot");
    const c = ErrorClassifier.classify(err);
    assert.equal(c.code, ERROR_CODES.BOTWALL);
    assert.equal(c.retryable, false);
  });

  it('still classifies a genuine connection timeout as TIMEOUT', () => {
    const c = ErrorClassifier.classify(new Error('Unable to download: Connection timed out'));
    assert.equal(c.code, ERROR_CODES.TIMEOUT);
    assert.equal(c.retryable, true);
  });
});
