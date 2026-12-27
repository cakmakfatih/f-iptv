import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  stdin: { contents: "export { playerEngine, hlsPlaybackConfig, registerHlsPlayback } from './src/services/player-engine'; export { setLang } from './src/i18n'; export { vodSource } from './src/services/media'; export { setHlsConstructor } from 'zapkit-tv/player';", resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const { playerEngine, hlsPlaybackConfig, registerHlsPlayback, setLang, vodSource, setHlsConstructor } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function video() {
  const element = new EventTarget();
  return Object.assign(element, {
    src: '', videoHeight: 0, duration: 100,
    audioTracks: [{ id: 'tr', language: 'tr', label: '', enabled: true }, { id: 'other', language: 'und', label: '', enabled: false }],
    textTracks: [],
    canPlayType: () => 'probably',
    load() { element.dispatchEvent(new Event('loadedmetadata')); },
    pause() {},
    play() { return Promise.resolve(); },
    removeAttribute() {},
  });
}

test('live HLS prefers native playback on TVs and falls back to hls.js when unsupported or requested', () => {
  const live = { url: 'https://iptv.test/live.m3u8', type: 'hls', live: true };
  const noNativeHls = Object.assign(video(), { canPlayType: () => '' });
  setHlsConstructor({ isSupported: () => true });
  try {
    assert.equal(playerEngine(live, video()).name, 'native');
    assert.equal(playerEngine({ ...live, live: false }, video()).name, 'native');
    assert.equal(playerEngine({ ...live, live: false, metadata: { hlsTracks: { audio: [{ lang: 'tr', label: 'Turkish', url: '' }, { lang: 'en', label: 'English', url: '' }], captions: [] } } }, video()).name, 'hls.js');
    assert.equal(playerEngine({ ...live, live: false, metadata: { preferNative: true, hlsTracks: { audio: [{ lang: 'tr', label: 'Turkish', url: '' }, { lang: 'en', label: 'English', url: '' }], captions: [] } } }, video()).name, 'native');
    assert.equal(playerEngine(live, noNativeHls).name, 'hls.js');
    assert.equal(playerEngine({ ...live, metadata: { preferHlsJs: true } }, video()).name, 'hls.js');
    setHlsConstructor({ isSupported: () => false });
    assert.equal(playerEngine(live, video()).name, 'native');
    assert.equal(playerEngine(live, noNativeHls), null);
  } finally { setHlsConstructor(null); }
});

test('TV hls.js config bounds memory, tolerates IPTV holes and adapts buffers for legacy TVs', () => {
  const cfg = hlsPlaybackConfig(undefined, false);
  assert.equal(cfg.lowLatencyMode, false);
  assert.equal(cfg.backBufferLength, 30);
  assert.equal(cfg.liveBackBufferLength, 10);
  assert.equal(cfg.maxBufferLength, 30);
  assert.equal(cfg.maxMaxBufferLength, 60);
  assert.equal(cfg.maxBufferSize, 30 * 1024 * 1024);
  assert.equal(cfg.maxBufferHole, 0.8);
  assert.equal(cfg.nudgeMaxRetry, 10);
  assert.equal(cfg.liveSyncDurationCount, 3);
  assert.equal(cfg.liveMaxLatencyDurationCount, Infinity);
  assert.equal(cfg.playlistLoadPolicy.default.maxTimeToFirstByteMs, 18000);
  assert.equal(cfg.playlistLoadPolicy.default.timeoutRetry.maxNumRetry, 4);
  assert.equal(cfg.playlistLoadPolicy.default.errorRetry.maxNumRetry, 4);
  assert.equal(cfg.fragLoadPolicy.default.maxTimeToFirstByteMs, 15000);
  assert.equal(cfg.fragLoadPolicy.default.errorRetry.maxNumRetry, 3);

  const legacy = hlsPlaybackConfig(undefined, true);
  assert.equal(legacy.backBufferLength, 10);
  assert.equal(legacy.liveBackBufferLength, 0);
  assert.equal(legacy.maxBufferLength, 15);
  assert.equal(legacy.maxMaxBufferLength, 25);
  assert.equal(legacy.maxBufferSize, 30 * 1024 * 1024);
  assert.equal(legacy.liveSyncDurationCount, 3);
  assert.equal(legacy.liveMaxLatencyDurationCount, Infinity);
});

test('LocalizedHlsEngine resets media recovery budget over time without mutating audio codecs', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const listeners = new Map();
  let recoverCalls = 0;
  let swapCalls = 0;
  class FakeHls {
    static isSupported() { return true; }
    static Events = {
      MANIFEST_PARSED: 'mp', LEVEL_SWITCHED: 'ls', LEVEL_LOADED: 'll',
      AUDIO_TRACKS_UPDATED: 'atu', AUDIO_TRACK_SWITCHED: 'ats',
      SUBTITLE_TRACKS_UPDATED: 'stu', ERROR: 'err', FRAG_LOADED: 'fl',
    };
    static ErrorTypes = { MEDIA_ERROR: 'mediaError', NETWORK_ERROR: 'networkError' };
    static DefaultConfig = {
      playlistLoadPolicy: { default: { maxTimeToFirstByteMs: 10000, timeoutRetry: { maxNumRetry: 2 }, errorRetry: { maxNumRetry: 2 } } },
      fragLoadPolicy: { default: { maxTimeToFirstByteMs: 10000, errorRetry: { maxNumRetry: 6 } } },
    };
    levels = [];
    audioTracks = [];
    subtitleTracks = [];
    on(event, fn) { listeners.set(event, fn); }
    attachMedia() {}
    loadSource() {}
    recoverMediaError() { recoverCalls++; }
    swapAudioCodec() { swapCalls++; }
    destroy() {}
  }
  registerHlsPlayback(FakeHls);
  try {
    const engine = playerEngine({ url: 'https://iptv.test/live.m3u8', type: 'hls', live: true, metadata: { preferHlsJs: true } }, video());
    const fatalErrors = [];
    const noop = () => {};
    await engine.load(video(), { url: 'https://iptv.test/live.m3u8', type: 'hls', live: true }, undefined, {
      qualities: noop, quality: noop, audioTracks: noop, audioTrack: noop, captionTracks: noop,
      error: info => fatalErrors.push(info), liveEnded: noop, emsg: noop,
    });
    const emitMediaError = () => listeners.get('err')('err', { fatal: true, type: 'mediaError', details: 'bufferStalledError' });
    // First two are handled by zapkit-tv's HlsJsEngine.
    emitMediaError();
    emitMediaError();
    assert.equal(recoverCalls, 2);
    assert.equal(fatalErrors.length, 0);
    // Next two spaced apart by cooldown are handled by LocalizedHlsEngine without calling swapAudioCodec.
    emitMediaError();
    assert.equal(recoverCalls, 3);
    context.mock.timers.tick(2500);
    emitMediaError();
    assert.equal(recoverCalls, 4);
    assert.equal(swapCalls, 0);
    assert.equal(fatalErrors.length, 0);
    // 5th within the same 30s window exceeds budget and surfaces fatal.
    context.mock.timers.tick(2500);
    emitMediaError();
    assert.equal(fatalErrors.length, 1);
    // After 30s of healthy playback, the recovery window resets.
    context.mock.timers.tick(31000);
    emitMediaError();
    assert.equal(recoverCalls, 5);
    assert.equal(fatalErrors.length, 1);
    engine.destroy();
  } finally { setHlsConstructor(null); }
});

test('native TV tracks are localized, selectable and resolve fresh subtitle URLs on demand', async () => {
  const oldFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async url => {
    requests.push(url);
    if (url === 'https://iptv.test/movie.mp4') return new Response('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="tr",NAME="Turkish",URI="https://iptv.test/fresh/tr.m3u8"\n');
    if (url === 'https://iptv.test/fresh/tr.m3u8') return new Response('#EXTM3U\n#EXTINF:100,\nhttps://iptv.test/fresh/tr.vtt\n#EXT-X-ENDLIST\n');
    if (url === 'https://iptv.test/fresh/tr.vtt') return new Response('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nMerhaba\n');
    throw new Error('Unexpected subtitle request: ' + url);
  };
  try {
    for (const lang of ['tr', 'en']) {
      setLang(lang);
      const v = video();
      const source = { url: 'https://iptv.test/movie.mp4', type: 'hls', metadata: { hlsTracks: {
        audio: [{ lang: 'tr', label: 'Türkçe', isDefault: false }, { lang: '', label: 'Orijinal', isDefault: true }],
        captions: [{ lang: 'tr', label: 'Turkish', url: 'https://iptv.test/expired/tr.m3u8' }],
      } } };
      const engine = playerEngine(source, v);
      let audio = [], captions = [];
      const noop = () => {};
      await engine.load(v, source, undefined, {
        qualities: noop, quality: noop, audioTracks: tracks => { audio = tracks; }, audioTrack: noop,
        captionTracks: tracks => { captions = tracks; }, error: noop, liveEnded: noop, emsg: noop,
      });
      assert.deepEqual(audio.map(t => t.label), lang === 'tr' ? ['Türkçe', 'Orijinal'] : ['Turkish', 'Original']);
      assert.equal(audio[1].isDefault, true);
      assert.equal(captions[0].label, lang === 'tr' ? 'Türkçe' : 'Turkish');
      engine.setAudioTrack('other');
      assert.equal(v.audioTracks[1].enabled, true);
      assert.equal(v.audioTracks[0].enabled, false);
      const before = requests.length;
      assert.match(await engine.loadCaptionTrack(captions[0].id), /Merhaba/);
      assert.equal(requests.length - before, 3);
      await engine.loadCaptionTrack(captions[0].id);
      assert.equal(requests.length - before, 3, 'reselecting cached captions does not redownload');
      engine.destroy();
    }
    assert.ok(!requests.some(url => url.includes('expired')));
    assert.equal(playerEngine({ url: 'https://iptv.test/video.mpd', type: 'dash' }, video()), null);
  } finally { globalThis.fetch = oldFetch; }
});

test('VOD probing reads full HLS renditions behind MP4 URLs without consuming video bodies', async () => {
  const oldFetch = globalThis.fetch;
  const requests = [];
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="Turkish",LANGUAGE="tr",URI="tr.m3u8"\n';
  globalThis.fetch = async (_url, init) => {
    const method = init.method || 'GET';
    requests.push(method);
    return new Response(method === 'HEAD' ? null : master, { headers: { 'Content-Type': 'audio/x-mpegurl' } });
  };
  try {
    const source = await vodSource('https://iptv.test/movie.mp4', { metadata: { kind: 'vod' } });
    assert.equal(source.type, 'hls');
    assert.equal(source.metadata.kind, 'vod');
    assert.equal(source.metadata.hlsTracks.captions[0].url, 'https://iptv.test/tr.m3u8');
    assert.deepEqual(requests, ['HEAD', 'GET']);
    requests.length = 0;
    globalThis.fetch = async (_url, init) => {
      requests.push(init.method || 'GET');
      return new Response(null, { headers: { 'Content-Type': 'video/mp4' } });
    };
    assert.equal((await vodSource('https://iptv.test/file.mp4', {})).type, 'progressive');
    assert.deepEqual(requests, ['HEAD']);

    // Servers returning 405 to HEAD fall back to a bounded Range probe and still recover HLS tracks.
    requests.length = 0;
    globalThis.fetch = async (_url, init) => {
      const method = init.method || 'GET';
      const range = init.headers?.Range || '';
      requests.push(range ? `${method}:${range}` : method);
      if (method === 'HEAD') return new Response(null, { status: 405 });
      if (range) return new Response(master, { status: 206, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
      return new Response(master, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    };
    const ranged = await vodSource('https://iptv.test/ranged.mp4', { metadata: { kind: 'vod' } });
    assert.equal(ranged.type, 'hls');
    assert.equal(ranged.metadata.hlsTracks.captions.length, 1);
    assert.deepEqual(requests, ['HEAD', 'GET:bytes=0-65535', 'GET']);
  } finally { globalThis.fetch = oldFetch; }
});

test('bijective audio hint matching prevents shifted or duplicated labels and reapplies chosen track after seek', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (url === 'https://iptv.test/movie.mp4') return new Response(null, { status: 500 });
    if (url === 'https://iptv.test/probed/tr.m3u8') return new Response('#EXTM3U\n#EXTINF:10,\nhttps://iptv.test/probed/tr.vtt\n#EXT-X-ENDLIST\n');
    if (url === 'https://iptv.test/probed/tr.vtt') return new Response('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nSelam\n');
    throw new Error('Unexpected URL: ' + url);
  };
  try {
    setLang('tr');
    const v = Object.assign(video(), {
      readyState: 3, seeking: false, currentTime: 3300,
      audioTracks: [
        { id: '0', language: 'und', label: '', enabled: true },
        { id: '1', language: 'tr', label: '', enabled: false },
      ],
    });
    const source = {
      url: 'https://iptv.test/movie.mp4',
      type: 'hls',
      metadata: {
        hlsTracks: {
          audio: [
            { lang: 'tr', label: 'Turkish', url: '', isDefault: false },
            { lang: 'en', label: 'English', url: '', isDefault: true },
          ],
          captions: [{ lang: 'tr', label: 'Turkish', url: 'https://iptv.test/probed/tr.m3u8', isDefault: true }],
        },
      },
    };
    const engine = playerEngine(source, v);
    let audio = [];
    let captions = [];
    const noop = () => {};
    await engine.load(v, source, 3300, {
      qualities: noop, quality: noop,
      audioTracks: list => { audio = list; },
      audioTrack: noop,
      captionTracks: list => { captions = list; },
      error: noop, liveEnded: noop, emsg: noop,
    });
    // Track 1 matches 'tr' directly; untagged Track 0 claims the remaining 'en' hint instead of duplicating 'Türkçe'.
    assert.deepEqual(audio.map(t => t.label), ['İngilizce', 'Türkçe']);
    assert.equal(captions[0].label, 'Türkçe');

    // Selecting Turkish and simulating a TV decoder reverting track flags during seek restores Turkish on seeked.
    engine.setAudioTrack('1');
    assert.equal(v.audioTracks[1].enabled, true);
    v.audioTracks[0].enabled = true;
    v.audioTracks[1].enabled = false;
    v.dispatchEvent(new Event('seeked'));
    assert.equal(v.audioTracks[1].enabled, true, 'chosen audio track is re-applied if TV seek resets it');
    assert.equal(v.audioTracks[0].enabled, false);

    // Master refresh failure falls back to the probed subtitle URL instead of losing subtitles.
    assert.match(await engine.loadCaptionTrack(captions[0].id), /Selam/);
    engine.destroy();
  } finally { globalThis.fetch = oldFetch; }
});
