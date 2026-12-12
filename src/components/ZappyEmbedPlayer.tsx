import React, { useEffect, useState } from 'react';
import { RotateCw } from 'lucide-react';

interface ZappyEmbedPlayerProps {
  tmdbId: number;
}

export const ZappyEmbedPlayer: React.FC<ZappyEmbedPlayerProps> = ({ tmdbId }) => {
  const safeTmdbId =
    Number.isFinite(tmdbId) && tmdbId > 0 ? Math.floor(tmdbId) : 0;

  const [reloadKey, setReloadKey] = useState(0);
  const [isLoading, setIsLoading] = useState(true);

  const embedUrl =
    safeTmdbId > 0 ? `https://vidly.pro/movie/${safeTmdbId}` : '';

  useEffect(() => {
    if (!embedUrl) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    const timer = window.setTimeout(() => setIsLoading(false), 3500);
    return () => window.clearTimeout(timer);
  }, [embedUrl, reloadKey]);

  return (
    <div className="fixed inset-0 bg-[#050609] text-white overflow-hidden select-none group">
      {embedUrl ? (
        <>
          <iframe
            key={`${safeTmdbId}-${reloadKey}`}
            src={embedUrl}
            title={`Vidly Movie ${safeTmdbId}`}
            onLoad={() => setIsLoading(false)}
            allowFullScreen
            allow="autoplay; fullscreen; encrypted-media; picture-in-picture; accelerometer; gyroscope"
            referrerPolicy="origin"
            className="w-full h-full border-0 bg-black"
          />

          {isLoading && (
            <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#050609]/92">
              <div className="w-10 h-10 rounded-full border-2 border-[#FFB800]/25 border-t-[#FFB800] animate-spin" />
              <p className="mt-3 text-xs font-semibold text-white/85 tracking-wide">
                Loading Vidly player...
              </p>
            </div>
          )}

          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            title="Reload Vidly player"
            className="absolute top-3 right-3 z-30 opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity px-3 py-1.5 rounded-lg bg-black/75 hover:bg-black/90 border border-white/15 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer"
          >
            <RotateCw className="w-3.5 h-3.5" />
            <span>Reload</span>
          </button>
        </>
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center">
          <p className="text-sm font-bold text-white">Invalid Movie ID</p>
          <p className="text-xs text-[#A7A9B4] mt-1">
            Provide a valid TMDB movie ID to play on Vidly.
          </p>
        </div>
      )}
    </div>
  );
};
