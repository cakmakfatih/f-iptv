import { h, Button, toast, useEffect, useMemo, useRef, useSignalValue, useState, type RouteProps } from 'zapkit-tv';
import { PlayerState, VideoPlayer, type PlayerStrings, type VideoSource } from 'zapkit-tv/player';
import { api, EVENTS } from '../services/api';
import { history } from '../services/history';
import { liveSource, playback, seriesPlaylist, vodSource, type EpisodeMeta, type LiveChannel } from '../services/media';
import { Clock, useWindowEvent } from '../components/ui';
import { AllEpisodesButton, GoLiveButton, NextEpisodeButton, PlaylistPosition, UpNextCard } from '../components/player-parts';
import { t, type Key } from '../i18n';
import { playerEngine } from '../services/player-engine';
import { RememberingPlayer } from '../services/remembering-player';

export type WatchState =
  | { kind: 'live'; channels: LiveChannel[]; index: number; handoffDelayMs?: number; handoffPlayer?: RememberingPlayer }
  | { kind: 'vod'; movie: any; startTime?: number }
  | { kind: 'series'; seriesId: string; seriesName: string; episodeId: string; cover: string; startTime?: number; info?: any };

/** Every word the SDK player shows, in the current language (channels say "channel" instead of "item"). */
const PLAYER_KEYS = [
  'play', 'pause', 'previous', 'next', 'rewind', 'forward', 'captions', 'audio', 'settings', 'stats', 'quality', 'auto', 'speed',
  'normal', 'off', 'captionStyle', 'fontSize', 'textColor', 'background', 'live', 'edge', 'edgeNone', 'edgeOutline', 'edgeDropShadow',
  'edgeRaised', 'edgeDepressed', 'white', 'yellow', 'cyan', 'green', 'statsEngine', 'statsVideoId', 'statsFrames', 'statsFramesValue', 'statsResolution',
  'statsVolume', 'statsCodecs', 'statsConnection', 'statsBitrate', 'statsBuffer', 'statsLatency', 'statsSpeed', 'statsState', 'retry',
  'errorTitle', 'back',
] as const;

function playerStrings(kind: string): Partial<PlayerStrings> {
  const s: Partial<PlayerStrings> = {};
  for (const k of PLAYER_KEYS) s[k] = t(('player.' + k) as Key);
  if (kind === 'live') {
    s.previous = t('player.prevChannel');
    s.next = t('player.nextChannel');
  }
  return s;
}

const ASPECTS: Array<{ fit: string; label: Key }> = [
  { fit: 'contain', label: 'watch.aspect.fit' },
  { fit: 'cover', label: 'watch.aspect.fill' },
  { fit: 'fill', label: 'watch.aspect.stretch' },
];

const SAVE_EVERY = 10000;

/** Progress record for a VOD or episode source; live sources are not saved. */
function progressFor(src: VideoSource, pos: number, d: number) {
  const meta = (src.metadata || {}) as Record<string, any>;
  if (meta.kind === 'series') {
    const ep = meta as unknown as EpisodeMeta;
    return {
      contentId: history.makeContentId('series', ep.seriesId, ep.episodeId),
      streamType: 'series' as const,
      title: ep.seriesName,
      subtitle: src.subtitle || '',
      streamUrl: src.url,
      cover: ep.cover,
      seriesId: ep.seriesId,
      seriesName: ep.seriesName,
      episodeId: ep.episodeId,
      seasonNum: ep.seasonNum,
      episodeNum: ep.episodeNum,
      currentTime: pos,
      duration: d,
    };
  }
  if (meta.kind === 'vod') {
    return {
      contentId: history.makeContentId('vod', meta.streamId),
      streamType: 'vod' as const,
      title: src.title || t('common.movie'),
      subtitle: '',
      streamUrl: src.url,
      cover: src.poster,
      currentTime: pos,
      duration: d,
    };
  }
  return null;
}

export function Watch({ router, state }: RouteProps) {
  const ws = state as WatchState | undefined;
  const borrowedPlayer = ws?.kind === 'live' ? ws.handoffPlayer : undefined;
  const player = useMemo(
    () => borrowedPlayer ?? new RememberingPlayer({
      engines: [playerEngine],
      autoAdvance: !!ws && ws.kind === 'series',
      autoAdvanceDelay: 10,
      upNextLead: 20,
      persistPrefs: true,
      gapJumping: ws?.kind !== 'live',
      preferNativeTimeUpdates: true,
    }),
    [],
  );
  const [aspect, setAspect] = useState(0);
  const [loading, setLoading] = useState(true);
  // Once a source is set the player shows its own buffering spinner.
  const source = useSignalValue(player.source);
  const last = useRef<{ src: VideoSource | null; t: number; d: number }>({ src: null, t: 0, d: 0 });
  const lastSaved = useRef(0);

  const nextEpisodeFor = (src: VideoSource) => {
    if (src.metadata?.kind !== 'series') return null;
    const list = player.playlist.peek();
    const idx = list.findIndex((item) => item.id === src.id);
    if (idx < 0 || idx + 1 >= list.length) return null;
    const next = list[idx + 1];
    if (next?.metadata?.kind !== 'series') return null;
    if (String((next.metadata as any).seriesId) !== String((src.metadata as any).seriesId)) return null;
    return progressFor(next, 0, 0);
  };

  const save = () => {
    const { src } = last.current;
    if (!src) return;
    const current = player.source.peek()?.id === src.id;
    const t = current ? player.currentTime.peek() : last.current.t;
    const d = current ? player.duration.peek() : last.current.d;
    const rec = progressFor(src, t, d);
    if (rec) history.saveProgress(rec, nextEpisodeFor(src));
    lastSaved.current = Date.now();
  };

  const start = async (isCancelled: () => boolean) => {
    if (!ws) return router.back();
    setLoading(true);
    try {
      if (ws.kind === 'live') {
        const list = ws.channels.map(liveSource);
        if (borrowedPlayer && borrowedPlayer.source.peek()?.id === list[ws.index]?.id) {
          borrowedPlayer.attachPlaylist(list, ws.index);
          if (borrowedPlayer.video.paused && !borrowedPlayer.error.peek()?.fatal) void borrowedPlayer.play();
        } else {
          if (ws.handoffDelayMs && ws.handoffDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, ws.handoffDelayMs));
            if (isCancelled()) return;
          }
          await player.loadPlaylist(list, ws.index);
        }
      } else if (ws.kind === 'vod') {
        const m = ws.movie;
        const streamId = String(m.stream_id);
        const saved = history.getProgress(history.makeContentId('vod', streamId));
        const nativeContainer = m.nativeContainer || (m.container_extension === 'mkv' && m.info?.video?.codec_name ? 'mkv' : undefined);
        const src = await vodSource(m.stream_url, {
          id: 'vod_' + streamId,
          title: m.name || m.title || t('common.movie'),
          subtitle: '',
          poster: api.normalizeImageUrl(m.stream_icon) || undefined,
          metadata: { kind: 'vod', streamId, ...(nativeContainer ? { nativeContainer } : {}) },
        });
        if (isCancelled()) return;
        await player.load(src, ws.startTime ?? (saved ? saved.currentTime : 0));
      } else {
        const info = ws.info || (await api.getSeriesInfo(ws.seriesId));
        if (isCancelled()) return;
        const cover = ws.cover || (info && info.info && info.info.cover) || api.getCachedCover(ws.seriesId);
        const list = seriesPlaylist(ws.seriesId, ws.seriesName, info, cover);
        if (!list.length) {
          toast(t('watch.noEpisodes'), { kind: 'error' });
          return router.back();
        }
        const idx = Math.max(0, list.findIndex((s) => (s.metadata as any).episodeId === String(ws.episodeId)));
        await player.loadPlaylist(list, idx, ws.startTime ?? list[idx].startTime);
      }
    } finally {
      if (!isCancelled()) setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    playback.active = true;
    void start(() => cancelled);

    const offs = [
      player.on('onVideoDataChange', (src) => {
        // Episode changed (next / auto-advance): keep the previous one's position.
        const prev = last.current.src;
        if (prev && src && prev.id !== src.id) save();
        last.current = { src, t: player.currentTime.peek(), d: player.duration.peek() };
        // Keep the new episode resumable even if the viewer leaves before playback starts.
        if (src?.metadata?.kind === 'series' && prev?.id !== src.id) save();
      }),
      player.on('onStateChange', (s) => {
        if (s === PlayerState.PAUSED) save();
        if (s === PlayerState.ENDED) {
          save();
          const src = player.source.peek();
          const meta = (src && src.metadata) || {};
          if ((meta as any).kind === 'series' && !player.hasNext()) toast(t('watch.lastEpisode'), { kind: 'info' });
        }
      }),
      player.on('onSeek', () => save()),
    ];

    // Flush watch progress when the TV app or browser tab is closed or hidden directly.
    const onUnload = () => save();
    const onVisibility = () => { if (document.hidden) save(); };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    document.addEventListener('visibilitychange', onVisibility);

    const timer = setInterval(() => {
      player.checkPlaybackRecovery();
      const src = player.source.peek();
      if (!src || src.live) return;
      const t = player.currentTime.peek();
      const d = player.duration.peek();
      if (t > 0) last.current = { src, t, d };
      if (player.state.peek() === PlayerState.PLAYING && Date.now() - lastSaved.current >= SAVE_EVERY) save();
    }, 1000);

    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      document.removeEventListener('visibilitychange', onVisibility);
      offs.forEach((off) => off());
      save();
      if (borrowedPlayer) {
        borrowedPlayer.video.style.objectFit = '';
      } else {
        player.destroy();
      }
      playback.active = false;
      setTimeout(() => api.refreshIfStale(), 2500);
    };
  }, []);

  // The server dropped what is playing (background refresh): leave the player.
  useWindowEvent(EVENTS.contentUpdated, async (e) => {
    if (!ws) return;
    const kinds: string[] = (e as CustomEvent).detail?.kinds || [];
    const src = player.source.peek();
    const meta = ((src && src.metadata) || {}) as Record<string, any>;
    let gone = false;
    if (ws.kind === 'live' && kinds.includes('live')) {
      const list = await api.getLiveStreams();
      gone = !list.some((c: any) => String(c.stream_id) === meta.streamId);
    } else if (ws.kind === 'vod' && kinds.includes('vod')) {
      const list = await api.getVodStreams();
      gone = !list.some((m: any) => String(m.stream_id) === meta.streamId);
    } else if (ws.kind === 'series' && kinds.includes('series')) {
      const info = await api.getSeriesInfo(ws.seriesId);
      const eps = info && info.episodes ? Object.values(info.episodes).reduce<any[]>((all, season) => all.concat(season), []) : [];
      gone = !!info && !eps.some((ep: any) => String(ep.id) === meta.episodeId);
    }
    if (gone) {
      toast(t('watch.gone'), { kind: 'error' });
      setTimeout(() => router.back(), 1800);
    }
  });

  const cycleAspect = () => {
    const next = (aspect + 1) % ASPECTS.length;
    player.video.style.objectFit = ASPECTS[next].fit;
    setAspect(next);
  };

  const kind = ws ? ws.kind : 'vod';
  return (
    <div className={['screen-watch', 'screen-watch--' + kind]}>
      <VideoPlayer
        player={player}
        unmountHiddenControls
        seekBurstStep={30}
        strings={playerStrings(kind)}
        // Series have their own labelled "Next episode" button, so the built-in previous/next ones are left out.
        controls={kind === 'series' ? { previous: false, next: false } : undefined}
        showStats
        onRetry={() => { void player.retryPlayback(); }}
        onBack={() => router.back()}
        metadata={
          <div className="osd-meta">
            {kind === 'live' ? <span className="osd-meta__tag osd-meta__tag--live">{t('watch.tag.live')}</span> : null}
            {kind === 'series' ? <span className="osd-meta__tag">{t('watch.tag.series')}</span> : null}
            {kind === 'vod' ? <span className="osd-meta__tag">{t('watch.tag.movie')}</span> : null}
            {kind !== 'vod' ? <PlaylistPosition player={player} /> : null}
            <Clock />
          </div>
        }
        extraControls={[
          kind === 'series' ? <AllEpisodesButton key="episodes" player={player} /> : null,
          kind === 'series' ? <NextEpisodeButton key="next" player={player} /> : null,
          kind === 'live' ? <GoLiveButton key="golive" player={player} /> : null,
          <Button key="aspect" icon="aspect" label={t(ASPECTS[aspect].label)} className="osd-aspect" focusId="watch-aspect" onClick={cycleAspect} />,
          <Button key="close" icon="close" label={t('common.close')} className="osd-close" focusId="watch-close" onClick={() => router.back()} />,
        ]}
      >
        {kind === 'series' ? <UpNextCard player={player} /> : null}
      </VideoPlayer>
      {loading && !source ? (
        <div className="watch-loading">
          <div className="kb-spinner" />
          <span>{kind === 'live' ? t('watch.openingStream') : t('watch.preparing')}</span>
        </div>
      ) : null}
    </div>
  );
}
