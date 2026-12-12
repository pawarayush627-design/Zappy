import React, { useState, useEffect, useMemo } from 'react';
import { MediaItem, DubbedAudioTrack } from '../types/media';

interface VideoPlayerProps {
  item: MediaItem;
  autoPlay?: boolean;
  selectedTrackIndex?: number;
  reloadKey?: number;
  isCompleted?: boolean;
  hasProgress?: boolean;
  isAdmin?: boolean;
  onOpenAdminStudio?: (item: MediaItem) => void;
  onClose?: () => void;
  onMarkWatched?: () => void;
  onWatchComplete?: () => void;
  onPlaybackProgress?: (progressPercent: number, remainingMinutes: number) => void;
  onWatchProgress?: (
    season: number,
    episode: number,
    progressPercent: number,
    remainingMinutes: number
  ) => void;
}

export interface StreamTrackOption {
  id: string;
  label: string;
  shortLabel: string;
  quality: string;
  buildUrl: (tmdbId: number) => string;
}

export const STREAM_TRACKS: StreamTrackOption[] = [
  {
    id: 'vidly',
    label: 'Vidly',
    shortLabel: 'Vidly',
    quality: '4K UHD',
    buildUrl: (tmdbId) => `https://vidly.pro/movie/${tmdbId}`,
  },
];

export function extractValidTmdbId(item: MediaItem): number {
  const numMatch = (item.cinesrcEmbedUrl || '').match(
    /\/movie\/(\d+)(?:[/?#]|$)/i
  );
  if (numMatch && Number(numMatch[1]) > 0) {
    return Number(numMatch[1]);
  }
  const direct = Number(item.tmdbId);
  if (Number.isFinite(direct) && direct > 0) {
    return Math.floor(direct);
  }
  const idMatch = String(item.id || '').match(/(\d{2,9})/);
  if (idMatch && Number(idMatch[1]) > 0) {
    return Number(idMatch[1]);
  }
  return 0;
}

export function buildDefaultDubbedTracksForItem(
  item: MediaItem
): DubbedAudioTrack[] {
  const tmdb = extractValidTmdbId(item);
  if (!tmdb) return [];
  const vidlyUrl = `https://vidly.pro/movie/${tmdb}`;
  return [
    {
      langCode: 'en',
      langName: 'Original / Multi-Audio',
      nativeLabel: 'Vidly',
      qualityBadge: '4K UHD',
      sourceProvider: 'Vidly',
      streamUrl: vidlyUrl,
      backupUrls: [],
      verifiedOnWeb: true,
    },
  ];
}

export function buildVidlyEmbedUrl(item: MediaItem, _trackIndex = 0): string {
  const tmdb = extractValidTmdbId(item);
  if (!tmdb) return '';
  return `https://vidly.pro/movie/${tmdb}`;
}

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  item,
  reloadKey = 0,
  onWatchComplete,
  onPlaybackProgress,
  onWatchProgress,
}) => {
  const [iframeLoaded, setIframeLoaded] = useState(false);

  const tmdbId = useMemo(() => extractValidTmdbId(item), [item]);
  const embedUrl = useMemo(
    () => (tmdbId > 0 ? `https://vidly.pro/movie/${tmdbId}` : ''),
    [tmdbId]
  );

  const combinedReloadKey = `${tmdbId}-${reloadKey}`;

  // Brief pre-connect veil only until iframe document connects (never throttles iframe with opacity-0)
  useEffect(() => {
    if (!embedUrl) {
      setIframeLoaded(true);
      return;
    }

    setIframeLoaded(false);
    const safetyTimer = window.setTimeout(() => {
      setIframeLoaded(true);
    }, 1800);

    return () => window.clearTimeout(safetyTimer);
  }, [embedUrl, combinedReloadKey]);

  useEffect(() => {
    if (!embedUrl) return;
    const totalMinutes =
      item.durationMinutes && item.durationMinutes > 0
        ? item.durationMinutes
        : 120;
    let elapsedSeconds = 0;
    let completedFired = false;

    const interval = window.setInterval(() => {
      elapsedSeconds += 15;
      const pct = Math.min(
        98,
        Math.max(1, Math.round((elapsedSeconds / (totalMinutes * 60)) * 100))
      );
      const remMins = Math.max(
        1,
        Math.round(totalMinutes - elapsedSeconds / 60)
      );
      onPlaybackProgress?.(pct, remMins);
      onWatchProgress?.(1, 1, pct, remMins);

      if (!completedFired && pct >= 90) {
        completedFired = true;
        onWatchComplete?.();
      }
    }, 15000);

    return () => window.clearInterval(interval);
  }, [
    embedUrl,
    item.durationMinutes,
    onPlaybackProgress,
    onWatchProgress,
    onWatchComplete,
  ]);

  return (
    <div className="relative w-full aspect-video max-h-[76vh] bg-[#050609] overflow-hidden rounded-none">
      {embedUrl ? (
        <>
          {/* Layer 0: Movie backdrop & subtle loader behind the transparent iframe (visible while Vidly resolves stream) */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-0 flex flex-col items-center justify-center bg-[#050609]"
          >
            {item.backdropUrl && (
              <img
                src={item.backdropUrl}
                alt=""
                referrerPolicy="no-referrer"
                className="absolute inset-0 w-full h-full object-cover opacity-35"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-[#050609] via-[#050609]/60 to-[#050609]/75" />
            <div className="relative z-10 flex flex-col items-center gap-3 px-6 text-center">
              <div className="w-10 h-10 rounded-full border-2 border-[#FFB800]/25 border-t-[#FFB800] animate-spin" />
              <p className="text-xs sm:text-sm font-semibold text-white/90 tracking-wide">
                Loading {item.title}...
              </p>
            </div>
          </div>

          {/* Layer 1: Always-active eager transparent Vidly iframe */}
          <iframe
            key={combinedReloadKey}
            src={embedUrl}
            title={item.title}
            loading="eager"
            onLoad={() => setIframeLoaded(true)}
            allowFullScreen
            allow="autoplay; fullscreen; encrypted-media; picture-in-picture; accelerometer; gyroscope"
            className="vidly-iframe absolute inset-0 z-10 w-full h-full border-0"
          />

          {/* Layer 2: Short non-blocking pre-connect cover to hide any sub-second initial white navigation flash */}
          <div
            aria-hidden={iframeLoaded}
            className={`pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#050609] transition-opacity duration-300 ${
              iframeLoaded ? 'opacity-0' : 'opacity-100'
            }`}
          >
            {item.backdropUrl && (
              <img
                src={item.backdropUrl}
                alt=""
                referrerPolicy="no-referrer"
                className="absolute inset-0 w-full h-full object-cover opacity-35"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-[#050609] via-[#050609]/60 to-[#050609]/75" />
            <div className="relative z-10 flex flex-col items-center gap-3 px-6 text-center">
              <div className="w-10 h-10 rounded-full border-2 border-[#FFB800]/25 border-t-[#FFB800] animate-spin" />
              <p className="text-xs sm:text-sm font-semibold text-white/90 tracking-wide">
                Loading {item.title}...
              </p>
            </div>
          </div>
        </>
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-[#0B0C11]">
          <p className="text-sm font-bold text-white">Stream Unavailable</p>
          <p className="text-xs text-[#A7A9B4] mt-1 max-w-md">
            This title does not have a valid TMDB ID linked for Vidly playback.
          </p>
        </div>
      )}
    </div>
  );
};
