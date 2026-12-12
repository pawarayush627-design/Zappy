interface NetlifyEvent {
  httpMethod: string;
  body: string | null;
  headers: Record<string, string | undefined>;
}

interface NetlifyResponse {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-email',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
};

const VALID_APP_GENRES = [
  'Action',
  'Adventure',
  'Animation',
  'Comedy',
  'Crime',
  'Documentary',
  'Drama',
  'Family',
  'Fantasy',
  'Horror',
  'Romance',
  'Sci-Fi',
  'Thriller',
] as const;

function mapExternalGenres(rawGenres: unknown): string[] {
  if (!Array.isArray(rawGenres)) return ['Drama'];
  const mapped: string[] = [];
  for (const g of rawGenres) {
    const label = String(
      typeof g === 'string' ? g : (g as { name?: string })?.name || ''
    )
      .trim()
      .toLowerCase();
    if (!label) continue;
    let normalized = '';
    if (label.includes('science') || label.includes('sci-fi') || label === 'scifi') {
      normalized = 'Sci-Fi';
    } else if (label.includes('action')) normalized = 'Action';
    else if (label.includes('adventure') || label.includes('war') || label.includes('western')) {
      normalized = 'Adventure';
    } else if (label.includes('animat')) normalized = 'Animation';
    else if (label.includes('comed')) normalized = 'Comedy';
    else if (label.includes('crime')) normalized = 'Crime';
    else if (label.includes('document')) normalized = 'Documentary';
    else if (label.includes('family')) normalized = 'Family';
    else if (label.includes('fantas')) normalized = 'Fantasy';
    else if (label.includes('horror')) normalized = 'Horror';
    else if (label.includes('roman')) normalized = 'Romance';
    else if (label.includes('thrill') || label.includes('myster')) normalized = 'Thriller';
    else if (label.includes('drama') || label.includes('histor') || label.includes('music')) {
      normalized = 'Drama';
    }
    if (
      normalized &&
      (VALID_APP_GENRES as readonly string[]).includes(normalized) &&
      !mapped.includes(normalized)
    ) {
      mapped.push(normalized);
    }
  }
  return mapped.length > 0 ? mapped.slice(0, 5) : ['Drama'];
}

function mapAgeCertification(
  rawCert: string | undefined | null
): 'G' | 'PG' | 'PG-13' | 'TV-PG' | 'TV-14' {
  const c = (rawCert || '').toUpperCase().trim();
  if (c === 'G' || c === 'U' || c === 'TV-G' || c === 'TV-Y') return 'G';
  if (c === 'PG' || c === 'UA' || c === 'U/A 7+') return 'PG';
  if (c === 'TV-PG' || c === 'U/A 13+') return 'TV-PG';
  return 'PG-13';
}

function parseReleaseYear(raw: unknown): number {
  const match = String(raw ?? '').match(/\b(19\d{2}|20\d{2})\b/);
  const yr = match ? Number(match[1]) : 2024;
  return yr >= 1900 && yr <= 2100 ? yr : 2024;
}

function parseRuntimeToMinutes(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(1000, Math.max(1, Math.round(raw)));
  }
  const str = String(raw ?? '').trim();
  const hm = str.match(/(\d+)\s*h\s*(\d+)?\s*m?/i);
  if (hm) {
    const mins = Number(hm[1]) * 60 + (Number(hm[2]) || 0);
    if (mins > 0) return Math.min(1000, mins);
  }
  const minMatch = str.match(/(\d+)\s*(?:min|m\b)/i) || str.match(/^(\d{2,3})$/);
  if (minMatch) {
    const mins = Number(minMatch[1]);
    if (mins > 0) return Math.min(1000, mins);
  }
  return 120;
}

function createPersonAvatarSvgDataUri(
  name: string,
  role: 'DIRECTOR' | 'ACTOR'
): string {
  const parts = name.trim().split(/\s+/);
  const initials =
    parts.length >= 2
      ? `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase()
      : (name.slice(0, 2) || 'ZP').toUpperCase();
  const bg1 = role === 'DIRECTOR' ? '#2E1C44' : '#1E1830';
  const bg2 = role === 'DIRECTOR' ? '#161122' : '#120E1C';
  const accent = role === 'DIRECTOR' ? '#FF8A3D' : '#B892FF';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 240" width="200" height="240">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs>
    <rect width="200" height="240" rx="24" fill="url(#g)"/>
    <circle cx="100" cy="88" r="38" fill="${accent}" fill-opacity="0.18" stroke="${accent}" stroke-width="2"/>
    <path d="M44 206 C44 162 156 162 156 206" fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-width="2"/>
    <text x="100" y="98" text-anchor="middle" fill="#FFFFFF" font-family="system-ui, sans-serif" font-weight="700" font-size="26">${initials}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

interface ResolvedTmdbMovie {
  source: string;
  title: string;
  releaseYear: number;
  synopsis: string;
  tagline: string;
  durationMinutes: number;
  maturityRating: 'G' | 'PG' | 'PG-13' | 'TV-PG' | 'TV-14';
  genres: string[];
  imdbId?: string;
  popularScore: number;
  posterUrl?: string;
  backdropUrl?: string;
  extraBackdrops: string[];
  directorOrCreator: string;
  cast: string[];
  credits: Array<{
    name: string;
    role: 'DIRECTOR' | 'ACTOR';
    characterName: string;
    imageUrl: string;
  }>;
}

async function fetchFromOfficialTmdb(tmdbId: number): Promise<ResolvedTmdbMovie | null> {
  const tmdbReadToken = (process.env.TMDB_READ_ACCESS_TOKEN || '').trim();
  const tmdbApiKey = (process.env.TMDB_API_KEY || '').trim();
  if (!tmdbReadToken && !tmdbApiKey) return null;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const url = tmdbReadToken
      ? `https://api.themoviedb.org/3/movie/${tmdbId}?append_to_response=credits,external_ids,release_dates`
      : `https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${encodeURIComponent(
          tmdbApiKey
        )}&append_to_response=credits,external_ids,release_dates`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (tmdbReadToken) headers.Authorization = `Bearer ${tmdbReadToken}`;

    const res = await fetch(url, { signal: controller.signal, headers });
    clearTimeout(timeoutId);
    if (!res.ok) return null;
    const d = (await res.json()) as any;
    if (!d?.title) return null;

    const crew = Array.isArray(d.credits?.crew) ? d.credits.crew : [];
    const castList = Array.isArray(d.credits?.cast) ? d.credits.cast : [];
    const directors = crew.filter((c: any) => c?.job === 'Director' && c?.name).slice(0, 3);
    const actors = castList.filter((a: any) => a?.name).slice(0, 10);
    const score = Number(d.vote_average) || 7.8;
    const posterUrl = d.poster_path
      ? `https://image.tmdb.org/t/p/w780${d.poster_path}`
      : undefined;
    const backdropUrl = d.backdrop_path
      ? `https://image.tmdb.org/t/p/original${d.backdrop_path}`
      : posterUrl;

    return {
      source: 'tmdb_official_api',
      title: String(d.title).trim(),
      releaseYear: parseReleaseYear(d.release_date),
      synopsis: String(d.overview || '').trim(),
      tagline: String(d.tagline || '').trim(),
      durationMinutes: parseRuntimeToMinutes(d.runtime),
      maturityRating: mapAgeCertification('PG-13'),
      genres: mapExternalGenres(d.genres),
      imdbId:
        typeof d.imdb_id === 'string' && d.imdb_id.startsWith('tt')
          ? d.imdb_id
          : typeof d.external_ids?.imdb_id === 'string' &&
            d.external_ids.imdb_id.startsWith('tt')
          ? d.external_ids.imdb_id
          : undefined,
      popularScore: Math.min(99, Math.max(60, Math.round(score * 10))),
      posterUrl,
      backdropUrl,
      extraBackdrops: backdropUrl ? [backdropUrl] : [],
      directorOrCreator:
        directors.length > 0
          ? directors.map((x: any) => String(x.name).trim()).join(', ')
          : 'Featured Creator',
      cast:
        actors.length > 0
          ? actors.map((x: any) => String(x.name).trim())
          : ['Featured Cast'],
      credits: [
        ...directors.map((x: any) => ({
          name: String(x.name).trim(),
          role: 'DIRECTOR' as const,
          characterName: 'Director',
          imageUrl: x.profile_path
            ? `https://image.tmdb.org/t/p/w300${x.profile_path}`
            : createPersonAvatarSvgDataUri(String(x.name).trim(), 'DIRECTOR'),
        })),
        ...actors.map((x: any) => ({
          name: String(x.name).trim(),
          role: 'ACTOR' as const,
          characterName: String(x.character || 'Cast').trim(),
          imageUrl: x.profile_path
            ? `https://image.tmdb.org/t/p/w300${x.profile_path}`
            : createPersonAvatarSvgDataUri(String(x.name).trim(), 'ACTOR'),
        })),
      ],
    };
  } catch {
    return null;
  }
}

async function fetchFromPublicTmdbMeta(tmdbId: number): Promise<ResolvedTmdbMovie | null> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(
      `https://94c8cb9f702d-tmdb-addon.baby-beamup.club/meta/movie/tmdb:${tmdbId}.json`,
      { signal: controller.signal, headers: { Accept: 'application/json' } }
    );
    clearTimeout(timeoutId);
    if (!res.ok) return null;
    const data = (await res.json()) as { meta?: Record<string, any> };
    const meta = data?.meta;
    if (!meta || typeof meta.name !== 'string' || !meta.name.trim()) return null;

    const directors: string[] = Array.isArray(meta.director)
      ? meta.director.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    const actors: string[] = Array.isArray(meta.cast)
      ? meta.cast.map((x: unknown) => String(x || '').trim()).filter(Boolean).slice(0, 10)
      : [];
    const score = Number(meta.imdbRating) || 8.0;
    const posterUrl =
      typeof meta.poster === 'string' && meta.poster.startsWith('http')
        ? meta.poster
        : undefined;
    const backdropUrl =
      typeof meta.background === 'string' && meta.background.startsWith('http')
        ? meta.background
        : posterUrl;
    const releaseYear = parseReleaseYear(meta.year || meta.released || meta.releaseInfo);
    const imdbId =
      typeof meta.imdb_id === 'string' && /^tt\d+$/i.test(meta.imdb_id)
        ? meta.imdb_id
        : undefined;

    return {
      source: 'tmdb_public_meta',
      title: meta.name.trim(),
      releaseYear,
      synopsis: String(meta.description || '').trim(),
      tagline: [
        meta.imdbRating ? `IMDb ${Number(meta.imdbRating).toFixed(1)}` : null,
        String(releaseYear),
        directors[0] ? `Directed by ${directors[0]}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      durationMinutes: parseRuntimeToMinutes(meta.runtime),
      maturityRating: mapAgeCertification(
        typeof meta.ageRating === 'string' ? meta.ageRating : undefined
      ),
      genres: mapExternalGenres(meta.genres || meta.genre),
      imdbId,
      popularScore: Math.min(99, Math.max(60, Math.round(score * 10))),
      posterUrl,
      backdropUrl,
      extraBackdrops: backdropUrl ? [backdropUrl] : [],
      directorOrCreator: directors.length > 0 ? directors.join(', ') : 'Featured Creator',
      cast: actors.length > 0 ? actors : ['Featured Cast'],
      credits: [
        ...directors.slice(0, 3).map((name) => ({
          name,
          role: 'DIRECTOR' as const,
          characterName: 'Director',
          imageUrl: createPersonAvatarSvgDataUri(name, 'DIRECTOR'),
        })),
        ...actors.slice(0, 10).map((name) => ({
          name,
          role: 'ACTOR' as const,
          characterName: 'Cast',
          imageUrl: createPersonAvatarSvgDataUri(name, 'ACTOR'),
        })),
      ],
    };
  } catch {
    return null;
  }
}

async function fetchFromWikidataCinemeta(tmdbId: number): Promise<ResolvedTmdbMovie | null> {
  try {
    const sparql = `SELECT (SAMPLE(?labelEn) AS ?tEn) (SAMPLE(?labelMul) AS ?tMul) (SAMPLE(?imdb) AS ?imdbId) (MIN(YEAR(?pub)) AS ?yr) WHERE { ?item wdt:P4947 "${tmdbId}". OPTIONAL { ?item rdfs:label ?labelEn . FILTER(LANG(?labelEn) = "en") } OPTIONAL { ?item rdfs:label ?labelMul . FILTER(LANG(?labelMul) = "mul") } OPTIONAL { ?item wdt:P345 ?imdb. } OPTIONAL { ?item wdt:P577 ?pub. } }`;
    const wdController = new AbortController();
    const wdTimeout = setTimeout(() => wdController.abort(), 5500);
    const wdRes = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        signal: wdController.signal,
        headers: {
          'User-Agent': 'ZappyFunCatalog/1.0 (https://zappyfun.app)',
          Accept: 'application/sparql-results+json',
        },
      }
    );
    clearTimeout(wdTimeout);
    if (!wdRes.ok) return null;

    const wdJson = (await wdRes.json()) as any;
    const row = wdJson?.results?.bindings?.[0];
    const rawLabel = String(row?.tEn?.value || row?.tMul?.value || '').trim();
    const imdbId =
      typeof row?.imdbId?.value === 'string' && /^tt\d+$/i.test(row.imdbId.value)
        ? row.imdbId.value
        : undefined;
    const wdYear = parseReleaseYear(row?.yr?.value);

    let cmMeta: Record<string, any> | null = null;
    if (imdbId) {
      try {
        const cmController = new AbortController();
        const cmTimeout = setTimeout(() => cmController.abort(), 4500);
        const cmRes = await fetch(
          `https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`,
          { signal: cmController.signal }
        );
        clearTimeout(cmTimeout);
        if (cmRes.ok) {
          const cmJson = (await cmRes.json()) as { meta?: Record<string, any> };
          cmMeta = cmJson?.meta || null;
        }
      } catch {
        // Keep Wikidata label if Cinemeta fails
      }
    }

    const resolvedTitle =
      (typeof cmMeta?.name === 'string' && cmMeta.name.trim()) ||
      (rawLabel && !/^Q\d+$/.test(rawLabel) ? rawLabel : '');
    if (!resolvedTitle) return null;

    const directors: string[] = Array.isArray(cmMeta?.director)
      ? cmMeta.director.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    const actors: string[] = Array.isArray(cmMeta?.cast)
      ? cmMeta.cast.map((x: unknown) => String(x || '').trim()).filter(Boolean).slice(0, 10)
      : [];
    const score = Number(cmMeta?.imdbRating) || 8.0;
    const releaseYear = parseReleaseYear(cmMeta?.year || wdYear);
    const posterUrl =
      typeof cmMeta?.poster === 'string' && cmMeta.poster.startsWith('http')
        ? cmMeta.poster
        : undefined;
    const backdropUrl =
      typeof cmMeta?.background === 'string' && cmMeta.background.startsWith('http')
        ? cmMeta.background
        : posterUrl;

    return {
      source: cmMeta ? 'wikidata_cinemeta' : 'wikidata_sparql',
      title: resolvedTitle,
      releaseYear,
      synopsis: String(cmMeta?.description || '').trim(),
      tagline: [
        cmMeta?.imdbRating ? `IMDb ${Number(cmMeta.imdbRating).toFixed(1)}` : null,
        String(releaseYear),
        directors[0] ? `Directed by ${directors[0]}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      durationMinutes: parseRuntimeToMinutes(cmMeta?.runtime),
      maturityRating: 'PG-13',
      genres: mapExternalGenres(cmMeta?.genres),
      imdbId,
      popularScore: Math.min(99, Math.max(60, Math.round(score * 10))),
      posterUrl,
      backdropUrl,
      extraBackdrops: backdropUrl ? [backdropUrl] : [],
      directorOrCreator: directors.length > 0 ? directors.join(', ') : 'Featured Creator',
      cast: actors.length > 0 ? actors : ['Featured Cast'],
      credits: [
        ...directors.slice(0, 3).map((name) => ({
          name,
          role: 'DIRECTOR' as const,
          characterName: 'Director',
          imageUrl: createPersonAvatarSvgDataUri(name, 'DIRECTOR'),
        })),
        ...actors.slice(0, 10).map((name) => ({
          name,
          role: 'ACTOR' as const,
          characterName: 'Cast',
          imageUrl: createPersonAvatarSvgDataUri(name, 'ACTOR'),
        })),
      ],
    };
  } catch {
    return null;
  }
}

export const handler = async (event: NetlifyEvent): Promise<NetlifyResponse> => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  try {
    const body = JSON.parse(event.body || '{}') as { tmdbId?: number | string };
    const cleanDigits = String(body.tmdbId ?? '')
      .trim()
      .replace(/^tmdb:/i, '');

    if (!/^\d{1,8}$/.test(cleanDigits)) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: 'Please enter a valid numeric TMDB Movie ID (for example: 157336).',
        }),
      };
    }

    const tmdbId = Number(cleanDigits);
    if (!Number.isInteger(tmdbId) || tmdbId < 1 || tmdbId > 99_999_999) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'TMDB Movie ID must be a positive number.' }),
      };
    }

    let resolved = await fetchFromOfficialTmdb(tmdbId);
    if (!resolved) {
      const [publicMeta, wikiMeta] = await Promise.all([
        fetchFromPublicTmdbMeta(tmdbId),
        fetchFromWikidataCinemeta(tmdbId),
      ]);
      resolved = publicMeta || wikiMeta;
    }

    if (!resolved) {
      return {
        statusCode: 404,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: `TMDB movie #${tmdbId} was not found. Double-check the ID and try again.`,
        }),
      };
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        source: resolved.source,
        title: resolved.title,
        releaseYear: resolved.releaseYear,
        synopsis:
          resolved.synopsis ||
          `Stream ${resolved.title} (${resolved.releaseYear}) in 4K UHD on ZappyFun.`,
        tagline:
          resolved.tagline || `Watch ${resolved.title} (${resolved.releaseYear})`,
        durationMinutes: resolved.durationMinutes,
        maturityRating: resolved.maturityRating,
        genres: resolved.genres,
        mediaType: 'movie',
        tmdbId,
        imdbId: resolved.imdbId,
        popularScore: resolved.popularScore,
        seasonsCount: 0,
        episodesCount: 0,
        seasons: [],
        posterUrl: resolved.posterUrl,
        backdropUrl: resolved.backdropUrl,
        extraBackdrops: resolved.extraBackdrops,
        directorOrCreator: resolved.directorOrCreator,
        cast: resolved.cast,
        credits: resolved.credits,
        dubbedTracks: [],
        justWatchUrl: '',
      }),
    };
  } catch {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        error: 'Failed to resolve metadata for this TMDB ID.',
      }),
    };
  }
};
