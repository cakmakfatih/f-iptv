import Hls from 'hls.js';
import { NativeEngine, HlsJsEngine, setHlsConstructor, canPlayNativeHls, hasHlsJs, type EngineFactory, type EngineCallbacks, type VideoSource, type CaptionTrack, type AudioTrack } from 'zapkit-tv/player';
import { t, type Key } from '../i18n';
import { isLegacyTv } from './device';
import { captionText, hlsRenditions, readTrackText, trackLabel, trackLanguage, type Rendition, type TrackNames } from './player-tracks';

function names(): TrackNames {
  const languages: Record<string, string> = {};
  for (const lang of ['tr', 'en', 'fr', 'pt', 'es', 'de', 'it', 'ru', 'ar', 'ja', 'ko', 'zh']) {
    languages[lang] = t(('player.language.' + lang) as Key);
  }
  return { original: t('player.original'), audio: t('player.audio'), captions: t('player.captions'), languages };
}

function renditionHint(track: { lang: string }, index: number, count: number, hints: Rendition[]): Rendition | undefined {
  const language = trackLanguage(track.lang);
  const matching = language ? hints.filter(h => h.lang === language) : [];
  return matching.length === 1 ? matching[0] : count === hints.length ? hints[index] : undefined;
}

function localizedCallbacks(cb: EngineCallbacks, hints: Rendition[], captionHints: Rendition[] = []): EngineCallbacks {
  let tracks: AudioTrack[] = [];
  return {
    ...cb,
    audioTracks: incoming => {
      tracks = incoming.map((track, i) => {
        const hint = renditionHint(track, i, incoming.length, hints);
        return { ...track, label: trackLabel(track, 'audio', names(), i, hint), isDefault: hint?.isDefault ?? track.isDefault };
      });
      cb.audioTracks(tracks);
    },
    audioTrack: track => cb.audioTrack(track ? tracks.find(t => t.id === track.id) || { ...track, label: trackLabel(track, 'audio', names(), 0) } : null),
    captionTracks: tracks => cb.captionTracks(tracks.map((track, i) => ({
      ...track, label: trackLabel(track, 'captions', names(), i),
      isDefault: (track as CaptionTrack & { isDefault?: boolean }).isDefault ?? renditionHint(track, i, tracks.length, captionHints)?.isDefault,
    }))),
  };
}

/** Native decoding stays on the TV; manifest subtitles use the SDK's caption renderer. */
class TvNativeEngine extends NativeEngine {
  private trackAbort = new AbortController();
  private subtitles: Rendition[] = [];
  private captionCache = new Map<string, Promise<string>>();
  private master = '';

  async load(video: HTMLVideoElement, source: VideoSource, startTime: number | undefined, cb: EngineCallbacks): Promise<void> {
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
    await super.load(video, source, startTime, { ...localized, captionTracks });
    if (manifest.length) captionTracks([]);
  }

  async loadCaptionTrack(id: string): Promise<string> {
    if (!id.startsWith('hls-caption:')) return super.loadCaptionTrack(id);
    let pending = this.captionCache.get(id);
    if (!pending) {
      pending = this.loadManifestCaption(Number(id.slice(12)));
      this.captionCache.set(id, pending);
      pending.catch(() => this.captionCache.delete(id));
    }
    return pending;
  }

  private async loadManifestCaption(index: number): Promise<string> {
    const track = this.subtitles[index];
    if (!track) throw new Error('Subtitle track is unavailable');
    // Refresh only on selection: authenticated manifest URLs can expire during playback.
    const response = await readTrackText(this.master, this.trackAbort.signal);
    const current = hlsRenditions(response.body, response.url).captions;
    const fresh = current.find(t => t.lang === track.lang && t.label === track.label) || current[index];
    if (!fresh) throw new Error('Subtitle track is unavailable');
    return captionText(fresh.url, this.trackAbort.signal);
  }

  destroy(): void {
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
}

class LocalizedHlsEngine extends HlsJsEngine {
  private mediaRecoveriesInWindow = 0;
  private lastMediaRecoveryAt = 0;

  async load(video: HTMLVideoElement, source: VideoSource, startTime: number | undefined, cb: EngineCallbacks): Promise<void> {
    this.mediaRecoveriesInWindow = 0;
    this.lastMediaRecoveryAt = 0;
    const hints = source.metadata?.hlsTracks as ReturnType<typeof hlsRenditions> | undefined;
    const localized = localizedCallbacks(cb, hints?.audio || [], hints?.captions || []);
    return super.load(video, source, startTime, {
      ...localized,
      error: info => {
        if (info.fatal && info.code === 'decode' && this.recoverMedia()) return;
        localized.error(info);
      },
    });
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
    maxBufferSize: (legacy ? 15 : 30) * 1024 * 1024,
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
    if (source.metadata?.preferHlsJs && hasHlsJs()) return new LocalizedHlsEngine();
    if (!canPlayNativeHls(video)) return hasHlsJs() ? new LocalizedHlsEngine() : null;
  }
  return new TvNativeEngine();
};
