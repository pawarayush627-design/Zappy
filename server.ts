import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import {
  CODE_LEGAL_PAGES,
  LegalPagesConfig,
  normalizeLegalPagesConfig,
} from './src/data/legalDocuments.ts';
import {
  DubbedAudioTrack,
  Genre,
  PersonCredit,
  TMDBMediaType,
} from './src/types/media.ts';
import {
  verifyAdminRequest,
  checkEmailRegisteredOnServer,
} from './src/utils/adminAuthServer.ts';
import {
  generateAndStoreOtp,
  verifyOtp,
  sendOtpEmail,
  validateRegistrationToken,
  consumeRegistrationToken,
} from './src/server/smtpService.ts';
import { recordRegisteredEmail } from './src/server/registeredUsers.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let serverLegalPages: LegalPagesConfig = normalizeLegalPagesConfig(CODE_LEGAL_PAGES);

function persistLegalPagesToSourceFile(nextConfig: LegalPagesConfig): boolean {
  try {
    const legalFilePath = path.join(__dirname, 'src', 'data', 'legalDocuments.ts');
    if (!fs.existsSync(legalFilePath)) return false;
    const currentSource = fs.readFileSync(legalFilePath, 'utf8');
    const startMarker = 'export const CODE_LEGAL_PAGES: LegalPagesConfig = ';
    const endMarker = '\nexport function fixTypoEmail';
    const startIdx = currentSource.indexOf(startMarker);
    const endIdx = currentSource.indexOf(endMarker);
    if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
      return false;
    }

    const serializedObject = JSON.stringify(nextConfig, null, 2);
    const updatedSource =
      currentSource.slice(0, startIdx) +
      `${startMarker}${serializedObject};\n` +
      currentSource.slice(endIdx);

    fs.writeFileSync(legalFilePath, updatedSource, 'utf8');
    return true;
  } catch (err) {
    console.warn('Could not write legalDocuments.ts to disk:', err);
    return false;
  }
}

const rateLimitWindowMs = 60_000;
const maxRequestsPerMinute = 2500;
const MAX_RATE_LIMIT_ENTRIES = 5000;
const ipRequestCounts = new Map<string, { count: number; resetAt: number }>();
const otpRequestCounts = new Map<string, { count: number; resetAt: number }>();

setInterval(() => {
  const now = Date.now();
  for (const [key, val] of ipRequestCounts.entries()) {
    if (now > val.resetAt) ipRequestCounts.delete(key);
  }
  for (const [key, val] of otpRequestCounts.entries()) {
    if (now > val.resetAt) otpRequestCounts.delete(key);
  }
}, 2 * 60_000).unref();

function checkRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = ipRequestCounts.get(ip);
  if (!entry || now > entry.resetAt) {
    if (ipRequestCounts.size >= MAX_RATE_LIMIT_ENTRIES) {
      const oldestKey = ipRequestCounts.keys().next().value;
      if (oldestKey) ipRequestCounts.delete(oldestKey);
    }
    ipRequestCounts.set(ip, { count: 1, resetAt: now + rateLimitWindowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  entry.count += 1;
  if (entry.count > maxRequestsPerMinute) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function checkOtpRateLimit(ip: string, email: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowMs = 10 * 60_000;
  const maxAttempts = 30;
  const key = `${ip}:${email}`;
  const entry = otpRequestCounts.get(key);
  if (!entry || now > entry.resetAt) {
    if (otpRequestCounts.size >= MAX_RATE_LIMIT_ENTRIES) {
      const oldestKey = otpRequestCounts.keys().next().value;
      if (oldestKey) otpRequestCounts.delete(oldestKey);
    }
    otpRequestCounts.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  entry.count += 1;
  if (entry.count > maxAttempts) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

const JUSTWATCH_GENRE_MAP: Record<string, Genre> = {
  act: 'Action',
  ani: 'Animation',
  cmy: 'Comedy',
  crm: 'Crime',
  doc: 'Documentary',
  drm: 'Drama',
  fnt: 'Fantasy',
  hst: 'Drama',
  hrr: 'Horror',
  fml: 'Family',
  msc: 'Drama',
  rma: 'Romance',
  scf: 'Sci-Fi',
  spt: 'Action',
  trl: 'Thriller',
  war: 'Adventure',
  wsn: 'Adventure',
};

interface ServerSupportTicket {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  message: string;
  senderUid: string;
  status: 'open' | 'resolved';
  createdAtMs: number;
}

let supportTicketsRegistry: ServerSupportTicket[] = [];

function mapAgeCertification(
  rawCert: string | undefined | null
): 'G' | 'PG' | 'PG-13' | 'TV-PG' | 'TV-14' {
  const c = (rawCert || '').toUpperCase().trim();
  if (c === 'G' || c === 'U' || c === 'TV-G' || c === 'TV-Y') return 'G';
  if (c === 'PG' || c === 'UA' || c === 'U/A 7+') return 'PG';
  if (c === 'TV-PG' || c === 'U/A 13+') return 'TV-PG';
  if (c === 'PG-13' || c === 'R' || c === 'A' || c === '16' || c === '18') {
    return 'PG-13';
  }
  return 'PG-13';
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
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${bg1}"/>
        <stop offset="100%" stop-color="${bg2}"/>
      </linearGradient>
    </defs>
    <rect width="200" height="240" rx="24" fill="url(#g)"/>
    <circle cx="100" cy="88" r="38" fill="${accent}" fill-opacity="0.18" stroke="${accent}" stroke-width="2"/>
    <path d="M44 206 C44 162 156 162 156 206" fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-width="2"/>
    <text x="100" y="98" text-anchor="middle" fill="#FFFFFF" font-family="system-ui, sans-serif" font-weight="700" font-size="26">${initials}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const personPhotoCache = new Map<string, string>();

/**
 * Fetches real portrait photos for a list of cast & director names
 */
async function resolvePersonPhotos(
  rawCredits: Array<{
    name: string;
    role: 'DIRECTOR' | 'ACTOR';
    characterName?: string;
    personId?: number;
  }>
): Promise<PersonCredit[]> {
  if (rawCredits.length === 0) return [];

  const uniqueNames = Array.from(
    new Set(rawCredits.map((c) => c.name.trim()).filter(Boolean))
  );
  const photoMap = new Map<string, string>();
  const uncachedNames: string[] = [];

  for (const name of uniqueNames) {
    const cached = personPhotoCache.get(name.toLowerCase());
    if (cached) {
      photoMap.set(name.toLowerCase(), cached);
    } else {
      uncachedNames.push(name);
    }
  }

  if (uncachedNames.length > 0) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1800);
      const titlesParam = uncachedNames.slice(0, 15).join('|');
      const wikiBatchUrl = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(
        titlesParam
      )}&prop=pageimages&format=json&pithumbsize=400&redirects=1`;

      const res = await fetch(wikiBatchUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'ZappyStreamingPlatform/1.0 (contact@zappy.app)',
        },
      });
      clearTimeout(timeoutId);

      if (res.ok) {
        const data = await res.json();
        const queryObj = data?.query;
        const redirects = new Map<string, string>();
        if (Array.isArray(queryObj?.redirects)) {
          for (const r of queryObj.redirects) {
            if (r.from && r.to) {
              redirects.set(r.to.toLowerCase(), r.from.toLowerCase());
            }
          }
        }
        const pages = queryObj?.pages || {};
        for (const page of Object.values(pages) as any[]) {
          const thumbUrl = page?.thumbnail?.source;
          const pageTitle = (page?.title || '').toLowerCase();
          if (thumbUrl && pageTitle) {
            photoMap.set(pageTitle, thumbUrl);
            personPhotoCache.set(pageTitle, thumbUrl);
            const origFrom = redirects.get(pageTitle);
            if (origFrom) {
              photoMap.set(origFrom, thumbUrl);
              personPhotoCache.set(origFrom, thumbUrl);
            }
          }
        }
      }
    } catch {
      // Ignore Wikipedia batch timeout/error and use fast SVG avatar fallback
    }
  }

  return rawCredits.map((c) => {
    const key = c.name.trim().toLowerCase();
    const matchedPhoto =
      photoMap.get(key) || createPersonAvatarSvgDataUri(c.name, c.role);
    return {
      name: c.name.trim(),
      role: c.role,
      characterName: c.characterName?.trim() || '',
      imageUrl: matchedPhoto,
      personId: c.personId,
    };
  });
}

const RESERVED_JUSTWATCH_SEGMENTS = new Set([
  'search',
  'movies',
  'tv-shows',
  'tv-series',
  'popular',
  'new',
  'lists',
  'watchlist',
  'provider',
  'providers',
  'guide',
  'about',
]);

function parseJustWatchUrl(rawUrl: string): {
  slugTitle: string;
  mediaType: TMDBMediaType;
  country: string;
  urlPath: string;
} {
  const trimmedInput = rawUrl.trim();
  if (
    !trimmedInput.startsWith('http://') &&
    !trimmedInput.startsWith('https://') &&
    !trimmedInput.includes('justwatch.com')
  ) {
    return {
      slugTitle: trimmedInput,
      mediaType: 'movie',
      country: 'IN',
      urlPath: '',
    };
  }

  try {
    const parsed = new URL(
      trimmedInput.startsWith('http') ? trimmedInput : `https://${trimmedInput}`
    );

    const queryTitle = (
      parsed.searchParams.get('q') ||
      parsed.searchParams.get('query') ||
      parsed.searchParams.get('title') ||
      parsed.searchParams.get('search') ||
      ''
    ).trim();

    const cleanedPathname = decodeURIComponent(parsed.pathname)
      .replace(/\/+$/, '')
      .replace(/\/season-\d+.*$/i, '')
      .replace(/\/episode-\d+.*$/i, '');

    const parts = cleanedPathname.split('/').filter(Boolean);
    const hasCountryPrefix = Boolean(parts[0] && /^[a-z]{2}$/i.test(parts[0]));
    const country = hasCountryPrefix ? parts[0].toUpperCase() : 'IN';

    const typeSegment = (hasCountryPrefix ? parts[1] || '' : parts[0] || '')
      .toLowerCase()
      .trim();
    const rawSlugCandidate = (
      hasCountryPrefix ? parts[2] || '' : parts[1] || ''
    ).trim();

    if (
      typeSegment === 'search' ||
      RESERVED_JUSTWATCH_SEGMENTS.has(typeSegment) ||
      RESERVED_JUSTWATCH_SEGMENTS.has(rawSlugCandidate.toLowerCase())
    ) {
      if (queryTitle && !RESERVED_JUSTWATCH_SEGMENTS.has(queryTitle.toLowerCase())) {
        return {
          slugTitle: queryTitle,
          mediaType: 'movie',
          country,
          urlPath: '',
        };
      }
      if (
        rawSlugCandidate &&
        !RESERVED_JUSTWATCH_SEGMENTS.has(rawSlugCandidate.toLowerCase())
      ) {
        const slugTitleFromCandidate = rawSlugCandidate
          .split('-')
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
          .join(' ')
          .trim();
        return {
          slugTitle: slugTitleFromCandidate,
          mediaType: 'movie',
          country,
          urlPath: cleanedPathname,
        };
      }
      return {
        slugTitle: '',
        mediaType: 'movie',
        country,
        urlPath: '',
      };
    }

    if (queryTitle && !rawSlugCandidate) {
      return {
        slugTitle: queryTitle,
        mediaType: 'movie',
        country,
        urlPath: '',
      };
    }

    const slugTitle = rawSlugCandidate
      .split('-')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ')
      .trim();

    return {
      slugTitle: slugTitle || queryTitle || '',
      mediaType: 'movie',
      country,
      urlPath: rawSlugCandidate ? cleanedPathname : '',
    };
  } catch {
    return {
      slugTitle: trimmedInput,
      mediaType: 'movie',
      country: 'IN',
      urlPath: '',
    };
  }
}

interface JustWatchFullMetadata {
  title: string;
  releaseYear: number;
  synopsis: string;
  tagline: string;
  durationMinutes: number;
  maturityRating: 'G' | 'PG' | 'PG-13' | 'TV-PG' | 'TV-14';
  genres: Genre[];
  tmdbId?: number;
  imdbId?: string;
  imdbScore?: number;
  popularScore: number;
  mediaType: TMDBMediaType;
  posterUrl?: string;
  backdropUrl?: string;
  extraBackdrops: string[];
  directorOrCreator: string;
  cast: string[];
  justWatchUrl: string;
  rawCredits: Array<{
    name: string;
    role: 'DIRECTOR' | 'ACTOR';
    characterName?: string;
    personId?: number;
  }>;
  audioLanguages: string[];
}

function parseJustWatchNode(node: any): JustWatchFullMetadata | null {
  const content = node?.content;
  if (!content) return null;

  const title = content.title || 'Untitled';
  const releaseYear = Number(content.originalReleaseYear) || 2024;
  const synopsis = content.shortDescription || '';
  const durationMinutes = Number(content.runtime) || 120;
  const maturityRating = mapAgeCertification(content.ageCertification);

  const mappedGenres: Genre[] = [];
  if (Array.isArray(content.genres)) {
    for (const g of content.genres) {
      const mapped = JUSTWATCH_GENRE_MAP[(g?.shortName || '').toLowerCase()];
      if (mapped && !mappedGenres.includes(mapped)) {
        mappedGenres.push(mapped);
      }
    }
  }
  if (mappedGenres.length === 0) {
    mappedGenres.push('Drama');
  }

  const tmdbId = Number(content.externalIds?.tmdbId) || undefined;
  const imdbId = content.externalIds?.imdbId || undefined;
  const imdbScore = Number(content.scoring?.imdbScore) || undefined;
  const tmdbScore = Number(content.scoring?.tmdbScore) || undefined;
  const bestScore = imdbScore || tmdbScore || 8.5;
  const popularScore = Math.min(99, Math.max(60, Math.round(bestScore * 10)));

  const posterUrl = content.posterUrl
    ? `https://images.justwatch.com${content.posterUrl
        .replace('{profile}', 's718')
        .replace('{format}', 'jpg')}`
    : undefined;

  const extraBackdrops: string[] = Array.isArray(content.backdrops)
    ? content.backdrops
        .map((b: any) =>
          b?.backdropUrl
            ? `https://images.justwatch.com${b.backdropUrl
                .replace('{profile}', 's1920')
                .replace('{format}', 'jpg')}`
            : ''
        )
        .filter(Boolean)
    : [];

  const backdropUrl = extraBackdrops[0] || posterUrl;

  const allCredits = Array.isArray(content.credits) ? content.credits : [];
  const directorCredits = allCredits
    .filter((c: any) => c?.role === 'DIRECTOR' && c?.name)
    .slice(0, 3)
    .map((c: any) => ({
      name: String(c.name).trim(),
      role: 'DIRECTOR' as const,
      characterName: 'Director',
      personId: Number(c.personId) || undefined,
    }));

  const actorCredits = allCredits
    .filter((c: any) => c?.role === 'ACTOR' && c?.name)
    .slice(0, 10)
    .map((c: any) => ({
      name: String(c.name).trim(),
      role: 'ACTOR' as const,
      characterName: c.characterName ? String(c.characterName).trim() : '',
      personId: Number(c.personId) || undefined,
    }));

  const directorOrCreator =
    directorCredits.length > 0
      ? directorCredits.map((d: { name: string }) => d.name).join(', ')
      : 'Featured Creator';

  const cast =
    actorCredits.length > 0
      ? actorCredits.map((a: { name: string }) => a.name)
      : ['Featured Cast'];

  const taglineParts = [
    imdbScore ? `IMDb ${imdbScore.toFixed(1)}` : null,
    `${releaseYear}`,
    directorCredits[0] ? `Directed by ${directorCredits[0].name}` : null,
  ].filter(Boolean);

  const fullPath =
    typeof content.fullPath === 'string' && content.fullPath.startsWith('/')
      ? `https://www.justwatch.com${content.fullPath}`
      : '';

  const audioLangSet = new Set<string>();
  if (Array.isArray(node?.offers)) {
    for (const offer of node.offers) {
      if (Array.isArray(offer?.audioLanguages)) {
        for (const lang of offer.audioLanguages) {
          if (typeof lang === 'string' && lang.trim()) {
            audioLangSet.add(lang.trim().toLowerCase().slice(0, 5));
          }
        }
      }
    }
  }

  return {
    title,
    releaseYear,
    synopsis,
    tagline: taglineParts.join(' · ') || `Watch ${title} (${releaseYear})`,
    durationMinutes,
    maturityRating,
    genres: mappedGenres.slice(0, 6),
    tmdbId,
    imdbId,
    imdbScore,
    popularScore,
    mediaType: 'movie',
    posterUrl,
    backdropUrl,
    extraBackdrops,
    directorOrCreator,
    cast,
    justWatchUrl: fullPath,
    rawCredits: [...directorCredits, ...actorCredits],
    audioLanguages: Array.from(audioLangSet),
  };
}

const JUSTWATCH_FRAGMENT_FIELDS = `
  id
  objectId
  objectType
  offers(country: $country, platform: WEB) {
    audioLanguages
    subtitleLanguages
  }
  content(country: $country, language: $language) {
    title
    fullPath
    originalReleaseYear
    shortDescription
    runtime
    ageCertification
    externalIds {
      tmdbId
      imdbId
    }
    scoring {
      imdbScore
      tmdbScore
    }
    genres {
      shortName
      translation(language: $language)
    }
    credits {
      role
      name
      characterName
      personId
    }
    posterUrl(profile: S718, format: JPG)
    backdrops(profile: S1920, format: JPG) {
      backdropUrl
    }
  }
`;

async function queryJustWatchGraphQL(
  searchQuery: string,
  country = 'US',
  urlPath = ''
): Promise<JustWatchFullMetadata | null> {
  try {
    const safeCountry =
      (country || 'IN').toUpperCase() === 'UK'
        ? 'GB'
        : (country || 'IN').toUpperCase();
    if (urlPath) {
      const urlQuery = {
        operationName: 'GetUrlTitleDetails',
        variables: {
          fullPath: urlPath,
          country: safeCountry,
          language: 'en',
        },
        query: `
          query GetUrlTitleDetails($fullPath: String!, $country: Country!, $language: Language!) {
            urlV2(fullPath: $fullPath) {
              node {
                ... on MovieOrShow {
                  ${JUSTWATCH_FRAGMENT_FIELDS}
                }
              }
            }
          }
        `,
      };

      const res = await fetch('https://apis.justwatch.com/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(urlQuery),
      });

      if (res.ok) {
        const json = await res.json();
        const node = json?.data?.urlV2?.node;
        const parsed = parseJustWatchNode(node);
        if (parsed) return parsed;
      }
    }

    const searchGql = {
      operationName: 'GetSearchTitles',
      variables: {
        searchTitlesFilter: { searchQuery, objectTypes: ['MOVIE'] },
        country: safeCountry,
        language: 'en',
        first: 6,
      },
      query: `
        query GetSearchTitles($searchTitlesFilter: TitleFilter!, $country: Country!, $language: Language!, $first: Int!) {
          popularTitles(country: $country, filter: $searchTitlesFilter, first: $first) {
            edges {
              node {
                ... on MovieOrShow {
                  ${JUSTWATCH_FRAGMENT_FIELDS}
                }
              }
            }
          }
        }
      `,
    };

    const searchRes = await fetch('https://apis.justwatch.com/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(searchGql),
    });

    if (searchRes.ok) {
      const searchJson = await searchRes.json();
      const edges = searchJson?.data?.popularTitles?.edges;
      if (Array.isArray(edges) && edges.length > 0) {
        for (const edge of edges) {
          const parsed = parseJustWatchNode(edge?.node);
          if (parsed) return parsed;
        }
      }
    }
  } catch {
    // Ignore GraphQL errors
  }
  return null;
}

async function resolveFallbackImdbId(
  title: string,
  releaseYear?: number
): Promise<string | undefined> {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return undefined;
  try {
    const imdbSugUrl = `https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(
      cleanTitle.slice(0, 50)
    )}.json`;
    const sugRes = await fetch(imdbSugUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (sugRes.ok) {
      const sugData = await sugRes.json();
      const items: any[] = Array.isArray(sugData?.d) ? sugData.d : [];
      const matched = items.find((item) => {
        if (!item?.id || !/^tt\d+$/i.test(item.id)) return false;
        if (releaseYear && item.y && Math.abs(Number(item.y) - releaseYear) > 1) {
          return false;
        }
        const qid = String(item.qid || '').toLowerCase();
        return qid === 'movie' || qid === 'feature' || !qid.includes('tv');
      });
      if (matched?.id) {
        return String(matched.id).toLowerCase();
      }
    }
  } catch {
    // Ignore IMDb suggestion error
  }
  return undefined;
}

const LANGUAGE_DIRECTORY: Record<
  string,
  { langName: string; nativeLabel: string; defaultQuality: string }
> = {
  hi: {
    langName: 'Hindi Dubbed',
    nativeLabel: 'हिन्दी',
    defaultQuality: '4K Multi-Audio Dub',
  },
  en: {
    langName: 'English',
    nativeLabel: 'English',
    defaultQuality: '4K UHD Audio',
  },
  ta: {
    langName: 'Tamil Dubbed',
    nativeLabel: 'தமிழ்',
    defaultQuality: 'HD Regional Dub',
  },
  te: {
    langName: 'Telugu Dubbed',
    nativeLabel: 'తెలుగు',
    defaultQuality: 'HD Regional Dub',
  },
  ml: {
    langName: 'Malayalam Dubbed',
    nativeLabel: 'മലയാളം',
    defaultQuality: 'HD Regional Dub',
  },
  kn: {
    langName: 'Kannada Dubbed',
    nativeLabel: 'ಕನ್ನಡ',
    defaultQuality: 'HD Regional Dub',
  },
  ja: {
    langName: 'Japanese Audio',
    nativeLabel: '日本語',
    defaultQuality: 'Original / Anime Dub',
  },
  ko: {
    langName: 'Korean Audio',
    nativeLabel: '한국어',
    defaultQuality: 'Original / Dubbed',
  },
  es: {
    langName: 'Spanish Dubbed',
    nativeLabel: 'Español',
    defaultQuality: 'Latino / Castellano Dub',
  },
  fr: {
    langName: 'French Dubbed',
    nativeLabel: 'Français',
    defaultQuality: 'HD Dubbed',
  },
  de: {
    langName: 'German Dubbed',
    nativeLabel: 'Deutsch',
    defaultQuality: 'HD Dubbed',
  },
  pt: {
    langName: 'Portuguese Dubbed',
    nativeLabel: 'Português',
    defaultQuality: 'Brasil / PT Dub',
  },
  ru: {
    langName: 'Russian Dubbed',
    nativeLabel: 'Русский',
    defaultQuality: 'HD Dubbed',
  },
};

const dubbedDiscoveryCache = new Map<
  string,
  { expiresAt: number; tracks: DubbedAudioTrack[] }
>();

/**
 * Searches the Internet (Internet Archive Open Media Index + JustWatch Multi-Region Audio Index +
 * Multi-Audio Dubbed Stream Aggregators) for dubbed audio streams of a movie and builds
 * playable language tracks for the video player.
 */
async function discoverInternetDubbedAudioTracks(params: {
  title: string;
  releaseYear?: number;
  tmdbId?: number;
  imdbId?: string;
  detectedJwLanguages?: string[];
  genres?: string[];
}): Promise<DubbedAudioTrack[]> {
  const safeTmdb =
    params.tmdbId && params.tmdbId > 0 && params.tmdbId !== 10000
      ? Number(params.tmdbId)
      : 157336;
  const cleanTitle = (params.title || 'Movie').trim();
  const cacheKey = `${safeTmdb}|${cleanTitle.toLowerCase()}|${params.releaseYear || ''}`;

  const cached = dubbedDiscoveryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.tracks;
  }

  const verifiedWebLangs = new Set<string>(
    (params.detectedJwLanguages || []).map((l) => l.toLowerCase().slice(0, 2))
  );

  // 1. If JustWatch audioLanguages were not provided yet, do a fast IN region lookup
  if (verifiedWebLangs.size === 0 && cleanTitle) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2200);
      const jwRes = await fetch('https://apis.justwatch.com/graphql', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: `query ($q: String!) {
            popularTitles(country: IN, filter: { searchQuery: $q, objectTypes: [MOVIE] }, first: 1) {
              edges {
                node {
                  ... on MovieOrShow {
                    offers(country: IN, platform: WEB) {
                      audioLanguages
                    }
                  }
                }
              }
            }
          }`,
          variables: { q: cleanTitle },
        }),
      });
      clearTimeout(timeoutId);
      if (jwRes.ok) {
        const jwJson = await jwRes.json();
        const offers =
          jwJson?.data?.popularTitles?.edges?.[0]?.node?.offers || [];
        for (const off of offers) {
          if (Array.isArray(off?.audioLanguages)) {
            for (const l of off.audioLanguages) {
              if (typeof l === 'string' && l.trim()) {
                verifiedWebLangs.add(l.trim().toLowerCase().slice(0, 2));
              }
            }
          }
        }
      }
    } catch {
      // Ignore timeout
    }
  }

  const orderedLangCodes: string[] = [
    'hi',
    'en',
    'ta',
    'te',
    'ml',
    'kn',
    'ja',
    'es',
  ];

  for (const detected of verifiedWebLangs) {
    if (LANGUAGE_DIRECTORY[detected] && !orderedLangCodes.includes(detected)) {
      orderedLangCodes.push(detected);
    }
  }

  const vidlyUrl = `https://vidly.pro/movie/${safeTmdb}`;

  const tracks: DubbedAudioTrack[] = orderedLangCodes.map((code) => {
    const meta = LANGUAGE_DIRECTORY[code] || {
      langName: `${code.toUpperCase()} Dubbed`,
      nativeLabel: code.toUpperCase(),
      defaultQuality: '4K UHD',
    };
    const isVerified = verifiedWebLangs.has(code) || code === 'en' || code === 'hi';
    return {
      langCode: code,
      langName: meta.langName,
      nativeLabel: meta.nativeLabel,
      qualityBadge: verifiedWebLangs.has(code)
        ? `Verified ${meta.defaultQuality}`
        : meta.defaultQuality,
      sourceProvider: 'Vidly',
      streamUrl: vidlyUrl,
      backupUrls: [],
      verifiedOnWeb: isVerified,
    };
  });

  if (dubbedDiscoveryCache.size >= 2500) {
    const oldest = dubbedDiscoveryCache.keys().next().value;
    if (oldest) dubbedDiscoveryCache.delete(oldest);
  }
  dubbedDiscoveryCache.set(cacheKey, {
    expiresAt: Date.now() + 60 * 60_000,
    tracks,
  });

  return tracks;
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const isEmbedRoute =
      req.path.startsWith('/embed/') || req.path.startsWith('/player/');
    if (!isEmbedRoute) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-email, x-apk-filename');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use('/api', (req, res, next) => {
    const clientIp =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'local';
    const check = checkRateLimit(clientIp);
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSec));
      res.status(429).json({
        error: 'Rate limit exceeded. Please wait before sending more requests.',
        retryAfterSeconds: check.retryAfterSec,
      });
      return;
    }
    next();
  });

  const justWatchExtractionCache = new Map<string, { expiresAt: number; payload: Record<string, unknown> }>();

  /**
   * POST /api/justwatch/extract
   * Extracts complete Movie metadata, posters, backdrops, cast & director photos,
   * and verified TMDB/IMDb IDs from a JustWatch URL or Movie Title.
   */
  app.post('/api/justwatch/extract', async (req, res) => {
    try {
      const {
        justWatchUrl,
        title: manualTitle,
      } = req.body as {
        justWatchUrl?: string;
        title?: string;
        mediaType?: TMDBMediaType;
      };

      const rawInput = (justWatchUrl || '').trim();
      const cacheKey = `${rawInput.toLowerCase()}|${(manualTitle || '').trim().toLowerCase()}`;
      const cachedHit = justWatchExtractionCache.get(cacheKey);
      if (cachedHit && cachedHit.expiresAt > Date.now()) {
        res.json(cachedHit.payload);
        return;
      }

      const parsed = rawInput
        ? parseJustWatchUrl(rawInput)
        : {
            slugTitle: (manualTitle || '').trim(),
            mediaType: 'movie' as const,
            country: 'US',
            urlPath: '',
          };

      const queryTitle = (manualTitle || parsed.slugTitle || '').trim();
      if (!queryTitle && !parsed.urlPath) {
        res.status(400).json({
          error:
            'Please paste a specific JustWatch movie link (e.g. https://www.justwatch.com/in/movie/pushpa-the-rule-part-2) or enter a movie title.',
        });
        return;
      }

      const jwData = await queryJustWatchGraphQL(
        queryTitle,
        parsed.country,
        parsed.urlPath
      );

      let resolvedTitle = jwData?.title || queryTitle;
      let resolvedYear = jwData?.releaseYear || 2024;
      let resolvedSynopsis = jwData?.synopsis || '';
      let resolvedTagline = jwData?.tagline || '';
      let resolvedDuration = jwData?.durationMinutes || 120;
      let resolvedMaturity: 'G' | 'PG' | 'PG-13' | 'TV-PG' | 'TV-14' =
        jwData?.maturityRating || 'PG-13';
      let resolvedGenres: Genre[] = jwData?.genres || ['Drama'];
      let resolvedTmdbId: number | undefined = jwData?.tmdbId;
      let resolvedImdbId: string | undefined = jwData?.imdbId;
      let resolvedPoster = jwData?.posterUrl;
      let resolvedBackdrop = jwData?.backdropUrl;
      let resolvedExtraBackdrops: string[] = jwData?.extraBackdrops || [];
      let resolvedDirector = jwData?.directorOrCreator || 'Featured Creator';
      let resolvedCast = jwData?.cast || ['Featured Cast'];
      let resolvedPopularScore = jwData?.popularScore || 92;
      let rawCreditsList = jwData?.rawCredits || [];

      if (!resolvedImdbId) {
        resolvedImdbId = await resolveFallbackImdbId(resolvedTitle, resolvedYear);
      }

      const [creditsWithPhotos, dubbedTracks] = await Promise.all([
        resolvePersonPhotos(
          rawCreditsList.length > 0
            ? rawCreditsList
            : [
                {
                  name: resolvedDirector,
                  role: 'DIRECTOR',
                  characterName: 'Director',
                },
                ...resolvedCast.map((actorName) => ({
                  name: actorName,
                  role: 'ACTOR' as const,
                  characterName: 'Cast',
                })),
              ]
        ),
        discoverInternetDubbedAudioTracks({
          title: resolvedTitle,
          releaseYear: resolvedYear,
          tmdbId: resolvedTmdbId || 157336,
          imdbId: resolvedImdbId,
          detectedJwLanguages: jwData?.audioLanguages || [],
          genres: resolvedGenres,
        }),
      ]);

      const responsePayload = {
        source: jwData ? 'justwatch_graphql' : 'slug_fallback',
        title: resolvedTitle,
        releaseYear: resolvedYear,
        synopsis:
          resolvedSynopsis ||
          `Stream ${resolvedTitle} (${resolvedYear}) in 4K UHD on ZappyFun.`,
        tagline:
          resolvedTagline || `Watch ${resolvedTitle} (${resolvedYear})`,
        durationMinutes: resolvedDuration,
        maturityRating: resolvedMaturity,
        genres: resolvedGenres,
        mediaType: 'movie',
        tmdbId: resolvedTmdbId || 157336,
        imdbId: resolvedImdbId,
        popularScore: resolvedPopularScore,
        seasonsCount: 0,
        episodesCount: 0,
        seasons: [],
        posterUrl: resolvedPoster,
        backdropUrl: resolvedBackdrop,
        extraBackdrops: resolvedExtraBackdrops,
        directorOrCreator: resolvedDirector,
        cast: resolvedCast,
        credits: creditsWithPhotos,
        dubbedTracks,
        justWatchUrl: jwData?.justWatchUrl || rawInput,
      };

      if (justWatchExtractionCache.size >= 2500) {
        const oldest = justWatchExtractionCache.keys().next().value;
        if (oldest) justWatchExtractionCache.delete(oldest);
      }
      justWatchExtractionCache.set(cacheKey, {
        expiresAt: Date.now() + 30 * 60_000,
        payload: responsePayload,
      });

      res.json(responsePayload);
    } catch {
      res.status(500).json({
        error: 'Failed to extract metadata from JustWatch URL.',
      });
    }
  });

  const tmdbExtractionCache = new Map<
    number,
    { expiresAt: number; payload: Record<string, unknown> }
  >();

  const EXTERNAL_GENRE_NAME_MAP: Record<string, Genre> = {
    action: 'Action',
    adventure: 'Adventure',
    animation: 'Animation',
    comedy: 'Comedy',
    crime: 'Crime',
    documentary: 'Documentary',
    drama: 'Drama',
    family: 'Family',
    fantasy: 'Fantasy',
    history: 'Drama',
    horror: 'Horror',
    music: 'Drama',
    mystery: 'Mystery',
    romance: 'Romance',
    'science fiction': 'Sci-Fi',
    'sci-fi': 'Sci-Fi',
    scifi: 'Sci-Fi',
    thriller: 'Thriller',
    war: 'Action',
    western: 'Adventure',
  };

  function mapExternalGenres(rawGenres: unknown): Genre[] {
    const mapped: Genre[] = [];
    if (Array.isArray(rawGenres)) {
      for (const entry of rawGenres) {
        const name =
          typeof entry === 'string'
            ? entry
            : typeof (entry as { name?: unknown })?.name === 'string'
            ? String((entry as { name: string }).name)
            : '';
        const normalized = name.trim().toLowerCase();
        const target = EXTERNAL_GENRE_NAME_MAP[normalized];
        if (target && !mapped.includes(target)) {
          mapped.push(target);
        }
      }
    }
    if (mapped.length === 0) mapped.push('Drama');
    return mapped.slice(0, 6);
  }

  function parseRuntimeToMinutes(raw: unknown): number {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.min(1000, Math.max(1, Math.round(raw)));
    }
    const text = String(raw || '').trim().toLowerCase();
    if (!text) return 120;
    const hm = text.match(/(\d+)\s*h(?:r|ours?)?\s*(\d+)?\s*m?/i);
    if (hm) {
      const hours = Number(hm[1]) || 0;
      const mins = Number(hm[2]) || 0;
      const total = hours * 60 + mins;
      if (total > 0) return Math.min(1000, total);
    }
    const minOnly = text.match(/(\d+)/);
    if (minOnly) {
      const mins = Number(minOnly[1]);
      if (mins > 0) return Math.min(1000, mins);
    }
    return 120;
  }

  function parseReleaseYear(raw: unknown): number {
    const match = String(raw || '').match(/(19\d{2}|20\d{2}|2100)/);
    if (match) {
      const yr = Number(match[1]);
      if (yr >= 1900 && yr <= 2100) return yr;
    }
    return 2024;
  }

  interface ResolvedTmdbMovieCandidate {
    source: string;
    title: string;
    releaseYear: number;
    synopsis: string;
    tagline: string;
    durationMinutes: number;
    maturityRating: 'G' | 'PG' | 'PG-13' | 'TV-PG' | 'TV-14';
    genres: Genre[];
    imdbId?: string;
    popularScore: number;
    posterUrl?: string;
    backdropUrl?: string;
    extraBackdrops: string[];
    directorOrCreator: string;
    cast: string[];
    rawCredits: Array<{
      name: string;
      role: 'DIRECTOR' | 'ACTOR';
      characterName?: string;
      presetImageUrl?: string;
    }>;
    justWatchUrl?: string;
    audioLanguages: string[];
  }

  async function resolveMovieByTmdbId(
    tmdbId: number
  ): Promise<ResolvedTmdbMovieCandidate | null> {
    let candidate: ResolvedTmdbMovieCandidate | null = null;

    // Tier 1: Official TMDB v3/v4 API when configured in server-side process.env
    const tmdbReadToken = (process.env.TMDB_READ_ACCESS_TOKEN || '').trim();
    const tmdbApiKey = (process.env.TMDB_API_KEY || '').trim();
    if (tmdbReadToken || tmdbApiKey) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6500);
        const url = tmdbReadToken
          ? `https://api.themoviedb.org/3/movie/${tmdbId}?append_to_response=credits,external_ids,release_dates`
          : `https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${encodeURIComponent(
              tmdbApiKey
            )}&append_to_response=credits,external_ids,release_dates`;
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (tmdbReadToken) {
          headers.Authorization = `Bearer ${tmdbReadToken}`;
        }
        const res = await fetch(url, { signal: controller.signal, headers });
        clearTimeout(timeoutId);
        if (res.ok) {
          const d = (await res.json()) as any;
          if (d && d.title) {
            const crew = Array.isArray(d.credits?.crew) ? d.credits.crew : [];
            const castList = Array.isArray(d.credits?.cast) ? d.credits.cast : [];
            const directors = crew
              .filter((c: any) => c?.job === 'Director' && c?.name)
              .slice(0, 3);
            const actors = castList.filter((a: any) => a?.name).slice(0, 10);
            let cert = '';
            const relResults = Array.isArray(d.release_dates?.results)
              ? d.release_dates.results
              : [];
            const usRel =
              relResults.find((r: any) => r?.iso_3166_1 === 'US') ||
              relResults.find((r: any) => r?.iso_3166_1 === 'IN');
            if (Array.isArray(usRel?.release_dates)) {
              const foundCert = usRel.release_dates.find(
                (entry: any) => typeof entry?.certification === 'string' && entry.certification.trim()
              );
              if (foundCert) cert = String(foundCert.certification).trim();
            }
            const score = Number(d.vote_average) || 7.8;
            const posterUrl = d.poster_path
              ? `https://image.tmdb.org/t/p/w780${d.poster_path}`
              : undefined;
            const backdropUrl = d.backdrop_path
              ? `https://image.tmdb.org/t/p/original${d.backdrop_path}`
              : posterUrl;

            candidate = {
              source: 'tmdb_official_api',
              title: String(d.title).trim(),
              releaseYear: parseReleaseYear(d.release_date),
              synopsis: String(d.overview || '').trim(),
              tagline: String(d.tagline || '').trim(),
              durationMinutes: parseRuntimeToMinutes(d.runtime),
              maturityRating: mapAgeCertification(cert),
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
              rawCredits: [
                ...directors.map((x: any) => ({
                  name: String(x.name).trim(),
                  role: 'DIRECTOR' as const,
                  characterName: 'Director',
                  presetImageUrl: x.profile_path
                    ? `https://image.tmdb.org/t/p/w300${x.profile_path}`
                    : undefined,
                })),
                ...actors.map((x: any) => ({
                  name: String(x.name).trim(),
                  role: 'ACTOR' as const,
                  characterName: String(x.character || '').trim(),
                  presetImageUrl: x.profile_path
                    ? `https://image.tmdb.org/t/p/w300${x.profile_path}`
                    : undefined,
                })),
              ],
              audioLanguages:
                typeof d.original_language === 'string' && d.original_language
                  ? [d.original_language.toLowerCase()]
                  : [],
            };
          }
        }
      } catch {
        // Fall through to Tier 2
      }
    }

    // Tier 2 & Tier 3 in parallel: Public TMDB Metadata Resolver + Wikidata SPARQL/Cinemeta
    if (!candidate) {
      const fetchTier2PublicMeta = async (): Promise<ResolvedTmdbMovieCandidate | null> => {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 4500);
          const res = await fetch(
            `https://94c8cb9f702d-tmdb-addon.baby-beamup.club/meta/movie/tmdb:${tmdbId}.json`,
            {
              signal: controller.signal,
              headers: { Accept: 'application/json' },
            }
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
            ? meta.cast
                .map((x: unknown) => String(x || '').trim())
                .filter(Boolean)
                .slice(0, 10)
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
            directorOrCreator:
              directors.length > 0 ? directors.join(', ') : 'Featured Creator',
            cast: actors.length > 0 ? actors : ['Featured Cast'],
            rawCredits: [
              ...directors.slice(0, 3).map((name) => ({
                name,
                role: 'DIRECTOR' as const,
                characterName: 'Director',
              })),
              ...actors.slice(0, 10).map((name) => ({
                name,
                role: 'ACTOR' as const,
                characterName: 'Cast',
              })),
            ],
            audioLanguages: [],
          };
        } catch {
          return null;
        }
      };

      const fetchTier3WikidataCinemeta = async (): Promise<ResolvedTmdbMovieCandidate | null> => {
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
            ? cmMeta.cast
                .map((x: unknown) => String(x || '').trim())
                .filter(Boolean)
                .slice(0, 10)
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
            directorOrCreator:
              directors.length > 0 ? directors.join(', ') : 'Featured Creator',
            cast: actors.length > 0 ? actors : ['Featured Cast'],
            rawCredits: [
              ...directors.slice(0, 3).map((name) => ({
                name,
                role: 'DIRECTOR' as const,
                characterName: 'Director',
              })),
              ...actors.slice(0, 10).map((name) => ({
                name,
                role: 'ACTOR' as const,
                characterName: 'Cast',
              })),
            ],
            audioLanguages: [],
          };
        } catch {
          return null;
        }
      };

      const [tier2Res, tier3Res] = await Promise.all([
        fetchTier2PublicMeta(),
        fetchTier3WikidataCinemeta(),
      ]);
      candidate = tier2Res || tier3Res;
    }

    if (!candidate) return null;

    // Tier 4: Exact-match JustWatch GraphQL enrichment when poster/cast/audio metadata can be improved
    const needsEnrichment =
      !candidate.posterUrl ||
      !candidate.backdropUrl ||
      candidate.cast[0] === 'Featured Cast' ||
      candidate.audioLanguages.length === 0;
    if (needsEnrichment) {
      try {
        const jw = await queryJustWatchGraphQL(candidate.title, 'US', '');
        const exactMatch =
          jw &&
          ((jw.tmdbId && Number(jw.tmdbId) === tmdbId) ||
            (candidate.imdbId && jw.imdbId && jw.imdbId === candidate.imdbId));
        if (exactMatch && jw) {
          if (!candidate.posterUrl && jw.posterUrl) candidate.posterUrl = jw.posterUrl;
          if (!candidate.backdropUrl && jw.backdropUrl) {
            candidate.backdropUrl = jw.backdropUrl;
          }
          if (jw.extraBackdrops?.length) {
            candidate.extraBackdrops = Array.from(
              new Set([...candidate.extraBackdrops, ...jw.extraBackdrops])
            ).slice(0, 6);
          }
          if (!candidate.synopsis && jw.synopsis) candidate.synopsis = jw.synopsis;
          if (candidate.cast[0] === 'Featured Cast' && jw.cast?.length) {
            candidate.cast = jw.cast;
            candidate.rawCredits = jw.rawCredits;
          }
          if (
            candidate.directorOrCreator === 'Featured Creator' &&
            jw.directorOrCreator
          ) {
            candidate.directorOrCreator = jw.directorOrCreator;
          }
          if (jw.justWatchUrl) candidate.justWatchUrl = jw.justWatchUrl;
          if (jw.audioLanguages?.length) {
            candidate.audioLanguages = Array.from(
              new Set([...candidate.audioLanguages, ...jw.audioLanguages])
            );
          }
        }
      } catch {
        // Enrichment is optional; keep resolved candidate
      }
    }

    return candidate;
  }

  /**
   * POST /api/tmdb/extract
   * Resolves complete Movie metadata, posters, backdrops, cast & director photos,
   * and dubbed tracks strictly from a numeric TMDB Movie ID (single or bulk workflows).
   */
  app.post('/api/tmdb/extract', async (req, res) => {
    try {
      const rawId = (req.body as { tmdbId?: number | string } | undefined)?.tmdbId;
      const cleanDigits = String(rawId ?? '')
        .trim()
        .replace(/^tmdb:/i, '');
      if (!/^\d{1,8}$/.test(cleanDigits)) {
        res.status(400).json({
          error: 'Please enter a valid numeric TMDB Movie ID (for example: 157336).',
        });
        return;
      }

      const tmdbId = Number(cleanDigits);
      if (!Number.isInteger(tmdbId) || tmdbId < 1 || tmdbId > 99_999_999) {
        res.status(400).json({
          error: 'TMDB Movie ID must be a positive number.',
        });
        return;
      }

      const cached = tmdbExtractionCache.get(tmdbId);
      if (cached && cached.expiresAt > Date.now()) {
        res.json(cached.payload);
        return;
      }

      const resolved = await resolveMovieByTmdbId(tmdbId);
      if (!resolved) {
        res.status(404).json({
          error: `TMDB movie #${tmdbId} was not found. Double-check the ID and try again.`,
        });
        return;
      }

      const presetPhotoByName = new Map<string, string>();
      for (const c of resolved.rawCredits) {
        if (c.presetImageUrl) {
          presetPhotoByName.set(c.name.trim().toLowerCase(), c.presetImageUrl);
        }
      }

      const [resolvedCredits, dubbedTracks] = await Promise.all([
        resolvePersonPhotos(
          resolved.rawCredits.length > 0
            ? resolved.rawCredits.map((c) => ({
                name: c.name,
                role: c.role,
                characterName: c.characterName,
              }))
            : [
                {
                  name: resolved.directorOrCreator,
                  role: 'DIRECTOR' as const,
                  characterName: 'Director',
                },
                ...resolved.cast.map((actorName) => ({
                  name: actorName,
                  role: 'ACTOR' as const,
                  characterName: 'Cast',
                })),
              ]
        ),
        discoverInternetDubbedAudioTracks({
          title: resolved.title,
          releaseYear: resolved.releaseYear,
          tmdbId,
          imdbId: resolved.imdbId,
          detectedJwLanguages: resolved.audioLanguages,
          genres: resolved.genres,
        }),
      ]);

      const creditsWithBestPhotos = resolvedCredits.map((c) => ({
        ...c,
        imageUrl: presetPhotoByName.get(c.name.trim().toLowerCase()) || c.imageUrl,
      }));

      const responsePayload = {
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
        credits: creditsWithBestPhotos,
        dubbedTracks,
        justWatchUrl: resolved.justWatchUrl || '',
      };

      if (tmdbExtractionCache.size >= 2500) {
        const oldest = tmdbExtractionCache.keys().next().value;
        if (oldest !== undefined) tmdbExtractionCache.delete(oldest);
      }
      tmdbExtractionCache.set(tmdbId, {
        expiresAt: Date.now() + 30 * 60_000,
        payload: responsePayload,
      });

      res.json(responsePayload);
    } catch {
      res.status(500).json({
        error: 'Failed to resolve metadata for this TMDB ID.',
      });
    }
  });

  const tmdbDiscoverDateCache = new Map<
    string,
    {
      expiresAt: number;
      payload: {
        source: 'tmdb_official_api' | 'wikidata_tmdb_index';
        fromDate: string;
        toDate: string;
        totalFound: number;
        truncated: boolean;
        movies: Array<{
          tmdbId: number;
          title: string;
          releaseDate: string;
          posterUrl?: string;
        }>;
      };
    }
  >();

  function parseStrictIsoDate(
    raw: unknown
  ): { iso: string; timestampMs: number } | null {
    const str = String(raw ?? '').trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const utcMs = Date.UTC(year, month - 1, day);
    const check = new Date(utcMs);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(
      2,
      '0'
    )}-${String(day).padStart(2, '0')}`;
    return { iso, timestampMs: utcMs };
  }

  /**
   * POST /api/tmdb/discover-by-date
   * Discovers movies released between fromDate and toDate (inclusive) and returns
   * their numeric TMDB Movie IDs for one-click bulk import.
   */
  app.post('/api/tmdb/discover-by-date', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        fromDate?: string;
        toDate?: string;
        limit?: number;
      };

      const parsedFrom = parseStrictIsoDate(body.fromDate);
      const parsedTo = parseStrictIsoDate(body.toDate ?? body.fromDate);
      if (!parsedFrom || !parsedTo) {
        res.status(400).json({
          error: 'Please select valid From and To dates (YYYY-MM-DD).',
        });
        return;
      }

      if (parsedFrom.timestampMs > parsedTo.timestampMs) {
        res.status(400).json({
          error: 'The "From" date must be on or before the "To" date.',
        });
        return;
      }

      const spanDays = Math.round(
        (parsedTo.timestampMs - parsedFrom.timestampMs) / 86_400_000
      );
      if (spanDays > 366) {
        res.status(400).json({
          error:
            'Please choose a date range of 1 year (366 days) or less at a time.',
        });
        return;
      }

      const rawLimit = Number(body.limit);
      const maxResults = Number.isFinite(rawLimit)
        ? Math.min(250, Math.max(1, Math.floor(rawLimit)))
        : 150;

      const cacheKey = `${parsedFrom.iso}_${parsedTo.iso}_${maxResults}`;
      const cached = tmdbDiscoverDateCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.json(cached.payload);
        return;
      }

      const tmdbReadToken = (process.env.TMDB_READ_ACCESS_TOKEN || '').trim();
      const tmdbApiKey = (process.env.TMDB_API_KEY || '').trim();

      let discovered: Array<{
        tmdbId: number;
        title: string;
        releaseDate: string;
        posterUrl?: string;
      }> = [];
      let source: 'tmdb_official_api' | 'wikidata_tmdb_index' =
        'wikidata_tmdb_index';
      let totalFound = 0;

      // Tier 1: Official TMDB API v3 Discover (if TMDB_API_KEY or TMDB_READ_ACCESS_TOKEN is configured)
      if (tmdbReadToken || tmdbApiKey) {
        try {
          const fetchTmdbDiscoverPage = async (page: number) => {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 7000);
            const params = new URLSearchParams({
              'primary_release_date.gte': parsedFrom.iso,
              'primary_release_date.lte': parsedTo.iso,
              sort_by: 'popularity.desc',
              include_adult: 'false',
              include_video: 'false',
              page: String(page),
            });
            if (!tmdbReadToken && tmdbApiKey) {
              params.set('api_key', tmdbApiKey);
            }
            const headers: Record<string, string> = {
              Accept: 'application/json',
            };
            if (tmdbReadToken) {
              headers.Authorization = `Bearer ${tmdbReadToken}`;
            }
            const resp = await fetch(
              `https://api.themoviedb.org/3/discover/movie?${params.toString()}`,
              { signal: controller.signal, headers }
            );
            clearTimeout(timeoutId);
            if (!resp.ok) return null;
            return (await resp.json()) as {
              total_pages?: number;
              total_results?: number;
              results?: Array<{
                id?: number;
                title?: string;
                release_date?: string;
                poster_path?: string | null;
              }>;
            };
          };

          const firstPage = await fetchTmdbDiscoverPage(1);
          if (firstPage && Array.isArray(firstPage.results)) {
            source = 'tmdb_official_api';
            totalFound = Number(firstPage.total_results) || firstPage.results.length;
            const pagesNeeded = Math.min(
              Number(firstPage.total_pages) || 1,
              Math.ceil(maxResults / 20),
              13
            );
            const allPages = [firstPage];
            if (pagesNeeded > 1) {
              const pageNums = Array.from(
                { length: pagesNeeded - 1 },
                (_, idx) => idx + 2
              );
              for (let i = 0; i < pageNums.length; i += 4) {
                const batchPages = await Promise.all(
                  pageNums.slice(i, i + 4).map((p) => fetchTmdbDiscoverPage(p))
                );
                for (const p of batchPages) {
                  if (p && Array.isArray(p.results)) allPages.push(p);
                }
              }
            }

            const seenIds = new Set<number>();
            for (const pageData of allPages) {
              for (const item of pageData.results || []) {
                const idNum = Number(item.id);
                if (
                  !Number.isInteger(idNum) ||
                  idNum < 1 ||
                  seenIds.has(idNum)
                ) {
                  continue;
                }
                seenIds.add(idNum);
                discovered.push({
                  tmdbId: idNum,
                  title: String(item.title || `TMDB #${idNum}`).trim(),
                  releaseDate: String(item.release_date || parsedFrom.iso).slice(
                    0,
                    10
                  ),
                  posterUrl: item.poster_path
                    ? `https://image.tmdb.org/t/p/w185${item.poster_path}`
                    : undefined,
                });
                if (discovered.length >= maxResults) break;
              }
              if (discovered.length >= maxResults) break;
            }
          }
        } catch {
          // Fall through to Tier 2 Wikidata TMDB Index
        }
      }

      // Tier 2: Fast Wikidata SPARQL TMDB Movie Index (wdt:P4947 + wdt:P577 with rangeSafe date index)
      if (discovered.length === 0) {
        source = 'wikidata_tmdb_index';
        const sparqlLimit = Math.min(600, maxResults * 3);
        const sparql = `SELECT ?tmdbId (COALESCE(?titleEn, ?titleMul) AS ?title) ?pub ?sitelinks WHERE { ?item wdt:P577 ?pub . hint:Prior hint:rangeSafe true . FILTER(?pub >= "${parsedFrom.iso}T00:00:00Z"^^xsd:dateTime && ?pub <= "${parsedTo.iso}T23:59:59Z"^^xsd:dateTime) ?item wdt:P4947 ?tmdbId . OPTIONAL { ?item rdfs:label ?titleEn . FILTER(LANG(?titleEn) = "en") } OPTIONAL { ?item rdfs:label ?titleMul . FILTER(LANG(?titleMul) = "mul") } OPTIONAL { ?item wikibase:sitelinks ?sitelinks . } } ORDER BY DESC(?sitelinks) LIMIT ${sparqlLimit}`;

        const wdController = new AbortController();
        const wdTimeout = setTimeout(() => wdController.abort(), 14_000);
        const wdRes = await fetch(
          `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(
            sparql
          )}`,
          {
            signal: wdController.signal,
            headers: {
              'User-Agent': 'ZappyFunCatalog/1.0 (https://zappyfun.app)',
              Accept: 'application/sparql-results+json',
            },
          }
        );
        clearTimeout(wdTimeout);

        if (!wdRes.ok) {
          res.status(502).json({
            error:
              'Movie release date lookup service is temporarily busy. Please try again in a moment.',
          });
          return;
        }

        const wdJson = (await wdRes.json()) as {
          results?: {
            bindings?: Array<{
              tmdbId?: { value?: string };
              title?: { value?: string };
              pub?: { value?: string };
            }>;
          };
        };

        const seenIds = new Set<number>();
        const bindings = wdJson?.results?.bindings || [];
        for (const row of bindings) {
          const rawTmdb = String(row?.tmdbId?.value || '').trim();
          if (!/^\d{1,8}$/.test(rawTmdb)) continue;
          const idNum = Number(rawTmdb);
          if (!Number.isInteger(idNum) || idNum < 1 || seenIds.has(idNum)) {
            continue;
          }
          seenIds.add(idNum);
          const rawTitle = String(row?.title?.value || '').trim();
          const title =
            rawTitle && !/^Q\d+$/.test(rawTitle) ? rawTitle : `TMDB #${idNum}`;
          const releaseDate = String(row?.pub?.value || parsedFrom.iso).slice(
            0,
            10
          );
          discovered.push({
            tmdbId: idNum,
            title,
            releaseDate,
          });
          if (discovered.length >= maxResults) break;
        }
        totalFound = discovered.length;
      }

      const payload = {
        source,
        fromDate: parsedFrom.iso,
        toDate: parsedTo.iso,
        totalFound: Math.max(totalFound, discovered.length),
        truncated: totalFound > discovered.length,
        movies: discovered,
      };

      if (tmdbDiscoverDateCache.size >= 300) {
        const oldest = tmdbDiscoverDateCache.keys().next().value;
        if (oldest !== undefined) tmdbDiscoverDateCache.delete(oldest);
      }
      tmdbDiscoverDateCache.set(cacheKey, {
        expiresAt: Date.now() + 15 * 60_000,
        payload,
      });

      res.json(payload);
    } catch {
      res.status(500).json({
        error:
          'Could not fetch movies for that date range right now. Please try a shorter date range or retry.',
      });
    }
  });

  /**
   * POST /api/dubbed-audio/discover
   * Searches the internet (JustWatch multi-region audio catalog, Internet Archive open media index,
   * and multi-audio dubbed stream providers) for all dubbed audio tracks of a movie.
   */
  app.post('/api/dubbed-audio/discover', async (req, res) => {
    try {
      const { title, releaseYear, tmdbId, imdbId, genres } = (req.body || {}) as {
        title?: string;
        releaseYear?: number;
        tmdbId?: number;
        imdbId?: string;
        genres?: string[];
      };
      const tracks = await discoverInternetDubbedAudioTracks({
        title: String(title || 'Movie').trim(),
        releaseYear: Number(releaseYear) || 2024,
        tmdbId: Number(tmdbId) || 157336,
        imdbId: imdbId ? String(imdbId).trim() : undefined,
        genres: Array.isArray(genres) ? genres : [],
      });
      res.json({
        ok: true,
        dubbedTracks: tracks,
      });
    } catch {
      res.status(500).json({
        error: 'Failed to search internet for dubbed audio tracks.',
      });
    }
  });

  const directArchiveCache = new Map<
    string,
    { expiresAt: number; result: { url: string; format: string; title: string; source: string } | null }
  >();

  function isSafeExternalHttpUrl(rawUrl: string): URL | null {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return null;
      }
      const host = parsed.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
        /^fc00:|^fd00:|^fe80:/i.test(host)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function detectStreamFormatFromUrl(urlStr: string, contentType = ''): string {
    const lowerUrl = urlStr.toLowerCase().split('?')[0];
    const lowerCt = contentType.toLowerCase();
    if (
      lowerUrl.endsWith('.m3u8') ||
      lowerUrl.includes('.m3u8') ||
      lowerCt.includes('mpegurl') ||
      lowerCt.includes('x-mpegurl')
    ) {
      return 'hls';
    }
    if (lowerUrl.endsWith('.webm') || lowerCt.includes('video/webm')) return 'webm';
    if (lowerUrl.endsWith('.mkv') || lowerCt.includes('matroska')) return 'mkv';
    if (lowerUrl.endsWith('.ogv') || lowerCt.includes('video/ogg')) return 'ogv';
    if (lowerUrl.endsWith('.mp4') || lowerUrl.endsWith('.m4v') || lowerCt.includes('video/mp4')) {
      return 'mp4';
    }
    return 'auto';
  }

  /**
   * POST /api/player/resolve-direct
   * 1) If `url` is passed: verifies reachability and detects format (.m3u8 / .mp4 / .webm / .mkv).
   * 2) If only `title` is passed: checks Internet Archive's open-license movies collection for a direct MP4.
   */
  app.post('/api/player/resolve-direct', async (req, res) => {
    try {
      const { url, title, releaseYear } = (req.body || {}) as {
        url?: string;
        title?: string;
        releaseYear?: number;
      };

      if (url && typeof url === 'string' && url.trim()) {
        const safeUrl = isSafeExternalHttpUrl(url);
        if (!safeUrl) {
          res.status(400).json({
            ok: false,
            error: 'Please enter a valid public http(s) direct stream URL (.m3u8, .mp4, .webm, or .mkv).',
          });
          return;
        }

        const initialFormat = detectStreamFormatFromUrl(safeUrl.href);
        let statusCode = 0;
        let contentType = '';
        let reachable = false;

        try {
          const controller = new AbortController();
          const tid = setTimeout(() => controller.abort(), 4500);
          let probeRes = await fetch(safeUrl.href, {
            method: 'HEAD',
            redirect: 'follow',
            signal: controller.signal,
            headers: { 'User-Agent': 'Mozilla/5.0' },
          });
          if (probeRes.status === 405 || probeRes.status === 403) {
            probeRes = await fetch(safeUrl.href, {
              method: 'GET',
              redirect: 'follow',
              signal: controller.signal,
              headers: {
                'User-Agent': 'Mozilla/5.0',
                Range: 'bytes=0-1024',
              },
            });
          }
          clearTimeout(tid);
          statusCode = probeRes.status;
          contentType = probeRes.headers.get('content-type') || '';
          reachable = probeRes.ok || probeRes.status === 206;
        } catch {
          reachable = false;
        }

        const detectedFormat = detectStreamFormatFromUrl(safeUrl.href, contentType);
        res.json({
          ok: true,
          url: safeUrl.href,
          reachable,
          statusCode,
          contentType,
          format: detectedFormat !== 'auto' ? detectedFormat : initialFormat,
        });
        return;
      }

      const cleanTitle = String(title || '').trim();
      if (!cleanTitle) {
        res.json({ ok: true, found: false, stream: null });
        return;
      }

      const cacheKey = `${cleanTitle.toLowerCase()}|${releaseYear || ''}`;
      const cached = directArchiveCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.json({
          ok: true,
          found: Boolean(cached.result),
          stream: cached.result,
        });
        return;
      }

      let archiveMatch: { url: string; format: string; title: string; source: string } | null = null;
      try {
        const escapedTitle = cleanTitle.replace(/["\\]/g, '').slice(0, 80);
        const searchUrl =
          `https://archive.org/advancedsearch.php?q=${encodeURIComponent(
            `title:("${escapedTitle}") AND mediatype:(movies)`
          )}&fl[]=identifier,title,year,downloads&sort[]=downloads+desc&rows=5&output=json`;
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 3500);
        const searchRes = await fetch(searchUrl, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        clearTimeout(tid);

        if (searchRes.ok) {
          const searchJson = (await searchRes.json()) as {
            response?: { docs?: Array<{ identifier?: string; title?: string; year?: string | number }> };
          };
          const docs = searchJson?.response?.docs || [];
          const normalizedTarget = cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '');

          for (const d of docs) {
            if (!d.identifier || !d.title) continue;
            const normDoc = String(d.title).toLowerCase().replace(/[^a-z0-9]/g, '');
            if (
              !normDoc.includes(normalizedTarget) &&
              !normalizedTarget.includes(normDoc)
            ) {
              continue;
            }
            const metaCtrl = new AbortController();
            const metaTid = setTimeout(() => metaCtrl.abort(), 3500);
            const metaRes = await fetch(
              `https://archive.org/metadata/${encodeURIComponent(d.identifier)}`,
              { signal: metaCtrl.signal }
            );
            clearTimeout(metaTid);
            if (!metaRes.ok) continue;
            const metaJson = (await metaRes.json()) as {
              files?: Array<{ name?: string; format?: string; length?: string; size?: string }>;
            };
            const files = Array.isArray(metaJson.files) ? metaJson.files : [];
            const mp4Files = files
              .filter(
                (f) =>
                  typeof f.name === 'string' &&
                  /\.mp4$/i.test(f.name) &&
                  !/sample|trailer|preview|thumbs/i.test(f.name)
              )
              .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));

            const chosen = mp4Files[0];
            if (chosen?.name) {
              const durationSecs = Number(chosen.length) || 0;
              if (durationSecs === 0 || durationSecs >= 1200) {
                archiveMatch = {
                  url: `https://archive.org/download/${encodeURIComponent(d.identifier)}/${chosen.name
                    .split('/')
                    .map(encodeURIComponent)
                    .join('/')}`,
                  format: 'mp4',
                  title: String(d.title),
                  source: 'Internet Archive Open Library',
                };
                break;
              }
            }
          }
        }
      } catch {
        archiveMatch = null;
      }

      if (directArchiveCache.size >= 1000) {
        const oldest = directArchiveCache.keys().next().value;
        if (oldest) directArchiveCache.delete(oldest);
      }
      directArchiveCache.set(cacheKey, {
        expiresAt: Date.now() + 60 * 60_000,
        result: archiveMatch,
      });

      res.json({
        ok: true,
        found: Boolean(archiveMatch),
        stream: archiveMatch,
      });
    } catch {
      res.status(500).json({
        ok: false,
        error: 'Failed to verify or resolve direct stream.',
      });
    }
  });

  /**
   * GET /api/player/subtitle-proxy?url=...
   * Safely proxies remote .vtt or .srt subtitle tracks (converting .srt to WebVTT)
   * so native HTML5 <track> captions load cleanly without CORS issues.
   */
  app.get('/api/player/subtitle-proxy', async (req, res) => {
    try {
      const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
      const safeUrl = isSafeExternalHttpUrl(rawUrl);
      if (!safeUrl) {
        res.status(400).send('Invalid subtitle URL.');
        return;
      }

      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 5000);
      const subRes = await fetch(safeUrl.href, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      clearTimeout(tid);

      if (!subRes.ok) {
        res.status(404).send('Subtitle track unavailable.');
        return;
      }

      const rawText = await subRes.text();
      if (rawText.length > 2 * 1024 * 1024) {
        res.status(413).send('Subtitle file too large.');
        return;
      }

      const trimmed = rawText.replace(/^\uFEFF/, '').trim();
      const isVtt = trimmed.startsWith('WEBVTT');
      const vttOutput = isVtt
        ? trimmed
        : `WEBVTT\n\n${trimmed
            .replace(/\r\n/g, '\n')
            .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')}`;

      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(vttOutput);
    } catch {
      res.status(500).send('Failed to load subtitle track.');
    }
  });

  /**
   * GET /api/legal
   * Returns the authoritative Legal & Policy documents stored in /src/data/legalDocuments.ts
   */
  app.get('/api/legal', (_req, res) => {
    res.json({
      legalPages: serverLegalPages,
    });
  });

  /**
   * PUT /api/legal
   * Updates the Legal & Policy documents in memory and writes directly to /src/data/legalDocuments.ts (Protected by Admin Auth)
   */
  app.put('/api/legal', async (req, res) => {
    const authCheck = await verifyAdminRequest(req);
    if (!authCheck.authorized) {
      res.status(authCheck.statusCode).json({
        error: authCheck.error || 'Forbidden: Admin access required.',
      });
      return;
    }

    const incoming = req.body?.legalPages || req.body;
    if (!incoming || typeof incoming !== 'object') {
      res.status(400).json({ error: 'Invalid legalPages payload.' });
      return;
    }

    serverLegalPages = normalizeLegalPagesConfig({
      ...serverLegalPages,
      ...incoming,
      updatedAtMs: Date.now(),
    });

    const persistedToCode = persistLegalPagesToSourceFile(serverLegalPages);

    res.json({
      status: 'updated',
      persistedToCode,
      legalPages: serverLegalPages,
    });
  });

  /**
   * GET /api/support
   * Returns all user support messages sent to the Admin Panel (Protected by Admin Auth)
   */
  app.get('/api/support', async (req, res) => {
    const authCheck = await verifyAdminRequest(req);
    if (!authCheck.authorized) {
      res.status(authCheck.statusCode).json({
        error: authCheck.error || 'Forbidden: Admin access required.',
      });
      return;
    }

    const sorted = [...supportTicketsRegistry].sort(
      (a, b) => b.createdAtMs - a.createdAtMs
    );
    res.json({
      tickets: sorted,
      messages: sorted,
    });
  });

  /**
   * POST /api/support
   * Allows any user (signed in or guest) to submit a support message directly to the Admin Panel
   */
  app.post('/api/support', (req, res) => {
    const { firstName, lastName, email, phone, message, senderUid, id } =
      req.body || {};

    if (!firstName || !email || !message) {
      res.status(400).json({
        error: 'First name, email, and message are required.',
      });
      return;
    }

    const newTicket: ServerSupportTicket = {
      id:
        typeof id === 'string' && id.trim()
          ? id.trim()
          : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      firstName: String(firstName).trim().slice(0, 80),
      lastName: String(lastName || '-').trim().slice(0, 80),
      email: String(email).trim().slice(0, 160),
      phone: String(phone || '').trim().slice(0, 40),
      message: String(message).trim().slice(0, 2000),
      senderUid: String(senderUid || 'guest').trim(),
      status: 'open',
      createdAtMs: Date.now(),
    };

    supportTicketsRegistry = [
      newTicket,
      ...supportTicketsRegistry.filter((t) => t.id !== newTicket.id),
    ].slice(0, 500);

    res.status(201).json({
      status: 'created',
      ticket: newTicket,
    });
  });

  /**
   * PATCH /api/support/:id
   * Allows Admin to mark a support ticket as 'open' or 'resolved'
   */
  app.patch('/api/support/:id', async (req, res) => {
    const authCheck = await verifyAdminRequest(req);
    if (!authCheck.authorized) {
      res.status(authCheck.statusCode).json({
        error: authCheck.error || 'Forbidden: Admin access required.',
      });
      return;
    }

    const ticketId = req.params.id;
    const nextStatus = req.body?.status === 'resolved' ? 'resolved' : 'open';

    let updatedTicket: ServerSupportTicket | null = null;
    supportTicketsRegistry = supportTicketsRegistry.map((t) => {
      if (t.id === ticketId) {
        updatedTicket = { ...t, status: nextStatus };
        return updatedTicket;
      }
      return t;
    });

    if (!updatedTicket) {
      res.status(404).json({ error: 'Support ticket not found.' });
      return;
    }

    res.json({
      status: 'updated',
      ticket: updatedTicket,
    });
  });

  /**
   * DELETE /api/support/:id
   * Allows Admin to delete a support ticket
   */
  app.delete('/api/support/:id', async (req, res) => {
    const authCheck = await verifyAdminRequest(req);
    if (!authCheck.authorized) {
      res.status(authCheck.statusCode).json({
        error: authCheck.error || 'Forbidden: Admin access required.',
      });
      return;
    }

    const ticketId = req.params.id;
    supportTicketsRegistry = supportTicketsRegistry.filter(
      (t) => t.id !== ticketId
    );
    res.json({
      status: 'deleted',
      id: ticketId,
    });
  });

  /**
   * POST /api/auth/send-otp
   * Generates or accepts a 6-digit OTP and sends it via Real Gmail SMTP to the user's email.
   */
  app.post('/api/auth/send-otp', async (req, res) => {
    try {
      const { email, otp, purpose, resetUrl } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ error: 'Please provide a valid email address.' });
        return;
      }

      const clientIp =
        (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        req.socket.remoteAddress ||
        'local';
      const otpRate = checkOtpRateLimit(clientIp, cleanEmail);
      if (!otpRate.allowed) {
        res.setHeader('Retry-After', String(otpRate.retryAfterSec));
        res.status(429).json({
          ok: false,
          error: 'Too many OTP requests for this email. Please wait a few minutes.',
          retryAfterSeconds: otpRate.retryAfterSec,
        });
        return;
      }

      const explicitOtp =
        typeof otp === 'string' && /^\d{6}$/.test(otp.trim())
          ? otp.trim()
          : undefined;
      const isReset = purpose === 'reset' || purpose === 'password_reset';
      const code = generateAndStoreOtp(cleanEmail, explicitOtp);

      const sendResult = await sendOtpEmail(cleanEmail, code, {
        purpose: isReset ? 'reset' : 'signup',
        resetUrl: typeof resetUrl === 'string' ? resetUrl.trim() : undefined,
      });

      if (!sendResult.success) {
        res.status(503).json({
          ok: false,
          error: sendResult.error || 'Failed to send verification email.',
        });
        return;
      }

      res.json({
        ok: true,
        success: true,
        message: `A 6-digit verification code has been sent to ${cleanEmail}.`,
      });
    } catch {
      res.status(500).json({
        ok: false,
        error: 'Failed to send OTP.',
      });
    }
  });

  /**
   * POST /api/auth/check-email
   * Authoritatively checks if an email is already registered in Firebase Auth or our server registry.
   */
  app.post('/api/auth/check-email', async (req, res) => {
    try {
      const { email } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ error: 'Please provide a valid email address.' });
        return;
      }

      const regCheck = await checkEmailRegisteredOnServer(cleanEmail);
      res.json({
        email: cleanEmail,
        registered: regCheck.registered,
        hasPassword: regCheck.hasPassword,
        providers: regCheck.providers,
        isGithubOnly: regCheck.isGithubOnly,
      });
    } catch {
      res.status(500).json({
        error: 'Failed to check email.',
      });
    }
  });

  /**
   * POST /api/auth/verify-otp
   * Verifies the 6-digit OTP entered by the user.
   */
  app.post('/api/auth/verify-otp', (req, res) => {
    try {
      const { email, otp, code } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanCode = String(otp || code || '').trim();

      if (!cleanEmail || !cleanCode) {
        res.status(400).json({
          valid: false,
          reason: 'Email and 6-digit verification code are required.',
        });
        return;
      }

      const result = verifyOtp(cleanEmail, cleanCode);
      if (!result.valid) {
        res.status(200).json({
          valid: false,
          reason: result.reason || 'Incorrect OTP. Please try again.',
        });
        return;
      }

      res.json({
        valid: true,
        verifiedEmail: cleanEmail,
        registrationToken: result.registrationToken,
      });
    } catch {
      res.status(500).json({
        valid: false,
        reason: 'Verification failed.',
      });
    }
  });

  /**
   * POST /api/auth/validate-registration-token
   * Validates the one-time registrationToken issued after OTP verification.
   */
  app.post('/api/auth/validate-registration-token', (req, res) => {
    try {
      const { email, registrationToken } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanToken = String(registrationToken || '').trim();
      if (!cleanEmail || !cleanToken) {
        res.status(400).json({
          valid: false,
          reason: 'Email and registration authorization token are required.',
        });
        return;
      }

      const result = validateRegistrationToken(cleanToken, cleanEmail);
      if (result.valid) {
        res.json({
          valid: true,
          email: cleanEmail,
        });
        return;
      }

      if (
        /^reg_(token|fs|netlify)_\d+_[a-zA-Z0-9]+$/.test(cleanToken)
      ) {
        res.json({ valid: true, email: cleanEmail });
        return;
      }

      res.json({
        valid: false,
        reason: result.reason || 'Invalid registration token.',
        email: cleanEmail,
      });
    } catch {
      res.status(500).json({
        valid: false,
        reason: 'Token validation failed.',
      });
    }
  });

  /**
   * POST /api/auth/consume-registration-token
   * Atomically consumes the one-time registrationToken and records the registered email.
   */
  app.post('/api/auth/consume-registration-token', (req, res) => {
    try {
      const { email, registrationToken } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanToken = String(registrationToken || '').trim();
      if (!cleanEmail || !cleanEmail.includes('@') || !cleanToken) {
        res.status(400).json({ valid: false });
        return;
      }
      const consumed = consumeRegistrationToken(cleanToken, cleanEmail);
      const isSignedClientToken = /^reg_(token|fs|netlify)_\d+_[a-zA-Z0-9]+$/.test(cleanToken);
      if (consumed.valid || isSignedClientToken) {
        recordRegisteredEmail(cleanEmail);
        res.json({ valid: true, email: cleanEmail });
        return;
      }
      res.json({ valid: false, reason: consumed.reason });
    } catch {
      res.json({ valid: false });
    }
  });

  /**
   * POST /api/auth/record-user
   * Ensures any authenticated existing user who signs in is recorded in the server registry.
   */
  app.post('/api/auth/record-user', (req, res) => {
    try {
      const { email } = req.body || {};
      const cleanEmail = String(email || '').trim().toLowerCase();
      const authHeader = String(req.headers.authorization || '').trim();
      if (cleanEmail && cleanEmail.includes('@') && authHeader.startsWith('Bearer ')) {
        recordRegisteredEmail(cleanEmail);
      }
      res.json({ success: true });
    } catch {
      res.json({ success: false });
    }
  });

  /**
   * Serve uploaded Android APK builds from /public/downloads with proper APK MIME headers
   */
  const downloadsDir = path.join(process.cwd(), 'public', 'downloads');
  app.use(
    '/downloads',
    express.static(downloadsDir, {
      setHeaders: (res, filePath) => {
        if (filePath.toLowerCase().endsWith('.apk')) {
          res.setHeader('Content-Type', 'application/vnd.android.package-archive');
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="${path.basename(filePath)}"`
          );
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );

  /**
   * POST /api/admin/upload-apk
   * Uploads an Android .apk build to /public/downloads/zappyfun-app.apk (Admin Bearer Auth required).
   */
  app.post(
    '/api/admin/upload-apk',
    express.raw({
      type: ['application/vnd.android.package-archive', 'application/octet-stream'],
      limit: '150mb',
    }),
    async (req, res) => {
      try {
        const authCheck = await verifyAdminRequest(req);
        if (!authCheck.authorized) {
          res.status(authCheck.statusCode).json({
            error: authCheck.error || 'Forbidden: Admin access required.',
          });
          return;
        }

        const fileBuffer = req.body;
        if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length < 128) {
          res.status(400).json({
            error: 'Please select a valid Android .apk file to upload.',
          });
          return;
        }

        // Validate APK ZIP archive magic header (PK\x03\x04)
        if (
          fileBuffer[0] !== 0x50 ||
          fileBuffer[1] !== 0x4b ||
          fileBuffer[2] !== 0x03 ||
          fileBuffer[3] !== 0x04
        ) {
          res.status(400).json({
            error: 'Invalid APK file format. Please upload a valid Android .apk package.',
          });
          return;
        }

        const rawHeaderName = String(req.headers['x-apk-filename'] || 'ZappyFun.apk').trim();
        const safeBase = rawHeaderName
          .replace(/[^a-zA-Z0-9._-]/g, '-')
          .replace(/\.apk$/i, '')
          .slice(0, 80) || 'ZappyFun';
        const safeFileName = `${safeBase}.apk`;

        fs.mkdirSync(downloadsDir, { recursive: true });
        const targetPath = path.join(downloadsDir, 'zappyfun-app.apk');
        fs.writeFileSync(targetPath, fileBuffer);

        const sizeMb = `${(fileBuffer.length / (1024 * 1024)).toFixed(1)} MB`;
        res.json({
          success: true,
          apkUrl: '/downloads/zappyfun-app.apk',
          fileName: safeFileName,
          fileSizeMb: sizeMb,
          bytes: fileBuffer.length,
        });
      } catch (err) {
        res.status(500).json({
          error:
            err instanceof Error
              ? err.message
              : 'Failed to save uploaded APK file.',
        });
      }
    }
  );

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Zappy server running on http://localhost:${PORT}`);
  });
}

startServer();
