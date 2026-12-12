import { h, Button, Image, VirtualList, focus, useEffect, useMemo, useRef, useState, useSignalValue, type RouteProps } from 'zapkit-tv';
import { Player, PlayerContext, PlayerSurface, PlayerState } from 'zapkit-tv/player';
import { api, EVENTS, type Category } from '../services/api';
import { liveSource, type LiveChannel } from '../services/media';
import { isLegacyTv } from '../services/device';
import { playerEngine } from '../services/player-engine';
import { RememberingPlayer } from '../services/remembering-player';
import { t } from '../i18n';
import { CategoryList, EmptyState, HintBar, Loading, ScreenHeader, useStartFocus, useWindowEvent, type CategoryItem } from '../components/ui';

const ALL = 'all';
const PREVIEW_DELAY = isLegacyTv ? 1200 : 650;
const CATEGORY_DEBOUNCE = isLegacyTv ? 320 : 220;
// Let single-connection Xtream servers close the preview socket before fullscreen opens.
const LIVE_HANDOFF_DELAY_MS = 350;

function PreviewState({ player }: { player: Player }) {
  const state = useSignalValue(player.state);
  const error = useSignalValue(player.error);
  if (error && error.fatal) return <div className="preview__state preview__state--error">{t('live.streamFailed')}</div>;
  if (state === PlayerState.BUFFERING || state === PlayerState.UNSTARTED) return <div className="preview__state"><div className="kb-spinner" /></div>;
  return null;
}

/** Real stream facts from the preview player (resolution appears once the video reports it). */
function useVideoSize(player: Player): string {
  const [size, setSize] = useState('');
  useEffect(() => {
    const v = player.video;
    const update = () => setSize(v.videoHeight ? v.videoHeight + 'p' : '');
    v.addEventListener('loadedmetadata', update);
    v.addEventListener('resize', update);
    v.addEventListener('emptied', update);
    update();
    return () => {
      v.removeEventListener('loadedmetadata', update);
      v.removeEventListener('resize', update);
      v.removeEventListener('emptied', update);
    };
  }, [player]);
  return size;
}

export function Live({ router, entry }: RouteProps) {
  const [cats, setCats] = useState<CategoryItem[]>([{ id: ALL, name: t('live.allChannels') }]);
  const [catId, setCatId] = useState(ALL);
  const [channels, setChannels] = useState<LiveChannel[] | null>(null);
  const [current, setCurrent] = useState<LiveChannel | null>(null);
  const preview = useMemo(() => new RememberingPlayer({
    engines: [playerEngine], autoAdvance: false, persistPrefs: true, gapJumping: false, preferNativeTimeUpdates: true,
  }), []);
  const previewScreen = useRef<HTMLDivElement>(null);
  const handedOff = useRef(false);
  const catTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSeq = useRef(0);
  const videoSize = useVideoSize(preview);
  const previewing = useRef<string | null>(null);
  const currentRef = useRef<LiveChannel | null>(null);
  currentRef.current = current;

  const loadCats = () =>
    api.getLiveCategories().then((list: Category[]) =>
      setCats([{ id: ALL, name: t('live.allChannels') }, ...list.map((c) => ({ id: String(c.category_id), name: c.category_name }))]),
    );

  const loadChannels = (id: string, keep = false) => {
    const seq = ++loadSeq.current;
    api.getLiveStreams(id).then((list) => {
      if (seq !== loadSeq.current) return;
      setChannels(list);
      if (!keep && list.length) setCurrent(list[0]);
    });
  };

  const reattachPreviewVideo = () => {
    const surface = previewScreen.current?.querySelector('.preview__surface');
    if (surface && preview.video.parentNode !== surface) surface.appendChild(preview.video);
  };

  const startPreview = (ch: LiveChannel | null) => {
    if (previewTimer.current) clearTimeout(previewTimer.current);
    if (!ch) return;
    previewTimer.current = setTimeout(() => {
      if (router.current !== entry) return;
      const id = String(ch.stream_id);
      if (previewing.current === id) return;
      reattachPreviewVideo();
      previewing.current = id;
      preview.load(liveSource(ch)).catch(() => {});
    }, PREVIEW_DELAY);
  };

  const stopPreview = () => {
    if (previewTimer.current) clearTimeout(previewTimer.current);
    previewing.current = null;
    preview.stop();
  };

  useStartFocus(router, entry, 'live-cat-' + ALL, cats.length);

  useEffect(() => {
    loadCats();
    loadChannels(ALL);
    // Keep the preview session alive when handed off to fullscreen Watch, and reclaim it on Back.
    const unsub = router.subscribe(() => {
      if (router.current === entry) {
        if (handedOff.current) {
          handedOff.current = false;
          reattachPreviewVideo();
          const active = preview.source.peek();
          const cur = currentRef.current;
          if (cur && active && active.id === 'live_' + cur.stream_id && !preview.error.peek()?.fatal) {
            previewing.current = String(cur.stream_id);
            if (preview.video.paused) void preview.play().catch(() => {});
            return;
          }
          previewing.current = null;
          preview.stop();
        }
        startPreview(currentRef.current);
      } else if (handedOff.current && router.current?.path === '/watch') {
        return;
      } else {
        handedOff.current = false;
        stopPreview();
      }
    });
    const recoveryTimer = setInterval(() => {
      if (router.current === entry) preview.checkPlaybackRecovery();
    }, 1000);
    return () => {
      unsub();
      clearInterval(recoveryTimer);
      if (catTimer.current) clearTimeout(catTimer.current);
      stopPreview();
      preview.destroy();
    };
  }, []);

  useEffect(() => startPreview(current), [current]);

  useWindowEvent(EVENTS.contentUpdated, (e) => {
    const kinds: string[] = (e as CustomEvent).detail?.kinds || [];
    if (!kinds.includes('live')) return;
    loadCats();
    loadChannels(catId, true);
  });

  const selectCategory = (c: CategoryItem) => {
    if (catTimer.current) clearTimeout(catTimer.current);
    catTimer.current = setTimeout(() => {
      if (c.id === catId) return;
      setCatId(c.id);
      loadChannels(c.id);
    }, CATEGORY_DEBOUNCE);
  };

  const watch = (ch: LiveChannel | null) => {
    if (!ch || !channels) return;
    const index = Math.max(0, channels.findIndex((c) => c.stream_id === ch.stream_id));
    const active = preview.source.peek();
    // Legacy Chromium TVs can stall or lose hardware planes when reparenting an active <video>.
    const canHandoff = !isLegacyTv && !!active && active.id === 'live_' + ch.stream_id && !preview.error.peek()?.fatal;
    if (canHandoff) {
      if (previewTimer.current) clearTimeout(previewTimer.current);
      handedOff.current = true;
      router.navigate('/watch', { state: { kind: 'live', channels, index, handoffPlayer: preview } });
      return;
    }
    const hadPreview = !!previewing.current;
    stopPreview();
    router.navigate('/watch', { state: { kind: 'live', channels, index, handoffDelayMs: hadPreview ? LIVE_HANDOFF_DELAY_MS : 0 } });
  };

  const channelNo = current && channels ? channels.findIndex((c) => c.stream_id === current.stream_id) + 1 : 0;
  const found = current && current.category_id != null ? cats.find((c) => c.id === String(current.category_id)) : null;
  const categoryName = found ? found.name : cats.find((c) => c.id === catId && c.id !== ALL)?.name || '-';

  return (
    <div className="screen-catalog screen-live">
      <ScreenHeader title={t('home.live.title')} count={channels ? t('live.count', { n: channels.length }) : t('live.loadingChannels')} />
      <CategoryList
        title={t('common.categories')}
        items={cats}
        selectedId={catId}
        focusPrefix="live-cat"
        height={740}
        onFocusItem={selectCategory}
        onSelect={() => focus.focusFirst(document.querySelector('.screen-live .channel-list'))}
        onRight={() => focus.focusFirst(document.querySelector('.screen-live .channel-list'))}
      />
      <section className="channels">
        <div className="sidebar__title">{t('live.channels')}</div>
        {!channels ? (
          <Loading text={t('live.loadingChannels')} />
        ) : channels.length === 0 ? (
          <EmptyState icon="tv" title={t('live.empty.title')} text={t('live.empty.text')} />
        ) : (
          <VirtualList
            key={'ch-' + catId}
            className="channel-list"
            items={channels}
            itemSize={88}
            gap={8}
            viewportSize={740}
            overscan={isLegacyTv ? 1 : 2}
            focusPrefix="channel"
            keyOf={(c) => String(c.stream_id)}
            onFocusIndex={(i) => setCurrent(channels[i])}
            onSelect={watch}
            renderItem={(c, i) => (
              <div className={['channel', { 'channel--active': current && current.stream_id === c.stream_id }]}>
                <span className="channel__num">{c.num || i + 1}</span>
                <div className="channel__logo">
                  <Image src={api.logoUrl(c.stream_icon) || null} className="channel__logo-img" fallback={<span className="channel__logo-fb">TV</span>} />
                </div>
                <div className="channel__body">
                  <div className="channel__name">{c.name || t('live.unknownChannel')}</div>
                  <div className="channel__epg">{c.epg_title || t('live.liveBroadcast')}</div>
                </div>
              </div>
            )}
          />
        )}
      </section>
      <aside className="preview">
        <div ref={previewScreen} className="preview__screen">
          <PlayerContext.Provider value={preview}>
            <PlayerSurface className="preview__surface" />
          </PlayerContext.Provider>
          {current ? <PreviewState player={preview} /> : <div className="preview__state">{t('live.pickChannel')}</div>}
          <span className="preview__badge">
            <i /> {t('live.badge')}
          </span>
          {videoSize ? <span className="preview__quality">{videoSize}</span> : null}
        </div>
        <div className="preview__info">
          <div className="preview__title">{current ? current.name : t('live.pickChannel')}</div>
          <div className="preview__epg">{current ? current.epg_title || t('live.liveStream') : t('live.pickFromList')}</div>
          <dl className="preview__facts">
            <div>
              <dt>{t('live.fact.number')}</dt>
              <dd>{current ? current.num || channelNo : '-'}</dd>
            </div>
            <div>
              <dt>{t('live.fact.category')}</dt>
              <dd>{categoryName}</dd>
            </div>
            <div>
              <dt>{t('live.fact.resolution')}</dt>
              <dd>{videoSize || '-'}</dd>
            </div>
            <div>
              <dt>{t('live.fact.stream')}</dt>
              <dd>{t('live.fact.streamValue')}</dd>
            </div>
          </dl>
          <Button icon="play" label={t('live.watchFullscreen')} focusId="live-fullscreen" disabled={!current} onClick={() => watch(current)} />
        </div>
      </aside>
      <HintBar hints={[['◀ ▶', t('live.hint.lists')], ['▲ ▼', t('live.hint.browse')], [t('key.ok'), t('live.hint.watch')], [t('key.back'), t('hint.home')]]} />
    </div>
  );
}
