import { Player, PlayerState, hasHlsJs, loadPrefs, type PlayerOptions, type PlayerErrorInfo, type CaptionTrack, type VideoSource } from 'zapkit-tv/player';
import { t } from '../i18n';
import { isLegacyTv, isTvBrowser } from './device';
import { trackLanguage } from './player-tracks';
import { vodSource } from './media';

type Choice = { type: 'original' } | { type: 'language' | 'label'; value: string };
type Preferences = { audio: Choice | null; captions: Choice | 'off' | null };
const STORAGE_KEY = 'f-iptv-track-preferences';

function choice(track: { lang: string; label: string }): Choice | null {
  if (/^(original(?: audio)?|orijinal)$/i.test(track.label.trim())) return { type: 'original' };
  const lang = trackLanguage(track.lang);
  if (lang) return { type: 'language', value: lang };
  const label = track.label.trim().toLowerCase();
  return label && !/^(audio|ses|track|altyazı|subtitles?)\s*\d*$/.test(label) ? { type: 'label', value: label } : null;
}

function validChoice(value: unknown): value is Choice {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Choice;
  return entry.type === 'original' || ((entry.type === 'language' || entry.type === 'label') && typeof entry.value === 'string' && entry.value.length > 0 && entry.value.length <= 160);
}

function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && (saved.audio === null || validChoice(saved.audio)) && (saved.captions === null || saved.captions === 'off' || validChoice(saved.captions))) return saved;
  } catch { /* Ignore unavailable storage or invalid preferences. */ }
  const legacy = loadPrefs();
  return {
    audio: trackLanguage(legacy.audioLang) ? { type: 'language', value: trackLanguage(legacy.audioLang) } : null,
    captions: legacy.captionsOn && trackLanguage(legacy.captionLang) ? { type: 'language', value: trackLanguage(legacy.captionLang) } : 'off',
  };
}

function preferred<T extends { lang: string; label: string }>(tracks: T[], saved: Choice | null): T | undefined {
  if (!saved) return undefined;
  return tracks.find(track => {
    if (saved.type === 'language') return trackLanguage(track.lang) === saved.value;
    if (saved.type === 'label') return track.label.trim().toLowerCase() === saved.value;
    return choice(track)?.type === 'original';
  });
}

const STARTUP_BUFFER_SECONDS = 2;
const STARTUP_KEYFRAME_TOLERANCE_SECONDS = 1.5;
const STARTUP_LIMIT_MS = 8000;
const PLAYBACK_STALL_MS = 10000;
const VOD_STARTUP_STALL_MS = 18000;
const SEEK_STALL_MS = 10000;
const LARGE_SEEK_SYNC_SECONDS = 15;
const NATIVE_TV_RELOAD_SEEK_SECONDS = 120;
const SEEK_SYNC_TIMEOUT_MS = 2500;
const LIVE_GAP_NUDGE_MS = 2000;
const LIVE_MAX_GAP_SECONDS = 4;
const LIVE_STALL_MS = 10000;
const LIVE_HLS_STALL_MS = 14000;
const LIVE_STARTUP_STALL_MS = 18000;
const RETRY_WINDOW_MS = 25000;
const LIVE_RETRY_WINDOW_MS = 45000;
const RETRY_DELAY_MS = 2000;
const RETRY_STALL_MS = 8000;
const LIVE_RETRY_STALL_MS = 12000;
const LEGACY_LIVE_REOPEN_DELAY_MS = 400;
const PREMATURE_END_MARGIN_SECONDS = 15;
const IDLE_REOPEN_MS = 180000;

export interface RememberingPlayerOptions extends PlayerOptions {
  liveReopenDelayMs?: number;
}

type RecoveryMode = 'play' | 'seek';

interface PlaybackRecovery {
  source: VideoSource;
  position: number;
  everProgressed: boolean;
  lastProgressAt: number | null;
  frames: number;
  lastFrameProgressAt: number | null;
  nudgedForStall: boolean;
  mode: RecoveryMode | null;
  pausedAt: number | null;
  retry: { deadline: number; nextAt: number | null; progressFrom: number | null; attempts: number; error?: PlayerErrorInfo } | null;
}

function waitForStartupBuffer(video: HTMLVideoElement, startTime: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const deadline = Date.now() + STARTUP_LIMIT_MS;
    const finish = () => {
      clearInterval(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const check = () => {
      if (Date.now() >= deadline) return finish();
      const position = Math.max(startTime, video.currentTime);
      const remaining = video.duration - position;
      const target = remaining > 0 ? Math.min(STARTUP_BUFFER_SECONDS, remaining) : STARTUP_BUFFER_SECONDS;
      const buffered = video.buffered;
      for (let i = 0; i < buffered.length; i++) {
        const start = buffered.start(i);
        const end = buffered.end(i);
        // Allow small keyframe offsets at resume points without treating distant ranges as contiguous.
        const anchor = start > position ? start : position;
        const ahead = end - anchor;
        if (start <= position + STARTUP_KEYFRAME_TOLERANCE_SECONDS && ahead > 0 && ahead >= target - 0.1) return finish();
      }
    };
    const timer = setInterval(check, 125);
    signal.addEventListener('abort', finish, { once: true });
    check();
  });
}

/** Track identities persist across titles; automatic fallbacks never replace the viewer's choice. */
export class RememberingPlayer extends Player {
  private choices = readPreferences();
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  private ignoreSdkCaptionRestore = false;
  private captionTarget: string | null | undefined;
  private captionVersion = 0;
  private episodeRequest = 0;
  private episodeAbort: AbortController | null = null;
  private preferenceCleanups: Array<() => void>;
  private startup: { abort: AbortController; pending: Promise<void> } | null = null;
  private startupComplete = false;
  private recovery: PlaybackRecovery | null = null;
  private hardReopening = false;
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private seekSyncCleanup: (() => void) | null = null;
  private liveReopenDelayMs: number;

  constructor(options: RememberingPlayerOptions = {}) {
    super(options);
    this.liveReopenDelayMs = options.liveReopenDelayMs ?? (isLegacyTv ? LEGACY_LIVE_REOPEN_DELAY_MS : 0);
    // The app restores semantic track preferences; disable the SDK's separate language restore.
    (this as unknown as { prefs: { audioLang: string } }).prefs.audioLang = '';
    this.preferenceCleanups = [
      this.on('onVideoDataChange', source => {
        if (!this.hardReopening) {
          this.cancelStartup();
          this.cancelReopenTimer();
          this.cancelSeekSync();
          this.startupComplete = false;
          const kind = source?.metadata?.kind;
          const position = this.currentTime.peek();
          this.recovery = source && (source.live || kind === 'series' || kind === 'vod')
            ? { source, position, everProgressed: false, mode: null, lastProgressAt: null, frames: 0, lastFrameProgressAt: null, nudgedForStall: false, pausedAt: null, retry: null }
            : null;
        }
        (this as unknown as { prefs: { audioLang: string } }).prefs.audioLang = '';
        this.captionVersion++;
        this.captionTarget = undefined;
        // Invalidate subtitle loads from the previous title before new tracks arrive.
        void super.setCaptionTrack(null);
      }),
      this.on('onError', error => {
        if (!error.fatal) return;
        this.cancelStartup();
        const recovery = this.recovery;
        if (!recovery || this.source.peek() !== recovery.source || (!recovery.mode && recovery.pausedAt !== null)) return;
        recovery.mode ??= 'play';
        const now = Date.now();
        const retryWindow = recovery.source.live ? LIVE_RETRY_WINDOW_MS : RETRY_WINDOW_MS;
        recovery.retry ??= { deadline: now + retryWindow, nextAt: null, progressFrom: null, attempts: 0 };
        recovery.retry.error = error;
        if (now >= recovery.retry.deadline) {
          this.finishPlaybackRecovery(recovery);
          return;
        }
        recovery.retry.nextAt ??= now + RETRY_DELAY_MS;
        this.error.value = null;
        // The SDK publishes its fatal state immediately after this event.
        void Promise.resolve().then(() => {
          if (this.recovery === recovery && recovery.retry?.nextAt != null) this.state.value = PlayerState.BUFFERING;
        });
      }),
      this.on('onStateChange', state => {
        if (state === PlayerState.ENDED) {
          const recovery = this.recovery;
          if (recovery && this.source.peek() === recovery.source && recovery.mode === 'play' && this.isPrematureEnd(recovery)) {
            const now = Date.now();
            const retryWindow = recovery.source.live ? LIVE_RETRY_WINDOW_MS : RETRY_WINDOW_MS;
            recovery.retry ??= { deadline: now + retryWindow, nextAt: null, progressFrom: null, attempts: 0 };
            if (now >= recovery.retry.deadline) {
              this.finishPlaybackRecovery(recovery);
            } else {
              // Defer one microtask so Player.open() clears any up-next countdown started by onEnded().
              void Promise.resolve().then(() => {
                if (this.recovery === recovery) void this.reopenPlayback(recovery, 'play', true);
              });
            }
            return;
          }
          this.markPlaybackPaused();
          return;
        }
        if (state === PlayerState.PAUSED && typeof document !== 'undefined' && document.hidden) {
          this.markPlaybackPaused();
        }
      }),
      this.on('onSeek', ({ to }) => {
        const recovery = this.recovery;
        if (!recovery) return;
        recovery.position = to;
        recovery.mode = recovery.mode === 'play' || !this.video.paused ? 'play' : 'seek';
        recovery.lastProgressAt = Date.now();
        if (recovery.retry) recovery.retry.progressFrom = null;
      }),
      this.on('onAudioTracksChange', () => this.scheduleRestore()),
      this.on('onCaptionsTrackListChanged', () => {
        // The SDK restores language-only preferences immediately after this event.
        this.ignoreSdkCaptionRestore = true;
        Promise.resolve().then(() => { this.ignoreSdkCaptionRestore = false; });
        this.scheduleRestore();
      }),
    ];
  }

  play(): Promise<void> {
    if (this.error.peek()?.fatal) return Promise.resolve();
    const recovery = this.recovery;
    if (recovery) {
      const now = Date.now();
      if (!recovery.source.live && recovery.pausedAt !== null && now - recovery.pausedAt >= IDLE_REOPEN_MS) {
        return this.reopenPlayback(recovery, 'play');
      }
      if (recovery.lastProgressAt === null || recovery.mode !== 'play') recovery.lastProgressAt = now;
      recovery.mode = 'play';
      recovery.pausedAt = null;
    }
    const source = this.source.peek();
    const kind = source?.metadata?.kind;
    if (this.startupComplete || this.engineName.peek() !== 'hls.js' || source?.live || (kind !== 'vod' && kind !== 'series')) {
      this.cancelStartup();
      return super.play();
    }
    if (this.startup) return this.startup.pending;
    const abort = new AbortController();
    const pending = waitForStartupBuffer(this.video, this.currentTime.peek(), abort.signal).then(() => {
      if (this.startup?.abort !== abort) return;
      this.startup = null;
      if (this.engineName.peek() !== 'hls.js') return;
      this.startupComplete = true;
      return super.play();
    });
    this.startup = { abort, pending };
    return pending;
  }

  private cancelStartup(): void {
    const startup = this.startup;
    this.startup = null;
    startup?.abort.abort();
  }

  private cancelReopenTimer(): void {
    if (this.reopenTimer !== null) {
      clearTimeout(this.reopenTimer);
      this.reopenTimer = null;
    }
  }

  private cancelSeekSync(): void {
    const cleanup = this.seekSyncCleanup;
    this.seekSyncCleanup = null;
    cleanup?.();
  }

  /**
   * Large VOD/series seeks pause the hardware decoder until seeked + canplay
   * so video does not race ahead of the audio pipeline after long scrubs.
   * On TV native decoders, very long jumps (2+ min) reopen a fresh decoder at
   * the target timestamp so stale pre-seek hardware A/V offsets cannot persist.
   */
  seekTo(time: number): void {
    const wasSyncPaused = this.seekSyncCleanup !== null;
    this.cancelSeekSync();
    const source = this.source.peek();
    const recovery = this.recovery;
    const from = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
    const isPlaying = (!this.video.paused || wasSyncPaused) && !this.video.ended && recovery?.mode === 'play';
    const jump = Math.abs(time - from);
    if (source && !source.live && isPlaying && isTvBrowser && this.engineName.peek() === 'native' && jump >= NATIVE_TV_RELOAD_SEEK_SECONDS) {
      const r = this.getSeekableRange();
      let target = time;
      if (r) target = Math.max(r.start, Math.min(r.end - 0.1, target));
      else if (this.duration.peek()) target = Math.max(0, Math.min(this.duration.peek() - 0.1, target));
      if (recovery) {
        recovery.position = target;
        recovery.lastProgressAt = Date.now();
        recovery.pausedAt = null;
      }
      void this.reloadSource(target, true);
      return;
    }
    const shouldSync = !!source && !source.live && isPlaying && jump >= LARGE_SEEK_SYNC_SECONDS;
    if (!shouldSync) {
      super.seekTo(time);
      return;
    }
    this.video.pause();
    super.seekTo(time);
    this.state.value = PlayerState.BUFFERING;
    if (recovery) {
      recovery.mode = 'play';
      recovery.pausedAt = null;
      recovery.lastProgressAt = Date.now();
    }
    let seekDone = false;
    let settled = false;
    const resume = () => {
      if (settled) return;
      settled = true;
      this.cancelSeekSync();
      if (this.recovery !== recovery || recovery?.mode !== 'play' || this.error.peek()?.fatal) return;
      void this.video.play().catch(() => {});
    };
    const onSeeked = () => {
      seekDone = true;
      if (this.video.readyState >= 3) resume();
    };
    const onCanPlay = () => {
      if (seekDone && !this.video.seeking && this.video.readyState >= 3) resume();
    };
    const timer = setTimeout(resume, SEEK_SYNC_TIMEOUT_MS);
    this.video.addEventListener('seeked', onSeeked);
    this.video.addEventListener('canplay', onCanPlay);
    this.video.addEventListener('canplaythrough', onCanPlay);
    this.seekSyncCleanup = () => {
      clearTimeout(timer);
      this.video.removeEventListener('seeked', onSeeked);
      this.video.removeEventListener('canplay', onCanPlay);
      this.video.removeEventListener('canplaythrough', onCanPlay);
    };
  }

  pause(): void {
    this.markPlaybackPaused();
    this.cancelStartup();
    this.cancelReopenTimer();
    this.cancelSeekSync();
    super.pause();
  }

  stop(): void {
    this.recovery = null;
    this.cancelStartup();
    this.cancelReopenTimer();
    this.cancelSeekSync();
    super.stop();
  }

  private markPlaybackPaused(): void {
    const recovery = this.recovery;
    if (!recovery) return;
    const time = this.video.currentTime;
    if (recovery.mode === 'play' && !this.video.seeking && Number.isFinite(time) && time > recovery.position) {
      recovery.position = time;
    }
    recovery.pausedAt ??= Date.now();
    recovery.lastProgressAt = null;
    recovery.mode = null;
    recovery.retry = null;
  }

  private isPrematureEnd(recovery: PlaybackRecovery): boolean {
    if (recovery.source.live) return true;
    const duration = this.duration.peek() || this.video.duration;
    const time = Math.max(recovery.position, Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0);
    return Number.isFinite(duration) && duration > 30 && time < duration - PREMATURE_END_MARGIN_SECONDS;
  }

  private totalVideoFrames(): number | null {
    // TV hardware video planes and native media engines can stop reporting decoded frame counts while video still plays.
    if (isTvBrowser || this.engineName.peek() === 'native') return null;
    const q = (this.video as HTMLVideoElement & { getVideoPlaybackQuality?: () => VideoPlaybackQuality }).getVideoPlaybackQuality;
    if (typeof q !== 'function') return null;
    try {
      const frames = q.call(this.video)?.totalVideoFrames;
      return typeof frames === 'number' && Number.isFinite(frames) ? frames : null;
    } catch {
      return null;
    }
  }

  checkPlaybackRecovery(): void {
    const recovery = this.recovery;
    if (!recovery?.mode || this.source.peek() !== recovery.source) return;
    if (this.video.ended && !recovery.retry && !this.isPrematureEnd(recovery)) return;
    const { mode } = recovery;
    const now = Date.now();
    const retry = recovery.retry;
    if (retry?.nextAt != null) {
      if (now >= retry.deadline) this.finishPlaybackRecovery(recovery);
      else if (now >= retry.nextAt) void this.reopenPlayback(recovery, mode);
      return;
    }
    if (recovery.lastProgressAt === null) return;
    const state = this.state.peek();
    const time = this.video.currentTime;
    // Some TV engines silently pause <video> after a reload/seek even while play was requested.
    if (mode === 'play' && !this.seekSyncCleanup && state === PlayerState.BUFFERING && this.video.paused && !this.video.seeking && !this.video.ended && this.video.readyState >= 2) {
      void this.video.play().catch(() => {});
    }
    if (mode === 'seek' && !this.video.seeking && this.video.readyState >= 2 && Math.abs(time - recovery.position) < 1) {
      recovery.mode = null;
      recovery.lastProgressAt = null;
      recovery.retry = null;
      return;
    }
    let playbackLimit = recovery.everProgressed ? PLAYBACK_STALL_MS : VOD_STARTUP_STALL_MS;
    if (recovery.source.live) {
      playbackLimit = (recovery.everProgressed || recovery.position > 0)
        ? this.engineName.peek() === 'hls.js' ? LIVE_HLS_STALL_MS : LIVE_STALL_MS
        : LIVE_STARTUP_STALL_MS;
    }
    const retryLimit = recovery.source.live ? LIVE_RETRY_STALL_MS : RETRY_STALL_MS;
    const stallLimit = retry ? retryLimit : mode === 'seek' ? SEEK_STALL_MS : playbackLimit;
    const frames = this.totalVideoFrames();
    if (frames !== null && frames > recovery.frames) {
      recovery.frames = frames;
      recovery.lastFrameProgressAt = now;
    }
    const framesFrozen = frames !== null && recovery.frames > 0 && recovery.lastFrameProgressAt !== null
      && now - recovery.lastFrameProgressAt >= stallLimit;
    // Live PTS discontinuities can reset currentTime backward while playback continues smoothly; re-anchor without extending the stall deadline.
    if (recovery.source.live && mode === 'play' && !this.video.paused && !this.video.seeking
        && Number.isFinite(time) && time >= 0 && time < recovery.position - 1) {
      recovery.position = time;
    }
    if (mode === 'play' && (state === PlayerState.PLAYING || state === PlayerState.BUFFERING) && !this.video.paused && !this.video.seeking
        && !framesFrozen && Number.isFinite(time) && time > recovery.position + 0.05) {
      recovery.position = time;
      recovery.everProgressed = true;
      recovery.lastProgressAt = now;
      recovery.nudgedForStall = false;
      if (retry) {
        retry.progressFrom ??= time;
        if (time >= retry.progressFrom + 5) recovery.retry = null;
      }
      return;
    }
    if (retry && now >= retry.deadline) {
      this.finishPlaybackRecovery(recovery);
      return;
    }
    // Bridge a single buffered PTS hole on modern native seekable live playback without fighting hls.js or wedging legacy TV decoders.
    if (!isLegacyTv && recovery.source.live && this.engineName.peek() !== 'hls.js' && mode === 'play' && !this.video.paused && !this.video.seeking
        && !recovery.nudgedForStall && now - recovery.lastProgressAt >= LIVE_GAP_NUDGE_MS
        && this.nudgeLiveBufferGap(recovery, time)) {
      return;
    }
    if (!framesFrozen && now - recovery.lastProgressAt < stallLimit) return;
    const retryWindow = recovery.source.live ? LIVE_RETRY_WINDOW_MS : RETRY_WINDOW_MS;
    recovery.retry ??= { deadline: now + retryWindow, nextAt: null, progressFrom: null, attempts: 0 };
    void this.reopenPlayback(recovery, mode);
  }

  private nudgeLiveBufferGap(recovery: PlaybackRecovery, time: number): boolean {
    const buffered = this.video.buffered;
    const seekable = this.video.seekable;
    if (!buffered || !buffered.length || !seekable || !seekable.length || !Number.isFinite(time)) return false;
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      const gap = start - time;
      if (gap > 0 && gap <= LIVE_MAX_GAP_SECONDS && end - start >= 0.2) {
        const target = start + 0.05;
        recovery.nudgedForStall = true;
        recovery.position = target;
        this.video.currentTime = target;
        return true;
      }
    }
    return false;
  }

  private finishPlaybackRecovery(recovery: PlaybackRecovery): void {
    const error: PlayerErrorInfo = recovery.retry?.error ?? { code: 'network', message: t('player.stalled'), fatal: true };
    this.pause();
    this.error.value = error;
  }

  private reopenPlayback(recovery: PlaybackRecovery, mode: RecoveryMode, forceHard = false): Promise<void> {
    const now = Date.now();
    const position = recovery.source.live ? 0 : recovery.position;
    const attempts = (recovery.retry?.attempts ?? 0) + 1;
    let source = recovery.source;
    const isHls = source.type === 'hls' || /\.m3u8?(\?|$)/i.test(source.url);
    // Keep already-playing native live channels (e.g. 4K HEVC on Chrome 67) on native; only switch to hls.js if native could not start live or on VOD/series retries.
    if (isHls && this.engineName.peek() === 'native' && hasHlsJs() && !source.metadata?.preferHlsJs && !source.metadata?.preferNative
        && ((source.live && !recovery.everProgressed) || (!source.live && attempts >= 2))) {
      source = { ...source, type: 'hls', metadata: { ...source.metadata, preferHlsJs: true } };
      this.source.value = source;
    } else if (isHls && this.engineName.peek() === 'hls.js' && !source.live && !recovery.everProgressed && !source.metadata?.preferNative) {
      // If MSE/hls.js cannot start a multi-audio VOD HLS (e.g. unsupported HEVC/AC-3 codec), fall back to native decoding.
      source = { ...source, type: 'hls', metadata: { ...source.metadata, preferHlsJs: false, preferNative: true } };
      this.source.value = source;
    }
    const retry = recovery.retry && { ...recovery.retry, nextAt: null, progressFrom: null, attempts };
    const nextRecovery: PlaybackRecovery = {
      ...recovery, source, position, mode, lastProgressAt: now, frames: 0, lastFrameProgressAt: null,
      nudgedForStall: false, retry, pausedAt: mode === 'seek' ? now : null,
    };
    this.recovery = nextRecovery;
    this.cancelStartup();
    this.cancelReopenTimer();
    this.cancelSeekSync();
    // Reopening an existing title does not need the extra first-play buffer.
    this.startupComplete = true;
    (this as unknown as { prefs: { audioLang: string } }).prefs.audioLang = '';
    this.captionVersion++;
    this.captionTarget = undefined;
    if (this.restoreTimer !== null) clearTimeout(this.restoreTimer);
    this.restoreTimer = null;
    const runFreshLoad = (): Promise<void> => {
      this.hardReopening = true;
      const run = mode === 'play' ? this.load(source, position) : this.cue(source, position);
      this.hardReopening = false;
      return run;
    };
    if (source.live && this.liveReopenDelayMs > 0) {
      // Tear down the stalled decoder and let hardware/single-connection servers release before reopening.
      super.stop();
      this.source.value = source;
      this.state.value = PlayerState.BUFFERING;
      return new Promise<void>(resolve => {
        this.reopenTimer = setTimeout(() => {
          this.reopenTimer = null;
          if (this.recovery !== nextRecovery) return resolve();
          void runFreshLoad().then(resolve, () => resolve());
        }, this.liveReopenDelayMs);
      });
    }
    if (source.live || forceHard || attempts >= 2) {
      // Live streams and escalated retries do a full fresh load (matching channel switch & reopen).
      return runFreshLoad();
    }
    return this.reloadSource(position, mode === 'play');
  }

  retryPlayback(): Promise<void> {
    const source = this.source.peek();
    if (!source) return Promise.resolve();
    if (this.recovery?.source === source) {
      this.recovery.retry = null;
      return this.reopenPlayback(this.recovery, 'play');
    }
    return this.load(source, this.video.currentTime || undefined);
  }

  private saveChoices(): void {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.choices)); } catch { /* Keep the in-memory preference when storage is unavailable. */ }
  }

  /** Attach a playlist around the active live session without reloading the current stream. */
  attachPlaylist(sources: VideoSource[], index: number): void {
    const list = sources.slice();
    const active = this.source.peek();
    if (active && index >= 0 && index < list.length && list[index].id === active.id) {
      list[index] = active;
    }
    this.playlist.value = list;
    this.playlistIndex.value = index;
    this.events.emit('onPlaylistChange', { index, length: list.length });
  }

  async playVideoAt(index: number, startTime?: number): Promise<void> {
    const request = ++this.episodeRequest;
    this.episodeAbort?.abort();
    this.episodeAbort = null;
    const source = this.playlist.peek()[index];
    if (source?.metadata?.kind === 'series' && !source.metadata.tracksProbed) {
      const abort = source.metadata.nativeContainer === 'mkv' ? null : new AbortController();
      this.episodeAbort = abort;
      const prepared = await vodSource(source.url, source, abort?.signal);
      if (request !== this.episodeRequest || this.playlist.peek()[index] !== source) return;
      const list = this.playlist.peek().slice();
      list[index] = prepared;
      this.playlist.value = list;
    }
    return super.playVideoAt(index, startTime);
  }

  setAudioTrack(id: string): void {
    const track = this.audioTracks.peek().find(track => track.id === id);
    if (!track) return;
    this.choices.audio = choice(track);
    this.saveChoices();
    super.setAudioTrack(id);
  }

  async setCaptionTrack(id: string | null): Promise<void> {
    if (this.ignoreSdkCaptionRestore) return;
    const track = this.captionTracks.peek().find(track => track.id === id);
    if (id !== null && !track) return;
    this.captionVersion++;
    this.captionTarget = id;
    this.choices.captions = track ? choice(track) : 'off';
    this.saveChoices();
    await super.setCaptionTrack(id);
  }

  private scheduleRestore(): void {
    if (this.restoreTimer !== null) clearTimeout(this.restoreTimer);
    // Apply after the SDK has finished its engine-start defaults, including late track discovery.
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = null;
      const tracks = this.audioTracks.peek();
      const audio = preferred(tracks, this.choices.audio) || tracks.find(track => track.isDefault) || tracks[0];
      if (audio && this.audioTrack.peek()?.id !== audio.id) super.setAudioTrack(audio.id);
      void this.restoreCaptionsChoice();
    }, 0);
  }

  private async restoreCaptionsChoice(): Promise<void> {
    const tracks = this.captionTracks.peek() as Array<CaptionTrack & { isDefault?: boolean }>;
    const fallback = tracks.find(track => track.isDefault);
    const selected = this.choices.captions === 'off' ? undefined : preferred(tracks, this.choices.captions) || fallback;
    const id = selected?.id || null;
    if (this.captionTarget === id) return;
    this.captionTarget = id;
    const version = this.captionVersion;
    await super.setCaptionTrack(id);
    if (version === this.captionVersion && selected && !this.captionTrack.peek()) {
      const nextFallback = fallback && fallback.id !== id ? fallback.id : null;
      this.captionTarget = nextFallback;
      await super.setCaptionTrack(nextFallback);
      if (version === this.captionVersion && !this.captionTrack.peek()) {
        this.captionTarget = undefined;
      }
    }
  }

  destroy(): void {
    this.recovery = null;
    this.cancelStartup();
    this.cancelReopenTimer();
    this.cancelSeekSync();
    this.episodeRequest++;
    this.episodeAbort?.abort();
    this.captionVersion++;
    if (this.restoreTimer !== null) clearTimeout(this.restoreTimer);
    for (const off of this.preferenceCleanups) off();
    super.destroy();
  }
}
