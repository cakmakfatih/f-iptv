import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const data = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)),
} });
const bundle = await build({
  stdin: { contents: "export { RememberingPlayer } from './src/services/remembering-player'; export { isTvBrowserUserAgent } from './src/services/device'; export { setHlsConstructor } from 'zapkit-tv/player';", resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { RememberingPlayer, isTvBrowserUserAgent, setHlsConstructor } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const settle = () => new Promise(resolve => setTimeout(resolve, 15));

function fixture(engineName = 'fixture', extraOpts = {}) {
  let playCalls = 0;
  let destroyCalls = 0;
  const starts = [];
  const video = Object.assign(new EventTarget(), {
    setAttribute() {}, removeAttribute() {}, load() {}, pause() {},
    play() { playCalls++; return Promise.resolve(); },
    paused: true, currentTime: 0, duration: 100, playbackRate: 1, volume: 1, muted: false,
    buffered: { length: 0 }, seekable: { length: 0 },
  });
  let callbacks;
  let activeAudio;
  const player = new RememberingPlayer({ video, pauseWhenHidden: false, gapJumping: false, ...extraOpts, engines: [() => ({
    name: engineName, async load(_video, source, _start, cb) {
      callbacks = cb;
      starts.push({ url: source.url, position: _start, preferHlsJs: !!source.metadata?.preferHlsJs });
      cb.audioTracks(source.metadata.audio || []);
      activeAudio = source.metadata.audio?.find(track => track.isDefault) || source.metadata.audio?.[0] || null;
      cb.audioTrack(activeAudio);
      cb.captionTracks(source.metadata.captions || []);
    },
    setAudioTrack(id) { activeAudio = player.audioTracks.peek().find(track => track.id === id); callbacks.audioTrack(activeAudio); },
    async loadCaptionTrack() { return 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nCaption\n'; },
    destroy() { destroyCalls++; }, setQuality() {}, setQualityRange() {}, isLive: () => false, seekableRange: () => null,
  })] });
  return {
    player, video, starts, get playCalls() { return playCalls; }, get destroyCalls() { return destroyCalls; }, get activeAudio() { return activeAudio; },
    async open(audio = [], captions = []) {
      await player.cue({ url: 'https://media.test/movie', metadata: { audio, captions } });
      await settle();
    },
    async announce(audio, captions) { callbacks.audioTracks(audio); callbacks.captionTracks(captions); await settle(); },
    fail(error) { callbacks.error(error); },
  };
}

test('a stalled resumed episode retries within a bounded window at the last played position', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native');
  const url = 'https://media.test/series/member/fixture/10.m3u8';
  try {
    await f.player.load({ url, type: 'hls', metadata: { kind: 'series' } }, 20);
    f.video.paused = false;
    f.video.dispatchEvent(new Event('playing'));
    f.video.currentTime = 32;
    f.player.checkPlaybackRecovery();
    f.player.pause();
    f.video.paused = true;
    context.mock.timers.tick(20000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.starts.length, 1, 'pausing does not reopen the stream');

    await f.player.play();
    f.video.paused = false;
    f.video.dispatchEvent(new Event('playing'));
    f.video.currentTime = 44;
    f.player.checkPlaybackRecovery();
    f.video.dispatchEvent(new Event('waiting'));
    f.video.dispatchEvent(new Event('pause'));
    context.mock.timers.tick(4000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.starts.length, 1, 'brief buffering does not reopen the stream');
    context.mock.timers.tick(6000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.deepEqual(f.starts.map(({ url: u, position }) => ({ url: u, position })), [{ url, position: 20 }, { url, position: 44 }]);

    context.mock.timers.tick(8000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 3, 'a second stall escalates to a fresh load attempt');
    assert.equal(f.player.error.peek(), null);

    context.mock.timers.tick(18000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.starts.length, 3, 'an unsuccessful recovery stops after the retry window');
    assert.equal(f.player.error.peek()?.fatal, true, 'the retry panel can now open');
    await f.player.retryPlayback();
    assert.equal(f.starts.at(-1).url, url);
    assert.equal(f.starts.at(-1).position, 44);
  } finally { f.player.destroy(); }
});

test('resuming after an extended pause opens a fresh session before playing stale buffered media', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native');
  const url = 'https://media.test/series/member/fixture/10.m3u8';
  try {
    let titleChanges = 0;
    f.player.on('onVideoDataChange', () => { titleChanges++; });
    await f.player.load({ url, type: 'hls', metadata: { kind: 'series' } }, 20);
    f.player.duration.value = 100;
    f.video.currentTime = 42;
    f.player.pause();
    context.mock.timers.tick(60000);
    await f.player.play();
    assert.equal(f.starts.length, 1, 'a short pause resumes without reopening the stream');
    f.player.pause();
    context.mock.timers.tick(185000);
    await f.player.play();
    assert.deepEqual(f.starts.map(({ url: u, position }) => ({ url: u, position })), [{ url, position: 20 }, { url, position: 42 }]);
    assert.equal(titleChanges, 1);
    assert.equal(f.player.duration.peek(), 100);
  } finally { f.player.destroy(); }
});

test('a seek while paused renews the playlist at the target and shows Retry when still stalled', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native');
  const url = 'https://media.test/series/member/fixture/10.m3u8';
  try {
    await f.player.load({ url, type: 'hls', metadata: { kind: 'series' } }, 20);
    f.player.pause();
    f.video.readyState = 1;
    f.video.seeking = true;
    f.player.seekTo(60);
    f.video.dispatchEvent(new Event('pause'));
    context.mock.timers.tick(10000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.at(-1).url, url);
    assert.equal(f.starts.at(-1).position, 60);
    assert.equal(f.starts.length, 2);
    assert.equal(f.playCalls, 1, 'seeking keeps the video paused');
    context.mock.timers.tick(30000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.player.error.peek()?.fatal, true);
    assert.equal(f.starts.length, 2);
    await f.player.retryPlayback();
    assert.equal(f.starts.at(-1).position, 60);
    assert.equal(f.playCalls, 2);
  } finally { f.player.destroy(); }
});

test('an expired segment and a refused session both retry before showing the panel', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native');
  const url = 'https://media.test/series/member/fixture/10.m3u8';
  try {
    await f.player.load({ url, type: 'hls', metadata: { kind: 'series' } }, 20);
    f.video.paused = false;
    f.video.dispatchEvent(new Event('playing'));
    f.video.currentTime = 42;
    f.player.checkPlaybackRecovery();

    f.fail({ code: 'network', status: 404, message: 'Expired media', fatal: true });
    assert.equal(f.player.error.peek(), null);
    context.mock.timers.tick(2000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.at(-1).url, url);
    assert.equal(f.starts.at(-1).position, 42);
    assert.equal(f.starts.length, 2);

    f.fail({ code: 'network', status: 403, message: 'Connection refused', fatal: true });
    assert.equal(f.player.error.peek(), null);
    context.mock.timers.tick(2000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 3);
    context.mock.timers.tick(29000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.player.error.peek()?.status, 403);
  } finally { f.player.destroy(); }
});

test('native live stall bridges one seekable buffered hole, reopens at 10s and stays on native across retries', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  setHlsConstructor({ isSupported: () => true });
  const f = fixture('native');
  const url = 'https://media.test/live.m3u8';
  try {
    await f.player.load({ url, live: true, type: 'hls', metadata: { kind: 'live' } });
    f.video.paused = false;
    f.video.currentTime = 500;
    f.video.seekable = ranges([490, 508]);
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();
    f.video.dispatchEvent(new Event('waiting'));

    // Buffered hole ahead: nudges once after 2s without reopening or resetting the stall deadline.
    f.video.buffered = ranges([495, 500], [500.6, 508]);
    context.mock.timers.tick(2000);
    f.player.checkPlaybackRecovery();
    assert.ok(Math.abs(f.video.currentTime - 500.65) < 1e-6);
    assert.equal(f.starts.length, 1, 'bridging a buffered hole keeps the active stream');

    // Even if more live ranges arrive while the decoder stays stuck, it does not loop nudges forever.
    f.video.buffered = ranges([501.5, 508]);
    context.mock.timers.tick(6000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.starts.length, 1, 'does not reopen before the 10s native live limit');

    context.mock.timers.tick(2000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 2, 'reopens at 10s even after a failed gap nudge');
    assert.equal(f.starts[1].position, 0, 'a new live session starts from the live edge');
    assert.equal(f.starts[1].preferHlsJs, false, 'already-playing native live stays on native on attempt 1');

    // Attempt 2 also stays on native (protects 4K HEVC channels from falling into Chrome 67 hls.js).
    f.video.currentTime = 0;
    context.mock.timers.tick(12000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 3);
    assert.equal(f.starts[2].preferHlsJs, false, 'already-playing native live never switches to hls.js on attempt 2');

    f.fail({ code: 'decode', message: 'Lost stream', fatal: true });
    assert.equal(f.player.error.peek(), null);
    f.player.pause();
    context.mock.timers.tick(50000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.starts.length, 3);
  } finally {
    f.player.destroy();
    setHlsConstructor(null);
  }
});

test('hls.js live stall lets hls.js manage gaps and waits 14s before reopening with a 45s retry window', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('hls.js');
  const url = 'https://media.test/live.m3u8';
  try {
    await f.player.load({ url, live: true, type: 'hls', metadata: { kind: 'live' } });
    f.video.paused = false;
    f.video.currentTime = 500;
    f.video.seekable = ranges([490, 508]);
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();
    f.video.dispatchEvent(new Event('waiting'));

    // Does not externally seek hls.js on buffered holes.
    f.video.buffered = ranges([495, 500], [500.6, 508]);
    context.mock.timers.tick(2000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.video.currentTime, 500, 'hls.js handles its own live gap nudging');

    context.mock.timers.tick(11000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.starts.length, 1, 'does not tear down hls.js before 14s');

    context.mock.timers.tick(1000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 2, 'reopens hls.js live stream at 14s');

    // Reopened live session resets video clock to 0 while buffering.
    f.video.currentTime = 0;
    // Retry attempt gets 12s so slow TVs can re-buffer live MSE.
    context.mock.timers.tick(10000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.starts.length, 2, 'does not abort live retry before 12s');
    context.mock.timers.tick(2000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 3, 'escalates live retry after 12s');
    assert.equal(f.player.error.peek(), null, 'still within the 45s live retry window');
  } finally { f.player.destroy(); }
});

test('live reopen delay tears down the stalled decoder immediately and reopens after the cooldown', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native', { liveReopenDelayMs: 30 });
  const url = 'https://media.test/live4k.m3u8';
  try {
    await f.player.load({ url, live: true, type: 'hls', metadata: { kind: 'live' } });
    f.video.paused = false;
    f.video.currentTime = 120;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();
    f.video.dispatchEvent(new Event('waiting'));

    const beforeDestroy = f.destroyCalls;
    context.mock.timers.tick(10000);
    f.player.checkPlaybackRecovery();
    assert.equal(f.destroyCalls, beforeDestroy + 1, 'tears down the stalled engine immediately');
    assert.equal(f.starts.length, 1, 'waits for hardware/socket release before reopening');
    assert.equal(f.player.source.peek()?.url, url, 'keeps source visible during cooldown');

    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(f.starts.length, 2, 'reopens cleanly after the cooldown');
    assert.equal(f.starts[1].url, url);
  } finally { f.player.destroy(); }
});

test('premature ended on a series episode or live stream automatically reopens at the saved position', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native');
  const url = 'https://media.test/series/member/fixture/10.m3u8';
  try {
    await f.player.load({ url, type: 'hls', metadata: { kind: 'series' } }, 0);
    f.video.duration = 2700;
    f.player.duration.value = 2700;
    f.video.paused = false;
    f.video.currentTime = 120;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();

    // Native TV fires ended at 2:00 of a 45:00 episode (e.g. after a 404 segment).
    f.video.ended = true;
    f.video.dispatchEvent(new Event('ended'));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(f.starts.length, 2, 'premature ended triggers automatic recovery');
    assert.equal(f.starts[1].position, 120, 'resumes at the exact interrupted position');

    // Genuine completion near the end does not reopen.
    f.video.ended = false;
    f.video.currentTime = 2695;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();
    f.video.ended = true;
    f.video.dispatchEvent(new Event('ended'));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(f.starts.length, 2, 'real end of episode stays ended');
  } finally { f.player.destroy(); }
});

test('a stalled native series episode escalates to a fresh load and falls back to hls.js on second attempt', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  setHlsConstructor({ isSupported: () => true });
  const f = fixture('native');
  const url = 'https://media.test/series/member/fixture/10.m3u8';
  try {
    await f.player.load({ url, type: 'hls', metadata: { kind: 'series' } }, 0);
    f.video.paused = false;
    f.video.currentTime = 120;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();
    f.video.dispatchEvent(new Event('waiting'));

    // First attempt at 10s keeps native in-place reload.
    context.mock.timers.tick(10000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 2);
    assert.equal(f.starts[1].preferHlsJs, false);

    // Second attempt 8s later escalates to a fresh load and switches to hls.js.
    context.mock.timers.tick(8000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 3);
    assert.equal(f.starts[2].position, 120);
    assert.equal(f.starts[2].preferHlsJs, true);
  } finally {
    f.player.destroy();
    setHlsConstructor(null);
  }
});

test('frozen video frames trigger recovery even if currentTime keeps advancing', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('hls.js');
  let frames = 100;
  f.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 });
  const url = 'https://media.test/series/member/fixture/10.m3u8';
  try {
    await f.player.load({ url, type: 'hls', metadata: { kind: 'series' } }, 0);
    f.video.paused = false;
    f.video.currentTime = 120;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();

    // Clock keeps advancing while video frames stay stuck at 100.
    for (let sec = 1; sec <= 10; sec++) {
      context.mock.timers.tick(1000);
      f.video.currentTime = 120 + sec;
      f.player.checkPlaybackRecovery();
    }
    await Promise.resolve();
    assert.equal(f.starts.length, 2, 'frozen frames reopen playback even when currentTime ticks');
  } finally { f.player.destroy(); }
});

test('a live stream that cannot start in native mode falls back to hls.js on retry', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  setHlsConstructor({ isSupported: () => true });
  const f = fixture('native');
  const url = 'https://media.test/live.m3u8';
  try {
    await f.player.load({ url, live: true, type: 'hls', metadata: { kind: 'live' } });
    f.video.paused = false;
    assert.equal(f.starts[0].preferHlsJs, false);

    // Native fails before producing any playback progress.
    f.fail({ code: 'decode', message: 'Unsupported native live stream', fatal: true });
    assert.equal(f.player.error.peek(), null);
    context.mock.timers.tick(2000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 2);
    assert.equal(f.starts[1].preferHlsJs, true);
  } finally {
    f.player.destroy();
    setHlsConstructor(null);
  }
});

test('attachPlaylist adopts an active live preview session without reopening the stream', async () => {
  const f = fixture('native');
  const ch1 = { id: 'live_1', url: 'https://media.test/live/1.m3u8', live: true, type: 'hls', metadata: { kind: 'live', streamId: '1' } };
  const ch2 = { id: 'live_2', url: 'https://media.test/live/2.m3u8', live: true, type: 'hls', metadata: { kind: 'live', streamId: '2' } };
  try {
    await f.player.load(ch1);
    assert.equal(f.starts.length, 1);

    f.player.attachPlaylist([ch1, ch2], 0);
    assert.equal(f.starts.length, 1, 'handing off to fullscreen does not reopen the active stream');
    assert.equal(f.player.playlistIndex.peek(), 0);
    assert.equal(f.player.hasNext(), true);

    await f.player.nextVideo();
    assert.equal(f.starts.length, 2);
    assert.equal(f.starts[1].url, ch2.url);
    assert.equal(f.player.playlistIndex.peek(), 1);
  } finally { f.player.destroy(); }
});

function ranges(...pairs) {
  return { length: pairs.length, start: i => pairs[i][0], end: i => pairs[i][1] };
}

test('HLS episodes wait for a 2s buffer at their resume point and tolerate small keyframe offsets', async () => {
  const f = fixture('hls.js');
  try {
    await f.player.load({ url: 'https://media.test/episode.m3u8', type: 'hls', metadata: { kind: 'series' } }, 30);
    f.video.buffered = ranges([0, 8], [30, 31], [34, 39]);
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.equal(f.playCalls, 0, 'other ranges cannot cover a gap at the resume point');
    f.video.buffered = ranges([0, 8], [30.4, 32.5]);
    await f.player.play();
    assert.equal(f.playCalls, 1, 'small keyframe offsets at the resume point still start immediately once 2s are buffered');
    await f.player.play();
    assert.equal(f.playCalls, 2, 'later play requests do not wait for the startup buffer');
  } finally { f.player.destroy(); }
});

test('switching from an HLS episode to live cancels the pending VOD autoplay', async () => {
  const f = fixture('hls.js');
  try {
    await f.player.load({ url: 'https://media.test/episode.m3u8', type: 'hls', metadata: { kind: 'series' } });
    const pending = f.player.play();
    await f.player.load({ url: 'https://media.test/live.m3u8', type: 'hls', live: true, metadata: { kind: 'live' } });
    await pending;
    assert.equal(f.playCalls, 1, 'only the live source starts, without waiting for a VOD buffer');
  } finally { f.player.destroy(); }
});

const audio = [
  { id: 'dub', lang: 'tr', label: 'Türkçe', isDefault: true },
  { id: 'original', lang: 'und', label: 'Orijinal' },
];
const captions = [
  { id: 'english', lang: 'en', label: 'English', kind: 'subtitles', origin: 'manifest', isDefault: true },
  { id: 'turkish', lang: 'tr', label: 'Turkish', kind: 'subtitles', origin: 'manifest' },
];

test('original audio and Turkish captions survive a new player and changed track IDs/languages', async () => {
  data.clear();
  const first = fixture();
  try {
    await first.open(audio, captions);
    first.player.setAudioTrack('original');
    await first.player.setCaptionTrack('turkish');
    first.player.setCaptionSettings({ fontScale: 1.5, color: '#ffff00', backgroundOpacity: 0.5, edge: 'outline' });
  } finally { first.player.destroy(); }
  const next = fixture();
  try {
    const changedAudio = [{ ...audio[0], id: 'new-dub' }, { ...audio[1], id: 'new-original', lang: 'en', label: 'Original' }];
    await next.open(changedAudio, captions.map(t => ({ ...t, id: 'new-' + t.id })));
    assert.equal(next.activeAudio.id, 'new-original');
    assert.equal(next.player.captionTrack.peek().id, 'new-turkish');
    assert.equal(next.player.captionSettings.peek().fontScale, 1.5);
    assert.equal(next.player.captionSettings.peek().color, '#ffff00');
    assert.equal(next.player.captionSettings.peek().backgroundOpacity, 0.5);
    assert.equal(next.player.captionSettings.peek().edge, 'outline');
  } finally { next.player.destroy(); }
});

test('missing preferred tracks use defaults without erasing the preference, including empty/partial lists', async () => {
  data.clear();
  const f = fixture();
  try {
    await f.open(audio, captions);
    f.player.setAudioTrack('original');
    await f.player.setCaptionTrack('turkish');
    await f.open([audio[0]], [captions[0]]);
    assert.equal(f.activeAudio.id, 'dub');
    assert.equal(f.player.captionTrack.peek().id, 'english');
    await f.open();
    assert.equal(f.player.audioTrack.peek(), null);
    assert.equal(f.player.captionTrack.peek(), null);
    await f.open(audio);
    assert.equal(f.activeAudio.id, 'original');
    assert.equal(f.player.captionTrack.peek(), null);
    await f.open([], captions);
    assert.equal(f.player.audioTrack.peek(), null);
    assert.equal(f.player.captionTrack.peek().id, 'turkish');
    await f.open(audio, captions);
    assert.equal(f.activeAudio.id, 'original');
    assert.equal(f.player.captionTrack.peek().id, 'turkish');
  } finally { f.player.destroy(); }
});

test('late track discovery restores preferences, and captions off stays off across content', async () => {
  data.clear();
  const f = fixture();
  try {
    await f.open(audio, captions);
    f.player.setAudioTrack('original');
    await f.player.setCaptionTrack('turkish');
    await f.open();
    await f.announce(audio, captions);
    assert.equal(f.activeAudio.id, 'original');
    assert.equal(f.player.captionTrack.peek().id, 'turkish');
    await f.player.setCaptionTrack(null);
    await f.open(audio, captions);
    assert.equal(f.player.captionTrack.peek(), null);
  } finally { f.player.destroy(); }
});

test('temporary defaults survive closing the player without replacing the saved preferences', async () => {
  data.clear();
  const first = fixture();
  try {
    await first.open(audio, captions);
    first.player.setAudioTrack('original');
    await first.player.setCaptionTrack('turkish');
    await first.open([audio[0], { id: 'unknown', lang: 'und', label: 'Audio 2' }], [{ ...captions[0], isDefault: false }]);
    assert.equal(first.activeAudio.id, 'dub');
    assert.equal(first.player.captionTrack.peek(), null);
  } finally { first.player.destroy(); }
  const next = fixture();
  try {
    await next.open(audio, captions);
    assert.equal(next.activeAudio.id, 'original');
    assert.equal(next.player.captionTrack.peek().id, 'turkish');
    await next.player.setCaptionTrack(null);
  } finally { next.player.destroy(); }
  const off = fixture();
  try {
    await off.open(audio, captions);
    assert.equal(off.player.captionTrack.peek(), null);
  } finally { off.player.destroy(); }
});

test('native VOD playback ignores frozen totalVideoFrames while currentTime advances and still recovers on real stalls', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native');
  f.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: 100, droppedVideoFrames: 0 });
  const url = 'https://media.test/series/member/fixture/10.mp4';
  try {
    await f.player.load({ url, type: 'progressive', metadata: { kind: 'series' } }, 0);
    f.video.paused = false;
    f.video.currentTime = 120;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();

    for (let sec = 1; sec <= 15; sec++) {
      context.mock.timers.tick(1000);
      f.video.currentTime = 120 + sec;
      f.player.checkPlaybackRecovery();
    }
    assert.equal(f.starts.length, 1, 'native hardware decoder does not reopen while currentTime advances');

    context.mock.timers.tick(10000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 2, 'a genuine currentTime stall still reopens native playback');
    assert.equal(f.starts[1].position, 135);
  } finally { f.player.destroy(); }
});

test('live PTS backward reset re-anchors without false reopen while a real freeze at 0 still recovers', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture('native');
  const url = 'https://media.test/live.m3u8';
  try {
    await f.player.load({ url, live: true, type: 'hls', metadata: { kind: 'live' } });
    f.video.paused = false;
    f.video.currentTime = 240;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();

    // PTS discontinuity resets currentTime to 0.5 while live playback keeps advancing smoothly.
    context.mock.timers.tick(1000);
    f.video.currentTime = 0.5;
    f.player.checkPlaybackRecovery();
    for (let sec = 1; sec <= 12; sec++) {
      context.mock.timers.tick(1000);
      f.video.currentTime = 0.5 + sec;
      f.player.checkPlaybackRecovery();
    }
    assert.equal(f.starts.length, 1, 'smooth playback after a live PTS reset does not reopen');

    // A backward drop followed by a true freeze still triggers recovery at 10s.
    context.mock.timers.tick(1000);
    f.video.currentTime = 0;
    f.player.checkPlaybackRecovery();
    context.mock.timers.tick(9000);
    f.player.checkPlaybackRecovery();
    await Promise.resolve();
    assert.equal(f.starts.length, 2, 'a frozen clock after a backward drop still reopens on schedule');
  } finally { f.player.destroy(); }
});

test('isTvBrowserUserAgent matches TV hardware-plane browsers and excludes desktop Chrome', () => {
  assert.equal(isTvBrowserUserAgent('Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 Chrome/111.0.5563.146 Odin/111.5563.5.1 Model/VIDAA-MT9602 VIDAA/9.0'), true);
  assert.equal(isTvBrowserUserAgent('Mozilla/5.0 (Linux) Cobalt/27.lts.13 (Sagemcom, DI384)'), true);
  assert.equal(isTvBrowserUserAgent('Mozilla/5.0 (Linux ) Chrome/67.0.3396.99 Model/Vestel-MB230 SmartTvA/3.0.0'), true);
  assert.equal(isTvBrowserUserAgent('Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5)'), true);
  assert.equal(isTvBrowserUserAgent('Mozilla/5.0 (Web0S; Linux/SmartTV)'), true);
  assert.equal(isTvBrowserUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'), false);
});

test('large VOD seeks pause playback until seeked and canplay so audio and video resume in sync', async () => {
  const f = fixture('native');
  let pauseCalls = 0;
  f.video.pause = () => { pauseCalls++; f.video.paused = true; f.video.dispatchEvent(new Event('pause')); };
  f.video.duration = 7200;
  f.player.duration.value = 7200;
  try {
    await f.player.load({ url: 'https://media.test/movie.mp4', type: 'progressive', metadata: { kind: 'vod' } }, 0);
    f.video.paused = false;
    f.video.readyState = 4;
    f.video.currentTime = 10;
    f.video.dispatchEvent(new Event('playing'));
    f.player.checkPlaybackRecovery();

    const playsBefore = f.playCalls;
    f.video.readyState = 1;
    f.video.seeking = true;
    f.player.seekTo(3300);
    assert.equal(pauseCalls, 1, 'pauses decoder before applying a large seek');
    assert.equal(f.video.currentTime, 3300);
    assert.equal(f.playCalls, playsBefore, 'does not resume before seeked + canplay');

    f.video.seeking = false;
    f.video.readyState = 2;
    f.video.dispatchEvent(new Event('seeked'));
    assert.equal(f.playCalls, playsBefore, 'waits until HAVE_FUTURE_DATA (readyState >= 3)');

    f.video.readyState = 3;
    f.video.dispatchEvent(new Event('canplay'));
    assert.equal(f.playCalls, playsBefore + 1, 'resumes playback once audio and video are buffered');

    // Chained seeks while paused for seek-sync remain synced until the final seek completes.
    f.video.paused = false;
    f.video.readyState = 4;
    f.video.currentTime = 3300;
    f.player.seekTo(3600);
    assert.equal(f.video.paused, true);
    const playsDuringChain = f.playCalls;
    f.player.seekTo(3900);
    assert.equal(f.video.currentTime, 3900);
    assert.equal(f.playCalls, playsDuringChain, 'chained seek stays paused until final target settles');
    f.video.seeking = false;
    f.video.readyState = 3;
    f.video.dispatchEvent(new Event('seeked'));
    f.video.dispatchEvent(new Event('canplay'));
    assert.equal(f.playCalls, playsDuringChain + 1, 'chained seek resumes cleanly after final seeked + canplay');

    // User pressing pause during a large seek cancels the automatic resume.
    f.video.paused = false;
    f.video.readyState = 4;
    f.player.seekTo(4500);
    f.player.pause();
    const playsAfterPause = f.playCalls;
    f.video.readyState = 3;
    f.video.dispatchEvent(new Event('seeked'));
    f.video.dispatchEvent(new Event('canplay'));
    assert.equal(f.playCalls, playsAfterPause, 'explicit pause cancels seek auto-resume');
  } finally { f.player.destroy(); }
});
