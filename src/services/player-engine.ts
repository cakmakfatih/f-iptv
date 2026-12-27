import Hls from 'hls.js';
import { NativeEngine, HlsJsEngine, setHlsConstructor, canPlayNativeHls, hasHlsJs, type EngineFactory, type EngineCallbacks, type VideoSource, type CaptionTrack, type AudioTrack } from 'zapkit-tv/player';
import { t, type Key } from '../i18n';
import { isLegacyTv, isTvBrowser } from './device';
import { captionText, hlsRenditions, readTrackText, trackLabel, trackLanguage, type Rendition, type TrackNames } from './player-tracks';

function names(): TrackNames {
  const languages: Record<string, string> = {};
  for (const lang of ['tr', 'en', 'fr', 'pt', 'es', 'de', 'it', 'ru', 'ar', 'ja', 'ko', 'zh']) {
    languages[lang] = t(('player.language.' + lang) as Key);
  }
  return { original: t('player.original'), audio: t('player.audio'), captions: t('player.captions'), languages };
}

/**
 * Matches platform tracks to HLS manifest renditions 1-to-1: unambiguous language
 * matches claim their hint first so remaining untagged tracks never duplicate or shift labels.
 */
function assignRenditionHints(tracks: Array<{ lang: string }>, hints: Rendition[]): Array<Rendition | undefined> {
  const assigned: Array<Rendition | undefined> = new Array(tracks.length);
  if (!hints.length) return assigned;
  const used = new Set<number>();
  for (let i = 0; i < tracks.length; i++) {
    const language = trackLanguage(tracks[i].lang);
    if (!language) continue;
    const matches: number[] = [];
    for (let h = 0; h < hints.length; h++) {
      if (!used.has(h) && hints[h].lang === language) matches.push(h);
    }
    if (matches.length === 1) {
      assigned[i] = hints[matches[0]];
      used.add(matches[0]);
    }
  }
  const remainingTracks: number[] = [];
  const remainingHints: number[] = [];
  for (let i = 0; i < tracks.length; i++) if (!assigned[i]) remainingTracks.push(i);
  for (let h = 0; h < hints.length; h++) if (!used.has(h)) remainingHints.push(h);
  if (remainingTracks.length === remainingHints.length) {
    for (let k = 0; k < remainingTracks.length; k++) {
      assigned[remainingTracks[k]] = hints[remainingHints[k]];
    }
  }
  return assigned;
}

function localizedCallbacks(cb: EngineCallbacks, hints: Rendition[], captionHints: Rendition[] = []): EngineCallbacks {
  let tracks: AudioTrack[] = [];
  return {
    ...cb,
    audioTracks: incoming => {
      const matched = assignRenditionHints(incoming, hints);
      tracks = incoming.map((track, i) => {
        const hint = matched[i];
        return { ...track, label: trackLabel(track, 'audio', names(), i, hint), isDefault: hint?.isDefault ?? track.isDefault };
      });
      cb.audioTracks(tracks);
    },
    audioTrack: track => cb.audioTrack(track ? tracks.find(t => t.id === track.id) || { ...track, label: trackLabel(track, 'audio', names(), 0) } : null),
    captionTracks: incoming => {
      const matched = assignRenditionHints(incoming, captionHints);
      cb.captionTracks(incoming.map((track, i) => ({
        ...track, label: trackLabel(track, 'captions', names(), i, matched[i]),
        isDefault: (track as CaptionTrack & { isDefault?: boolean }).isDefault ?? matched[i]?.isDefault,
      })));
    },
  };
}

function waitForNativeReady(video: HTMLVideoElement, signal: AbortSignal, timeoutMs = 1500): Promise<void> {
  if ((!video.seeking && video.readyState >= 2) || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', check);
      video.removeEventListener('loadeddata', check);
      video.removeEventListener('canplay', check);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const check = () => { if (!video.seeking && video.readyState >= 2) done(); };
    const timer = setTimeout(done, timeoutMs);
    video.addEventListener('seeked', check);
    video.addEventListener('loadeddata', check);
    video.addEventListener('canplay', check);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function loadManifestVtt(master: string, track: Rendition, index: number, signal: AbortSignal): Promise<string> {
  let targetUrl = track.url;
  if (master) {
    // Refresh only on selection: authenticated manifest URLs can expire during playback, but fall back to the probed URL if refresh fails.
    try {
      const response = await readTrackText(master, signal);
      const current = hlsRenditions(response.body, response.url).captions;
      const fresh = current.find(t => t.lang === track.lang && t.label === track.label) || current[index];
      if (fresh?.url) targetUrl = fresh.url;
    } catch {
      if (!targetUrl) throw new Error('Subtitle track is unavailable');
    }
  }
  if (!targetUrl) throw new Error('Subtitle track is unavailable');
  return captionText(targetUrl, signal);
}

/** Native decoding stays on the TV; manifest subtitles use the SDK's caption renderer. */
class TvNativeEngine extends NativeEngine {
  private trackAbort = new AbortController();
  private subtitles: Rendition[] = [];
  private captionCache = new Map<string, Promise<string>>();
  private master = '';
  private live = false;
  private desiredAudioId: string | null = null;
  private nativeVideo: HTMLVideoElement | null = null;
  private nativeCleanups: Array<() => void> = [];

  async load(video: HTMLVideoElement, source: VideoSource, startTime: number | undefined, cb: EngineCallbacks): Promise<void> {
    this.clearNativeCleanups();
    this.nativeVideo = video;
    this.live = !!source.live;
    this.desiredAudioId = null;
    const hints = source.metadata?.hlsTracks as ReturnType<typeof hlsRenditions> | undefined;
    this.master = source.url;
    this.subtitles = source.live ? [] : hints?.captions || [];
    const localized = localizedCallbacks(cb, hints?.audio || [], hints?.captions || []);
    const manifest: CaptionTrack[] = this.subtitles.map((track, i) => ({
      id: `hls-caption:${i}`, lang: track.lang, label: trackLabel(track, 'captions', names(), i), kind: 'subtitles', origin: 'manifest', isDefault: track.isDefault,
    }));
    const captionTracks = (native: CaptionTrack[]) => localized.captionTracks([
      ...manifest,
      ...native.filter(track => !this.subtitles.some(hint => hint.lang && hint.lang === trackLanguage(track.lang))),
    ]);
    const wrappedCb: EngineCallbacks = { ...localized, captionTracks };
    // Let NativeEngine register loadedmetadata track discovery before any initial resume seek flushes the TV demuxer.
    await super.load(video, source, undefined, wrappedCb);

    const on = (event: string, fn: () => void) => {
      video.addEventListener(event, fn);
      this.nativeCleanups.push(() => video.removeEventListener(event, fn));
    };

    const syncAfterSeek = (target: number, resumeAfter: boolean, timeoutMs = 2500) => {
      let seekDone = false;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('canplay', onCanPlay);
        video.removeEventListener('canplaythrough', onCanPlay);
        this.reapplyAudioTrack(false);
        if (resumeAfter && this.nativeVideo === video && !video.ended && typeof video.play === 'function') {
          void video.play().catch(() => {});
        }
      };
      const onSeeked = () => {
        seekDone = true;
        if (video.readyState >= 3) finish();
      };
      const onCanPlay = () => {
        if (seekDone && !video.seeking && video.readyState >= 3) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('canplay', onCanPlay);
      video.addEventListener('canplaythrough', onCanPlay);
      this.nativeCleanups.push(() => {
        done = true;
        clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('canplay', onCanPlay);
        video.removeEventListener('canplaythrough', onCanPlay);
      });
      if (resumeAfter) {
        try { video.pause(); } catch { /* ignore */ }
      }
      video.currentTime = target;
    };

    if (startTime && startTime > 0) {
      let applied = false;
      const applyStart = () => {
        if (applied) return;
        if (isFinite(video.duration) || video.seekable?.length) {
          applied = true;
          const wantPlay = !video.paused && !video.ended;
          if (wantPlay && typeof video.readyState === 'number') {
            syncAfterSeek(startTime, true);
          } else {
            video.currentTime = startTime;
          }
        }
      };
      on('loadedmetadata', applyStart);
      on('loadeddata', applyStart);
      on('canplay', applyStart);
    }

    const resyncTracks = () => {
      this.syncNativeTracks(wrappedCb);
      this.reapplyAudioTrack(false);
    };
    on('loadeddata', resyncTracks);
    on('seeked', resyncTracks);
    if (manifest.length) captionTracks([]);
  }

  private syncNativeTracks(cb: EngineCallbacks): void {
    const base = this as unknown as { syncAudio?: (c: EngineCallbacks) => void; syncText?: (c: EngineCallbacks) => void };
    base.syncAudio?.(cb);
    base.syncText?.(cb);
  }

  private flushAudioSync(v: HTMLVideoElement): void {
    if (this.live || v.readyState < 2 || v.seeking || !Number.isFinite(v.currentTime) || v.currentTime <= 0.3) return;
    const wasPlaying = !v.paused && !v.ended;
    // Use a real non-zero back-step so hardware decoders actually flush stale audio buffers instead of ignoring a no-op seek.
    const target = Math.max(0, v.currentTime - 0.15);
    if (!wasPlaying) {
      try { v.currentTime = target; } catch { /* ignore */ }
      return;
    }
    let seekDone = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.removeEventListener('seeked', onSeeked);
      v.removeEventListener('canplay', onCanPlay);
      v.removeEventListener('canplaythrough', onCanPlay);
      if (this.nativeVideo === v && !v.ended && typeof v.play === 'function') void v.play().catch(() => {});
    };
    const onSeeked = () => { seekDone = true; if (v.readyState >= 3) finish(); };
    const onCanPlay = () => { if (seekDone && !v.seeking && v.readyState >= 3) finish(); };
    const timer = setTimeout(finish, 1500);
    v.addEventListener('seeked', onSeeked);
    v.addEventListener('canplay', onCanPlay);
    v.addEventListener('canplaythrough', onCanPlay);
    this.nativeCleanups.push(() => {
      done = true;
      clearTimeout(timer);
      v.removeEventListener('seeked', onSeeked);
      v.removeEventListener('canplay', onCanPlay);
      v.removeEventListener('canplaythrough', onCanPlay);
    });
    try { v.pause(); } catch { /* ignore */ }
    try { v.currentTime = target; } catch { finish(); }
  }

  private reapplyAudioTrack(alignClock: boolean): void {
    const v = this.nativeVideo as (HTMLVideoElement & { audioTracks?: ArrayLike<{ id?: string; enabled: boolean }> }) | null;
    const id = this.desiredAudioId;
    const list = v?.audioTracks;
    if (!v || !id || !list || !list.length) return;
    let found = false;
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const want = (list[i].id || String(i)) === id;
      if (want) found = true;
      if (list[i].enabled !== want) changed = true;
    }
    if (!found || !changed) return;
    for (let i = 0; i < list.length; i++) {
      list[i].enabled = (list[i].id || String(i)) === id;
    }
    if (alignClock) this.flushAudioSync(v);
  }

  setAudioTrack(id: string): void {
    this.desiredAudioId = id;
    const v = this.nativeVideo as (HTMLVideoElement & { audioTracks?: ArrayLike<{ id?: string; enabled: boolean }> }) | null;
    const list = v?.audioTracks;
    let prevActive: string | null = null;
    if (list && list.length) {
      for (let i = 0; i < list.length; i++) {
        if (list[i].enabled) { prevActive = list[i].id || String(i); break; }
      }
    }
    super.setAudioTrack(id);
    if (v && prevActive !== null && prevActive !== id) {
      this.flushAudioSync(v);
    }
  }

  async loadCaptionTrack(id: string): Promise<string> {
    if (!id.startsWith('hls-caption:')) {
      if (this.nativeVideo) await waitForNativeReady(this.nativeVideo, this.trackAbort.signal);
      return super.loadCaptionTrack(id);
    }
    let pending = this.captionCache.get(id);
    if (!pending) {
      const index = Number(id.slice(12));
      const track = this.subtitles[index];
      if (!track) throw new Error('Subtitle track is unavailable');
      pending = loadManifestVtt(this.master, track, index, this.trackAbort.signal);
      this.captionCache.set(id, pending);
      pending.catch(() => this.captionCache.delete(id));
    }
    return pending;
  }

  private clearNativeCleanups(): void {
    for (const off of this.nativeCleanups) off();
    this.nativeCleanups = [];
  }

  destroy(): void {
    this.clearNativeCleanups();
    this.nativeVideo = null;
    this.desiredAudioId = null;
    this.trackAbort.abort();
    this.captionCache.clear();
    super.destroy();
  }
}

const MEDIA_RECOVERY_RESET_MS = 30000;
const MEDIA_RECOVERY_COOLDOWN_MS = 2000;
const MAX_MEDIA_RECOVERIES = 2;

interface RecoverableHls {
  recoverMediaError(): void;
  subtitleTracks?: Array<{ url?: string; lang?: string; name?: string }>;
}

class LocalizedHlsEngine extends HlsJsEngine {
  private mediaRecoveriesInWindow = 0;
  private lastMediaRecoveryAt = 0;
  private trackAbort = new AbortController();
  private captionCache = new Map<string, Promise<string>>();
  private subtitles: Rendition[] = [];
  private master = '';

  async load(video: HTMLVideoElement, source: VideoSource, startTime: number | undefined, cb: EngineCallbacks): Promise<void> {
    this.mediaRecoveriesInWindow = 0;
    this.lastMediaRecoveryAt = 0;
    this.master = source.url;
    const hints = source.metadata?.hlsTracks as ReturnType<typeof hlsRenditions> | undefined;
    this.subtitles = source.live ? [] : hints?.captions || [];
    const localized = localizedCallbacks(cb, hints?.audio || [], hints?.captions || []);
    return super.load(video, source, startTime, {
      ...localized,
      error: info => {
        if (info.fatal && info.code === 'decode' && this.recoverMedia()) return;
        localized.error(info);
      },
    });
  }

  async loadCaptionTrack(id: string): Promise<string> {
    if (!id.startsWith('hls:')) return super.loadCaptionTrack(id);
    const index = Number(id.slice(4));
    const hls = (this as unknown as { hls?: RecoverableHls | null }).hls;
    const hlsTrack = hls?.subtitleTracks?.[index];
    const hint = this.subtitles[index];
    const url = hlsTrack?.url || hint?.url || '';
    if (!url && !hint) return super.loadCaptionTrack(id);
    let pending = this.captionCache.get(id);
    if (!pending) {
      const rendition: Rendition = hint || { lang: trackLanguage(hlsTrack?.lang || ''), label: hlsTrack?.name || hlsTrack?.lang || '', url };
      pending = loadManifestVtt(this.master, rendition, index, this.trackAbort.signal);
      this.captionCache.set(id, pending);
      pending.catch(() => this.captionCache.delete(id));
    }
    return pending;
  }

  private recoverMedia(): boolean {
    const hls = (this as unknown as { hls?: RecoverableHls | null }).hls;
    if (!hls || typeof hls.recoverMediaError !== 'function') return false;
    const now = Date.now();
    if (this.lastMediaRecoveryAt && now - this.lastMediaRecoveryAt >= MEDIA_RECOVERY_RESET_MS) {
      this.mediaRecoveriesInWindow = 0;
    }
    if (this.mediaRecoveriesInWindow >= MAX_MEDIA_RECOVERIES) return false;
    if (this.lastMediaRecoveryAt && now - this.lastMediaRecoveryAt < MEDIA_RECOVERY_COOLDOWN_MS) return false;
    this.mediaRecoveriesInWindow++;
    this.lastMediaRecoveryAt = now;
    hls.recoverMediaError();
    return true;
  }

  destroy(): void {
    this.mediaRecoveriesInWindow = 0;
    this.lastMediaRecoveryAt = 0;
    this.trackAbort.abort();
    this.captionCache.clear();
    super.destroy();
  }
}

export function hlsPlaybackConfig(constructor: typeof Hls = Hls, legacy = isLegacyTv): Record<string, unknown> {
  const defaults = constructor.DefaultConfig;
  const playlistDefault = defaults?.playlistLoadPolicy?.default;
  const fragDefault = defaults?.fragLoadPolicy?.default;
  return {
    lowLatencyMode: false,
    backBufferLength: legacy ? 10 : 30,
    liveBackBufferLength: legacy ? 0 : 10,
    maxBufferLength: legacy ? 15 : 30,
    maxMaxBufferLength: legacy ? 25 : 60,
    maxBufferSize: 30 * 1024 * 1024,
    maxBufferHole: 0.8,
    nudgeMaxRetry: 10,
    nudgeOffset: 0.2,
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount: Infinity,
    ...(playlistDefault
      ? {
          playlistLoadPolicy: {
            default: {
              ...playlistDefault,
              maxTimeToFirstByteMs: 18000,
              timeoutRetry: playlistDefault.timeoutRetry ? { ...playlistDefault.timeoutRetry, maxNumRetry: 4 } : playlistDefault.timeoutRetry,
              errorRetry: playlistDefault.errorRetry ? { ...playlistDefault.errorRetry, maxNumRetry: 4 } : playlistDefault.errorRetry,
            },
          },
        }
      : {}),
    ...(fragDefault
      ? {
          fragLoadPolicy: {
            default: {
              ...fragDefault,
              maxTimeToFirstByteMs: 15000,
              errorRetry: fragDefault.errorRetry ? { ...fragDefault.errorRetry, maxNumRetry: 3 } : fragDefault.errorRetry,
            },
          },
        }
      : {}),
  };
}

export function registerHlsPlayback(constructor: typeof Hls = Hls): void {
  setHlsConstructor(constructor as any, hlsPlaybackConfig(constructor));
}

export const playerEngine: EngineFactory = (source, video) => {
  const path = source.url.split(/[?#]/)[0].toLowerCase();
  const type = source.type && source.type !== 'auto' ? source.type : /\.mpd$/.test(path) ? 'dash' : /\.m3u8?$/.test(path) ? 'hls' : 'progressive';
  if (type === 'dash') return null;
  if (type === 'hls') {
    if (source.metadata?.preferNative) return new TvNativeEngine();
    const hints = source.metadata?.hlsTracks as ReturnType<typeof hlsRenditions> | undefined;
    // Multi-audio/subtitle VOD HLS on TV native players (e.g. VIDAA MTK9602) drifts A/V PTS after long seeks; use hls.js MSE when available.
    const multiTrackVodHls = !source.live && !isLegacyTv && isTvBrowser
      && !!((hints?.audio?.length || 0) > 0 || (hints?.captions?.length || 0) > 0);
    const hasSeparateAudio = !source.live && !isLegacyTv && (hints?.audio?.length || 0) > 1;
    if ((source.metadata?.preferHlsJs || multiTrackVodHls || hasSeparateAudio) && hasHlsJs()) return new LocalizedHlsEngine();
    if (!canPlayNativeHls(video)) return hasHlsJs() ? new LocalizedHlsEngine() : null;
  }
  return new TvNativeEngine();
};
