import React, { useState, useEffect, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  X,
  ShieldCheck,
  Plus,
  Trash2,
  Film,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  LogIn,
  Image as ImageIcon,
  Play,
  Edit3,
  Users,
  MessageSquare,
  Mail,
  Phone,
  Clock,
  Eye,
  ExternalLink,
  Database,
  Copy,
  FileText,
  Save,
  Upload,
  Hash,
  Calendar,
  Link2,
  Smartphone,
  Download,
} from 'lucide-react';
import { User } from 'firebase/auth';
import {
  doc,
  setDoc,
  deleteDoc,
  serverTimestamp,
  getDoc,
  getDocs,
  collection,
  writeBatch,
} from 'firebase/firestore';
import {
  db,
  ADMIN_EMAIL,
  isUserAdmin,
  signInWithEmail,
  sendPasswordReset,
  signInWithGithub,
  getFriendlyAuthErrorMessage,
  handleFirestoreError,
  OperationType,
  ACTIVE_FIREBASE_PROJECT_ID,
} from '../firebase';
import {
  DirectAudioSource,
  DirectStreamQuality,
  DirectSubtitleTrack,
  DubbedAudioTrack,
  Genre,
  MediaItem,
  PersonCredit,
  SupportMessageItem,
  TMDBMediaType,
} from '../types/media';
import { ALL_GENRES } from '../data/catalog';
import {
  createPosterDataUri,
  createBackdropDataUri,
} from '../utils/artworkGenerator';
import {
  VideoPlayer,
  buildDefaultDubbedTracksForItem,
} from './VideoPlayer';
import {
  LegalPagesConfig,
  LegalPageContent,
  DEFAULT_LEGAL_PAGES,
  OFFICIAL_CONTACT_EMAIL,
  normalizeLegalPagesConfig,
} from './InfoModal';
import {
  AndroidApkConfig,
  DEFAULT_ANDROID_APK_CONFIG,
  normalizeAndroidApkConfig,
  normalizeDirectApkDownloadUrl,
} from '../types/androidApk';
import { safeApiFetchJson } from '../utils/apiClient';

const LOGO_ASSET_URL =
  '/assets/aistudio/20261023_170257_6e6b6602.png';

export const ZAPPYFUN_FIRESTORE_RULES_SNIPPET = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if false;
    }
    function isSignedIn() {
      return request.auth != null;
    }
    function isVerifiedUser() {
      return isSignedIn() && request.auth.token.email_verified == true;
    }
    function isAdmin() {
      return isSignedIn() && (
        (request.auth.token.email_verified == true && (
          request.auth.token.email == 'pawarayushai1@gmail.com' ||
          request.auth.token.email == 'admin@zappy.app'
        )) ||
        exists(/databases/$(database)/documents/admins/$(request.auth.uid))
      );
    }
    match /catalog/{mediaId} {
      allow get: if resource.data.visibility == 'public' || isAdmin();
      allow list: if true;
      allow create, update, delete: if isAdmin();
    }
    match /watchlists/{watchlistDocId} {
      allow get, list, delete: if isVerifiedUser() && (resource.data.ownerId == request.auth.uid || isAdmin());
      allow create: if isVerifiedUser() && request.resource.data.ownerId == request.auth.uid;
      allow update: if false;
    }
    match /support_messages/{messageId} {
      allow get, list: if isAdmin();
      allow create: if isVerifiedUser() && request.resource.data.senderUid == request.auth.uid;
      allow update, delete: if isVerifiedUser() && isAdmin();
    }
    match /ui_config/{configId} {
      allow get: if true;
      allow list: if false;
      allow create, update, delete: if isAdmin();
    }
    match /ui_overrides/{overrideId} {
      allow get: if true;
      allow list: if false;
      allow create, update, delete: if isAdmin();
    }
    match /admins/{adminUid} {
      allow get: if isVerifiedUser() && (request.auth.uid == adminUid || isAdmin());
      allow list, create, update, delete: if false;
    }
  }
}`;

interface BatchLinkResultItem {
  index: number;
  rawInput: string;
  status: 'pending' | 'extracting' | 'extracted' | 'published' | 'error';
  errorText?: string;
  extractedData?: any;
  draftItem?: MediaItem;
}

interface AdminStudioModalProps {
  isOpen: boolean;
  currentUser: User | null;
  prefillMedia?: MediaItem | null;
  catalog: MediaItem[];
  supportMessages?: SupportMessageItem[];
  initialTab?: 'catalog' | 'support' | 'legal' | 'apk';
  legalPages?: LegalPagesConfig;
  onSaveLegalPages?: (nextLegal: LegalPagesConfig) => Promise<void> | void;
  androidApk?: AndroidApkConfig;
  onSaveAndroidApk?: (nextApk: AndroidApkConfig) => Promise<void> | void;
  heroBatchInfo?: {
    activeBatchNumber: number;
    totalBatches: number;
    hoursUntilNextBatch: number;
    currentHeroMovies: MediaItem[];
  };
  onAdvanceHeroBatch?: () => Promise<void> | void;
  onResetHeroCycleNow?: () => Promise<void> | void;
  onUpdateSupportStatus?: (
    msg: SupportMessageItem,
    nextStatus: 'open' | 'resolved'
  ) => Promise<void>;
  onDeleteSupportMessage?: (msg: SupportMessageItem) => Promise<void>;
  onClose: () => void;
  onSelectMediaToWatch?: (item: MediaItem) => void;
  onPreviewDraftInApp?: (draftItem: MediaItem) => void;
}

/**
 * Checks if a candidate movie already exists in the catalog to prevent duplicate uploads.
 * Matches by doc ID, TMDB ID, normalized title, or JustWatch URL.
 */
export function findDuplicateMovie(
  candidate: {
    id?: string;
    title?: string;
    tmdbId?: number | string | null;
    justWatchUrl?: string;
  },
  catalogList: MediaItem[],
  currentEditId?: string | null
): MediaItem | undefined {
  if (!candidate || !catalogList || catalogList.length === 0) return undefined;
  const normTitle = (candidate.title || '').trim().toLowerCase();
  const candTmdb = Number(candidate.tmdbId) || 0;
  const candJw = (candidate.justWatchUrl || '').trim().toLowerCase();
  const candId = (candidate.id || '').trim().toLowerCase();

  return catalogList.find((item) => {
    // If editing existing movie, skip self
    if (currentEditId && item.id === currentEditId) {
      return false;
    }
    // Check if doc ID matches
    if (candId && item.id.toLowerCase() === candId) {
      return true;
    }
    // Check if real TMDB ID matches (excluding fallback dummy id 157336 unless title matches)
    const itemTmdb = Number(item.tmdbId) || 0;
    if (candTmdb > 0 && candTmdb !== 157336 && itemTmdb === candTmdb) {
      return true;
    }
    // Check if normalized title matches
    if (normTitle && item.title.trim().toLowerCase() === normTitle) {
      return true;
    }
    // Check if JustWatch URL matches
    if (
      candJw &&
      item.justWatchUrl &&
      item.justWatchUrl.trim().toLowerCase() === candJw
    ) {
      return true;
    }
    return false;
  });
}

/**
 * Builds the Vidly.pro embed URL for a Movie or TV Show using the numeric TMDb ID.
 */
export function parseOrBuildCineSrcUrl(
  rawInput: string,
  fallbackType: TMDBMediaType,
  fallbackTmdbId: number
): {
  embedUrl: string;
  detectedType: TMDBMediaType;
  detectedTmdbId: number;
} {
  const trimmed = rawInput.trim();
  const streamRegex =
    /(?:https?:\/\/)?(?:www\.)?(?:vidly\.pro|embedmaster\.link|embedmaster\.com|cinesrc\.st|vidlink\.pro)(?:\/embed)?\/(movie|tv|series|show)\/(tt\d+|\d+)/i;

  const cleanFallbackTmdb =
    Number.isInteger(fallbackTmdbId) &&
    fallbackTmdbId > 0 &&
    fallbackTmdbId !== 10000
      ? fallbackTmdbId
      : 0;

  const match = trimmed.match(streamRegex);
  if (match) {
    const rawType = match[1].toLowerCase();
    const detectedType: TMDBMediaType =
      rawType === 'tv' || rawType === 'series' || rawType === 'show'
        ? 'tv'
        : 'movie';
    const rawId = match[2];
    const isImdb = /^tt\d+$/i.test(rawId);
    const detectedTmdbId = isImdb
      ? cleanFallbackTmdb || 157336
      : Number(rawId) || cleanFallbackTmdb || 157336;
    const embedUrl =
      detectedType === 'tv'
        ? `https://vidly.pro/tv/${detectedTmdbId}/1/1`
        : `https://vidly.pro/movie/${detectedTmdbId}`;
    return {
      embedUrl,
      detectedType,
      detectedTmdbId,
    };
  }

  const finalTmdbId = cleanFallbackTmdb || 157336;
  const embedUrl =
    fallbackType === 'tv'
      ? `https://vidly.pro/tv/${finalTmdbId}/1/1`
      : `https://vidly.pro/movie/${finalTmdbId}`;
  return {
    embedUrl,
    detectedType: fallbackType,
    detectedTmdbId: finalTmdbId,
  };
}

/**
 * Parses up to 500 TMDB Movie IDs from line-separated, comma-separated,
 * space-separated, or mixed input (also extracts IDs from themoviedb.org/vidly URLs or tmdb:12345).
 */
function parseBulkTmdbIds(rawText: string): {
  ids: number[];
  invalidTokens: string[];
} {
  if (!rawText || !rawText.trim()) {
    return { ids: [], invalidTokens: [] };
  }

  const tokens = rawText
    .split(/[\n\r,;\t|\s]+/)
    .map((t) => t.replace(/^["'`#]+|["'`.,;]+$/g, '').trim())
    .filter(Boolean);

  const ids: number[] = [];
  const seen = new Set<number>();
  const invalidTokens: string[] = [];

  for (const token of tokens) {
    let extractedNum: number | null = null;

    if (/^\d{1,8}$/.test(token)) {
      extractedNum = Number(token);
    } else {
      const prefixed = token.match(/^tmdb[:\-\s]*(\d{1,8})$/i);
      const urlMatch = token.match(
        /(?:themoviedb\.org|vidly\.pro|vidlink\.pro|vidsrc\.cc|embedmaster\.link|autoembed\.co|\/embed|\/player)\/(?:v2\/embed\/)?movie\/(?:tmdb\/)?(\d{1,8})/i
      );
      const matched = prefixed?.[1] || urlMatch?.[1];
      if (matched) {
        extractedNum = Number(matched);
      }
    }

    if (
      extractedNum !== null &&
      Number.isInteger(extractedNum) &&
      extractedNum >= 1 &&
      extractedNum <= 99_999_999
    ) {
      if (!seen.has(extractedNum)) {
        seen.add(extractedNum);
        ids.push(extractedNum);
      }
      if (ids.length >= 500) break;
    } else if (invalidTokens.length < 6) {
      invalidTokens.push(token.slice(0, 24));
    }
  }

  return { ids, invalidTokens };
}

const RESERVED_NON_TITLE_PATHS = new Set([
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

/**
 * Formats Bulk JustWatch input in real time as the user types or pastes:
 * - Replaces spaces inside movie names with `-` automatically (e.g. "Pushpa the rule part 2" -> "pushpa-the-rule-part-2")
 * - Never inserts `-` immediately before or after a comma `,` or newline `\n`
 *   (e.g. "Pushpa the rule part 2 , dhurandhara the revenge" -> "pushpa-the-rule-part-2, dhurandhara-the-revenge")
 * - Leaves full `https://...` URLs untouched.
 */
function formatBulkJustWatchInput(rawText: string, isPaste = false): string {
  if (!rawText) return '';

  const normalized = rawText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const formattedLines = lines.map((line, lineIdx) => {
    const isLastLine = lineIdx === lines.length - 1;

    // Preserve full URLs untouched
    if (/https?:\/\//i.test(line)) {
      return line;
    }

    const segments = line.split(',');
    return segments
      .map((seg, segIdx) => {
        const isLastSegmentOverall = isLastLine && segIdx === segments.length - 1;
        const isFinishedSegment = isPaste || !isLastSegmentOverall;

        if (isFinishedSegment) {
          const trimmed = seg.trim();
          if (!trimmed) return '';
          const cleaned = trimmed
            .replace(/['’]/g, '')
            .replace(/[ \t]+/g, '-')
            .replace(/-{2,}/g, '-')
            .replace(/^-+|-+$/g, '')
            .toLowerCase();
          return segIdx > 0 ? ` ${cleaned}` : cleaned;
        }

        // Active segment currently being typed at the end
        const hasLeadingSpaceAfterComma = segIdx > 0 && /^[ \t]+/.test(seg);
        const body = seg.replace(/^[ \t]+/, '');

        if (!body) {
          return hasLeadingSpaceAfterComma ? ' ' : '';
        }

        const formattedBody = body
          .replace(/['’]/g, '')
          .replace(/[ \t]+/g, '-')
          .replace(/-{2,}/g, '-')
          .replace(/^-+/, '')
          .toLowerCase();

        return `${hasLeadingSpaceAfterComma ? ' ' : ''}${formattedBody}`;
      })
      .join(',');
  });

  return formattedLines.join('\n');
}

/**
 * Parses up to 500 JustWatch movie slugs, titles, or full links from line-separated
 * or comma-separated input. Automatically prepends `https://www.justwatch.com/{region}/movie/`
 * when only a movie slug or name is typed, while keeping full URLs as-is.
 */
function parseBulkJustWatchLinks(
  rawText: string,
  defaultRegion = 'in'
): string[] {
  if (!rawText || !rawText.trim()) return [];
  const safeRegion =
    /^[a-z]{2}$/i.test(defaultRegion.trim())
      ? defaultRegion.trim().toLowerCase()
      : 'in';

  const rawLines = rawText
    .split(/[\n\r,]+/)
    .map((line) => line.replace(/^["'`\s]+|["'`.,;\s]+$/g, '').trim())
    .filter(Boolean);

  const unique: string[] = [];
  const seen = new Set<string>();

  for (const entry of rawLines) {
    // Support space-separated URLs pasted on one line
    const urlMatches = entry.match(/https?:\/\/[^\s]+/gi);
    const candidates = urlMatches && urlMatches.length > 0 ? urlMatches : [entry];

    for (const rawCandidate of candidates) {
      const cleaned = rawCandidate.replace(/[)\]>.,;'"`]+$/g, '').trim();
      if (!cleaned) continue;

      let resolvedUrl = '';

      if (/justwatch\.com/i.test(cleaned)) {
        try {
          const parsed = new URL(
            cleaned.startsWith('http') ? cleaned : `https://${cleaned}`
          );
          const segments = parsed.pathname.split('/').filter(Boolean);
          const lastSeg = (segments[segments.length - 1] || '').toLowerCase();
          if (segments.length < 2 || RESERVED_NON_TITLE_PATHS.has(lastSeg)) {
            continue;
          }
          resolvedUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
        } catch {
          continue;
        }
      } else if (!/^https?:\/\//i.test(cleaned)) {
        const trimmedPath = cleaned.replace(/^\/+|\/+$/g, '');
        if (/^[a-z]{2}\/(?:movie|tv-show)\/.+/i.test(trimmedPath)) {
          resolvedUrl = `https://www.justwatch.com/${trimmedPath}`;
        } else if (/^(?:movie|tv-show)\/.+/i.test(trimmedPath)) {
          resolvedUrl = `https://www.justwatch.com/${safeRegion}/${trimmedPath}`;
        } else {
          const slug = trimmedPath
            .toLowerCase()
            .replace(/['’]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
          if (slug.length >= 1 && !RESERVED_NON_TITLE_PATHS.has(slug)) {
            resolvedUrl = `https://www.justwatch.com/${safeRegion}/movie/${slug}`;
          }
        }
      }

      if (resolvedUrl) {
        const key = resolvedUrl.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          unique.push(resolvedUrl);
        }
      }

      if (unique.length >= 500) break;
    }
    if (unique.length >= 500) break;
  }

  return unique;
}

/**
 * Browser-side fallback resolver for TMDB Movie IDs when a static host returns HTML
 * for /api/tmdb/extract (e.g. before Netlify Functions are deployed).
 */
async function extractTmdbMovieDirectBrowserFallback(
  tmdbId: number
): Promise<any | null> {
  const fetchPublicMeta = async () => {
    try {
      const ctrl = new AbortController();
      const tid = window.setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(
        `https://94c8cb9f702d-tmdb-addon.baby-beamup.club/meta/movie/tmdb:${tmdbId}.json`,
        { signal: ctrl.signal }
      );
      window.clearTimeout(tid);
      if (!res.ok) return null;
      const json = await res.json();
      const meta = json?.meta;
      if (!meta?.name) return null;
      const directors: string[] = Array.isArray(meta.director)
        ? meta.director.map((x: unknown) => String(x || '').trim()).filter(Boolean)
        : [];
      const cast: string[] = Array.isArray(meta.cast)
        ? meta.cast.map((x: unknown) => String(x || '').trim()).filter(Boolean).slice(0, 10)
        : [];
      const yearMatch = String(meta.year || meta.released || '').match(/\b(19\d{2}|20\d{2})\b/);
      const releaseYear = yearMatch ? Number(yearMatch[1]) : 2024;
      const runtimeMatch = String(meta.runtime || '').match(/(\d+)/);
      return {
        source: 'tmdb_browser_fallback',
        title: String(meta.name).trim(),
        releaseYear,
        synopsis: String(meta.description || '').trim(),
        tagline: `Watch ${String(meta.name).trim()} (${releaseYear})`,
        durationMinutes: runtimeMatch ? Number(runtimeMatch[1]) : 120,
        maturityRating: 'PG-13',
        genres: Array.isArray(meta.genres) && meta.genres.length > 0 ? meta.genres.slice(0, 5) : ['Drama'],
        mediaType: 'movie',
        tmdbId,
        imdbId: typeof meta.imdb_id === 'string' ? meta.imdb_id : undefined,
        popularScore: Math.min(99, Math.max(60, Math.round((Number(meta.imdbRating) || 8.0) * 10))),
        posterUrl: typeof meta.poster === 'string' ? meta.poster : undefined,
        backdropUrl: typeof meta.background === 'string' ? meta.background : meta.poster,
        directorOrCreator: directors.join(', ') || 'Featured Creator',
        cast: cast.length > 0 ? cast : ['Featured Cast'],
        credits: [],
        dubbedTracks: [],
        justWatchUrl: '',
      };
    } catch {
      return null;
    }
  };

  const fetchWikidataCinemeta = async () => {
    try {
      const sparql = `SELECT (SAMPLE(?lEn) AS ?tEn) (SAMPLE(?lMul) AS ?tMul) (SAMPLE(?imdb) AS ?imdbId) (MIN(YEAR(?pub)) AS ?yr) WHERE { ?item wdt:P4947 "${tmdbId}". OPTIONAL { ?item rdfs:label ?lEn . FILTER(LANG(?lEn) = "en") } OPTIONAL { ?item rdfs:label ?lMul . FILTER(LANG(?lMul) = "mul") } OPTIONAL { ?item wdt:P345 ?imdb. } OPTIONAL { ?item wdt:P577 ?pub. } }`;
      const ctrl = new AbortController();
      const tid = window.setTimeout(() => ctrl.abort(), 5500);
      const wdRes = await fetch(
        `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
        {
          signal: ctrl.signal,
          headers: { Accept: 'application/sparql-results+json' },
        }
      );
      window.clearTimeout(tid);
      if (!wdRes.ok) return null;
      const wdJson = await wdRes.json();
      const row = wdJson?.results?.bindings?.[0];
      const rawLabel = String(row?.tEn?.value || row?.tMul?.value || '').trim();
      const imdbId =
        typeof row?.imdbId?.value === 'string' && /^tt\d+$/i.test(row.imdbId.value)
          ? row.imdbId.value
          : undefined;
      let cmMeta: any = null;
      if (imdbId) {
        try {
          const cmRes = await fetch(
            `https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`
          );
          if (cmRes.ok) {
            const cmJson = await cmRes.json();
            cmMeta = cmJson?.meta || null;
          }
        } catch {
          // Ignore Cinemeta errors
        }
      }
      const title =
        (typeof cmMeta?.name === 'string' && cmMeta.name.trim()) ||
        (rawLabel && !/^Q\d+$/.test(rawLabel) ? rawLabel : '');
      if (!title) return null;
      const yearMatch = String(cmMeta?.year || row?.yr?.value || '').match(/\b(19\d{2}|20\d{2})\b/);
      const releaseYear = yearMatch ? Number(yearMatch[1]) : 2024;
      const runtimeMatch = String(cmMeta?.runtime || '').match(/(\d+)/);
      return {
        source: 'wikidata_browser_fallback',
        title,
        releaseYear,
        synopsis: String(cmMeta?.description || '').trim(),
        tagline: `Watch ${title} (${releaseYear})`,
        durationMinutes: runtimeMatch ? Number(runtimeMatch[1]) : 120,
        maturityRating: 'PG-13',
        genres: Array.isArray(cmMeta?.genres) && cmMeta.genres.length > 0 ? cmMeta.genres.slice(0, 5) : ['Drama'],
        mediaType: 'movie',
        tmdbId,
        imdbId,
        popularScore: Math.min(99, Math.max(60, Math.round((Number(cmMeta?.imdbRating) || 8.0) * 10))),
        posterUrl: typeof cmMeta?.poster === 'string' ? cmMeta.poster : undefined,
        backdropUrl: typeof cmMeta?.background === 'string' ? cmMeta.background : cmMeta?.poster,
        directorOrCreator: Array.isArray(cmMeta?.director) ? cmMeta.director.join(', ') : 'Featured Creator',
        cast: Array.isArray(cmMeta?.cast) && cmMeta.cast.length > 0 ? cmMeta.cast.slice(0, 10) : ['Featured Cast'],
        credits: [],
        dubbedTracks: [],
        justWatchUrl: '',
      };
    } catch {
      return null;
    }
  };

  const [a, b] = await Promise.all([fetchPublicMeta(), fetchWikidataCinemeta()]);
  return a || b;
}

function buildMediaItemFromExtractedData(extracted: any): {
  item: MediaItem;
  serializedCredits: string;
} {
  // ZappyFun is strictly a movies-only platform
  const finalMediaType: TMDBMediaType = 'movie';
  const rawTitle = String(extracted.title || 'Untitled').trim().slice(0, 200);
  const slugFallback = rawTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

  const isInterstellar = rawTitle.toLowerCase().includes('interstellar');
  const rawTmdbNum = Number(extracted.tmdbId) || 0;
  const hasRealTmdbId =
    rawTmdbNum > 0 && (rawTmdbNum !== 157336 || isInterstellar);

  let finalTmdbId = hasRealTmdbId ? rawTmdbNum : 0;
  if (!finalTmdbId) {
    if (extracted.imdbId && /^tt\d+$/i.test(String(extracted.imdbId))) {
      finalTmdbId =
        Number(String(extracted.imdbId).replace(/\D/g, '').replace(/^0+/, '')) ||
        900000;
    } else {
      let hash = 0;
      const seedStr = `${finalMediaType}:${slugFallback}:${extracted.releaseYear || 2024}`;
      for (let i = 0; i < seedStr.length; i++) {
        hash = (hash * 31 + seedStr.charCodeAt(i)) % 90000000;
      }
      finalTmdbId = 10000000 + Math.abs(hash);
    }
  }

  const streamTmdbId = finalTmdbId > 0 ? finalTmdbId : 157336;
  const finalEmbedUrl = `https://vidly.pro/movie/${streamTmdbId}`;

  const idToken = hasRealTmdbId
    ? String(finalTmdbId)
    : extracted.imdbId
    ? String(extracted.imdbId).toLowerCase()
    : `${slugFallback}-${extracted.releaseYear || 2024}`;

  const docId = `${finalMediaType}-${idToken}`
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .slice(0, 120);

  const safeTagline = String(
    extracted.tagline || `Watch ${rawTitle} in 4K UHD`
  )
    .trim()
    .slice(0, 300);
  const safeSynopsis = String(
    extracted.synopsis || `Stream ${rawTitle} in 4K UHD.`
  )
    .trim()
    .slice(0, 2000);
  const safeDirector = String(
    extracted.directorOrCreator || 'Featured Creator'
  )
    .trim()
    .slice(0, 160);

  const safeCast: string[] = Array.isArray(extracted.cast)
    ? extracted.cast
        .map((c: string) => String(c).trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 10)
    : ['Featured Cast'];
  if (safeCast.length === 0) safeCast.push('Featured Cast');

  const safeGenres: Genre[] =
    Array.isArray(extracted.genres) && extracted.genres.length > 0
      ? extracted.genres.slice(0, 6)
      : ['Drama'];

  const rawCreditsList: PersonCredit[] = Array.isArray(extracted.credits)
    ? extracted.credits.slice(0, 14)
    : [];

  let serializedCredits = '[]';
  try {
    const compactCredits = rawCreditsList.map((c) => ({
      name: String(c.name || '').slice(0, 80),
      role: c.role === 'DIRECTOR' ? 'DIRECTOR' : 'ACTOR',
      characterName: String(c.characterName || '').slice(0, 80),
      imageUrl: String(c.imageUrl || '').slice(0, 900),
    }));
    const rawJson = JSON.stringify(compactCredits);
    serializedCredits = rawJson.length <= 14800 ? rawJson : '[]';
  } catch {
    serializedCredits = '[]';
  }

  const fallbackSeed: Omit<MediaItem, 'posterUrl' | 'backdropUrl'> = {
    id: docId,
    tmdbId: Math.max(1, Math.round(finalTmdbId)),
    mediaType: finalMediaType,
    title: rawTitle,
    tagline: safeTagline,
    synopsis: safeSynopsis,
    contentType: 'movie',
    genres: safeGenres,
    releaseYear: Math.min(
      2100,
      Math.max(1900, Math.round(Number(extracted.releaseYear) || 2024))
    ),
    durationMinutes: Math.min(
      1000,
      Math.max(1, Math.round(Number(extracted.durationMinutes) || 120))
    ),
    maturityRating: extracted.maturityRating || 'PG-13',
    directorOrCreator: safeDirector,
    cast: safeCast,
    credits: rawCreditsList,
    cinesrcEmbedUrl: finalEmbedUrl.slice(0, 1024),
    justWatchUrl: String(extracted.justWatchUrl || '').slice(0, 1024),
    featured: true,
    popularScore: Math.min(
      100,
      Math.max(1, Math.round(Number(extracted.popularScore) || 92))
    ),
    availabilityStatus: 'playable_demo',
    availabilityNote: '4K UHD · Instant Stream',
    visualTheme: {
      primaryHex: '#1A1625',
      secondaryHex: '#251E35',
      accentHex: '#B892FF',
      motif: 'horizon',
    },
  };

  const item: MediaItem = {
    ...fallbackSeed,
    backdropUrl: (
      String(extracted.backdropUrl || '').trim() ||
      String(extracted.posterUrl || '').trim() ||
      createBackdropDataUri(fallbackSeed)
    ).slice(0, 2048),
    posterUrl: (
      String(extracted.posterUrl || '').trim() ||
      String(extracted.backdropUrl || '').trim() ||
      createPosterDataUri(fallbackSeed)
    ).slice(0, 2048),
  };

  const resolvedDubs: DubbedAudioTrack[] =
    Array.isArray(extracted.dubbedTracks) && extracted.dubbedTracks.length > 0
      ? extracted.dubbedTracks.slice(0, 14)
      : buildDefaultDubbedTracksForItem(item);

  item.dubbedTracks = resolvedDubs;
  try {
    const rawDubJson = JSON.stringify(resolvedDubs);
    item.dubbedAudioJson = rawDubJson.length <= 24000 ? rawDubJson : '[]';
  } catch {
    item.dubbedAudioJson = '[]';
  }

  return { item, serializedCredits };
}

export const AdminStudioModal: React.FC<AdminStudioModalProps> = ({
  isOpen,
  currentUser,
  prefillMedia = null,
  catalog,
  supportMessages = [],
  initialTab = 'catalog',
  legalPages = DEFAULT_LEGAL_PAGES,
  onSaveLegalPages,
  androidApk = DEFAULT_ANDROID_APK_CONFIG,
  onSaveAndroidApk,
  heroBatchInfo,
  onAdvanceHeroBatch,
  onResetHeroCycleNow,
  onUpdateSupportStatus,
  onDeleteSupportMessage,
  onClose,
  onSelectMediaToWatch,
  onPreviewDraftInApp,
}) => {
  const isAdmin = isUserAdmin(currentUser?.email, currentUser?.emailVerified);

  const [activeAdminTab, setActiveAdminTab] = useState<
    'catalog' | 'support' | 'legal' | 'apk'
  >(initialTab);

  // Admin Email Sign In State
  const [adminEmailInput, setAdminEmailInput] = useState<string>(ADMIN_EMAIL);
  const [adminPasswordInput, setAdminPasswordInput] = useState<string>('');
  const [isAdminLoggingIn, setIsAdminLoggingIn] = useState<boolean>(false);
  const [isAdminGithubLoading, setIsAdminGithubLoading] = useState<boolean>(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [justWatchUrl, setJustWatchUrl] = useState<string>('');
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Legal & Policies Editor State
  const [legalDraft, setLegalDraft] = useState<LegalPagesConfig>(() =>
    normalizeLegalPagesConfig(legalPages)
  );
  const [activeLegalSection, setActiveLegalSection] = useState<
    'terms' | 'privacy' | 'advertising' | 'disclaimer' | 'about'
  >('terms');
  const [isSavingLegal, setIsSavingLegal] = useState<boolean>(false);

  useEffect(() => {
    if (legalPages) {
      setLegalDraft(normalizeLegalPagesConfig(legalPages));
    }
  }, [legalPages]);

  // Android APK Manager State
  const [apkDraft, setApkDraft] = useState<AndroidApkConfig>(() =>
    normalizeAndroidApkConfig(androidApk)
  );
  const [isSavingApk, setIsSavingApk] = useState<boolean>(false);
  const [isUploadingApkFile, setIsUploadingApkFile] = useState<boolean>(false);
  const apkFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (androidApk) {
      setApkDraft(normalizeAndroidApkConfig(androidApk));
    }
  }, [androidApk]);

  const handleUploadApkFile = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!currentUser || !isAdmin) {
      setErrorMessage(`Only ${ADMIN_EMAIL} can upload Android APK builds.`);
      return;
    }
    if (!file.name.toLowerCase().endsWith('.apk')) {
      setErrorMessage('Please select a valid .apk file.');
      return;
    }
    if (file.size > 150 * 1024 * 1024) {
      setErrorMessage(
        'APK exceeds the 150 MB direct upload limit. Host it on GitHub Releases or Google Drive and paste the link below.'
      );
      return;
    }

    setIsUploadingApkFile(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const idToken = await currentUser.getIdToken();
      const response = await fetch('/api/admin/upload-apk', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/vnd.android.package-archive',
          Authorization: `Bearer ${idToken}`,
          'x-apk-filename': file.name,
        },
        body: file,
      });

      const contentType = response.headers.get('content-type') || '';
      const data = contentType.includes('application/json')
        ? await response.json()
        : null;

      if (!response.ok || !data?.apkUrl) {
        throw new Error(
          data?.error ||
            'Direct file upload is unavailable on static hosting. Paste a GitHub Releases, Google Drive, or direct .apk download URL instead.'
        );
      }

      setApkDraft((prev) => ({
        ...prev,
        enabled: true,
        apkUrl: data.apkUrl,
        fileName: data.fileName || file.name,
        fileSizeMb:
          data.fileSizeMb || `${(file.size / (1024 * 1024)).toFixed(1)} MB`,
      }));
      setStatusMessage(
        `Uploaded ${file.name} (${data.fileSizeMb}). Click "Save & Publish APK" to make it live for visitors!`
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to upload APK file.'
      );
    } finally {
      setIsUploadingApkFile(false);
    }
  };

  const handleSaveAndroidApk = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!currentUser || !isAdmin) {
      setErrorMessage(`Only ${ADMIN_EMAIL} can update Android APK settings.`);
      return;
    }

    const rawUrl = apkDraft.apkUrl.trim();
    const normalizedUrl = normalizeDirectApkDownloadUrl(rawUrl);
    if (rawUrl && !normalizedUrl) {
      setErrorMessage(
        'Please enter a valid https://, http://, or uploaded /downloads/ APK URL.'
      );
      return;
    }
    if (apkDraft.enabled && !normalizedUrl) {
      setErrorMessage(
        'Please upload an .apk file or paste a valid APK download link before enabling downloads.'
      );
      return;
    }

    setIsSavingApk(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const cleaned = normalizeAndroidApkConfig({
        ...apkDraft,
        apkUrl: normalizedUrl,
        updatedAtMs: Date.now(),
      });
      setApkDraft(cleaned);

      if (onSaveAndroidApk) {
        await onSaveAndroidApk(cleaned);
      } else {
        await setDoc(
          doc(db, 'ui_config', 'android_apk'),
          {
            ...cleaned,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      setStatusMessage(
        cleaned.enabled
          ? `Android APK v${cleaned.version} is now live on ZappyFun!`
          : 'Android APK settings saved (currently hidden from visitors).'
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'ui_config/android_apk');
      setErrorMessage(
        `Failed to save Android APK settings: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      setIsSavingApk(false);
    }
  };

  const handleSaveLegalToFirestore = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!currentUser || !isAdmin) {
      setErrorMessage(`Only ${ADMIN_EMAIL} can update legal pages.`);
      return;
    }
    setIsSavingLegal(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const cleaned: LegalPagesConfig = {
        ...legalDraft,
        contactEmail:
          legalDraft.contactEmail
            .trim()
            .replace(/ContactZappyFun@gamil\.com/gi, OFFICIAL_CONTACT_EMAIL) ||
          OFFICIAL_CONTACT_EMAIL,
        updatedAtMs: Date.now(),
      };
      if (onSaveLegalPages) {
        await onSaveLegalPages(cleaned);
      } else {
        await setDoc(
          doc(db, 'ui_config', 'legal_pages'),
          {
            ...cleaned,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      setStatusMessage(
        'Saved Terms, Privacy Policy, Legal Pages & Contact Email to live app!'
      );
    } catch (err) {
      setErrorMessage(
        `Failed to save legal pages: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      setIsSavingLegal(false);
    }
  };

  const updateLegalSectionField = (
    sectionKey: 'terms' | 'privacy' | 'advertising' | 'disclaimer' | 'about',
    field: keyof LegalPageContent,
    value: string
  ) => {
    setLegalDraft((prev) => ({
      ...prev,
      [sectionKey]: {
        ...(prev[sectionKey] || DEFAULT_LEGAL_PAGES[sectionKey]),
        [field]: value,
      },
    }));
  };

  // Single, Bulk, Release-Date & JustWatch Bulk Uploader State
  const [tmdbUploadMode, setTmdbUploadMode] = useState<
    'single' | 'bulk' | 'date' | 'justwatch'
  >('single');
  const [singleTmdbIdInput, setSingleTmdbIdInput] = useState<string>('');
  const [bulkTmdbIdsInput, setBulkTmdbIdsInput] = useState<string>('');
  const [bulkJustWatchInput, setBulkJustWatchInput] = useState<string>('');
  const [justWatchRegion, setJustWatchRegion] = useState<string>('in');
  const [isExtractingSingleTmdb, setIsExtractingSingleTmdb] = useState<boolean>(false);
  const [isTmdbBatchRunning, setIsTmdbBatchRunning] = useState<boolean>(false);
  const [tmdbBatchResults, setTmdbBatchResults] = useState<BatchLinkResultItem[]>([]);
  const [tmdbBatchCompleted, setTmdbBatchCompleted] = useState<number>(0);
  const [tmdbBatchTotal, setTmdbBatchTotal] = useState<number>(0);
  const [visibleTmdbBatchCount, setVisibleTmdbBatchCount] = useState<number>(60);
  const cancelTmdbBatchRef = useRef<boolean>(false);

  // Release Date Range (From -> To) TMDB Discovery State
  const formatLocalIsoDate = (dateObj: Date) => {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };
  const [dateFromInput, setDateFromInput] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return formatLocalIsoDate(d);
  });
  const [dateToInput, setDateToInput] = useState<string>(() =>
    formatLocalIsoDate(new Date())
  );
  const [dateDiscoverLimit, setDateDiscoverLimit] = useState<number>(150);
  const [isDiscoveringByDate, setIsDiscoveringByDate] = useState<boolean>(false);
  const [dateDiscoveredMovies, setDateDiscoveredMovies] = useState<
    Array<{
      tmdbId: number;
      title: string;
      releaseDate: string;
      posterUrl?: string;
    }>
  >([]);
  const [dateSelectedTmdbIds, setDateSelectedTmdbIds] = useState<number[]>([]);
  const [lastDiscoveredRangeLabel, setLastDiscoveredRangeLabel] =
    useState<string>('');

  // Firebase Project Switcher & Security Rules Drawer State
  const [rulesCopied, setRulesCopied] = useState<boolean>(false);
  const [showRulesDrawer, setShowRulesDrawer] = useState<boolean>(false);

  // Movie Form State
  const [mediaType, setMediaType] = useState<TMDBMediaType>('movie');
  const [tmdbIdInput, setTmdbIdInput] = useState<string>('');
  const [cinesrcInput, setCinesrcInput] = useState<string>('');
  const [title, setTitle] = useState<string>('');
  const [tagline, setTagline] = useState<string>('');
  const [synopsis, setSynopsis] = useState<string>('');
  const [selectedGenres, setSelectedGenres] = useState<Genre[]>([
    'Action',
    'Drama',
  ]);
  const [releaseYear, setReleaseYear] = useState<string>('2024');
  const [durationMinutes, setDurationMinutes] = useState<string>('120');
  const [maturityRating, setMaturityRating] = useState<
    'G' | 'PG' | 'PG-13' | 'TV-PG' | 'TV-14'
  >('PG-13');
  const [popularScore, setPopularScore] = useState<number>(92);
  const [directorOrCreator, setDirectorOrCreator] =
    useState<string>('Featured Creator');
  const [castInput, setCastInput] = useState<string>('Lead Cast');
  const [credits, setCredits] = useState<PersonCredit[]>([]);
  const [dubbedTracks, setDubbedTracks] = useState<DubbedAudioTrack[]>([]);
  const [directStreamUrl, setDirectStreamUrl] = useState<string>('');
  const [directQualities, setDirectQualities] = useState<DirectStreamQuality[]>([]);
  const [directAudioSources, setDirectAudioSources] = useState<DirectAudioSource[]>([]);
  const [directSubtitles, setDirectSubtitles] = useState<DirectSubtitleTrack[]>([]);
  const [posterUrl, setPosterUrl] = useState<string>('');
  const [backdropUrl, setBackdropUrl] = useState<string>('');
  const [extraBackdrops, setExtraBackdrops] = useState<string[]>([]);
  const [featured, setFeatured] = useState<boolean>(true);

  // Live Preview Modal State inside Admin Studio
  const [showLivePreview, setShowLivePreview] = useState<boolean>(false);
  const [visibleAdminCatalogCount, setVisibleAdminCatalogCount] =
    useState<number>(24);
  const [adminCatalogFilter, setAdminCatalogFilter] = useState<string>('');

  const filteredAdminCatalog = useMemo(() => {
    const q = adminCatalogFilter.trim().toLowerCase();
    if (!q) return catalog;
    return catalog.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        String(item.releaseYear).includes(q) ||
        item.genres.some((g) => g.toLowerCase().includes(q))
    );
  }, [catalog, adminCatalogFilter]);

  const formRef = useRef<HTMLFormElement>(null);

  // Parse up to 500 line-separated or comma-separated TMDB IDs
  const parsedTmdbBulk = useMemo(
    () => parseBulkTmdbIds(bulkTmdbIdsInput),
    [bulkTmdbIdsInput]
  );

  // Parse up to 500 JustWatch movie slugs, titles, or full links
  const parsedJustWatchLinks = useMemo(
    () => parseBulkJustWatchLinks(bulkJustWatchInput, justWatchRegion),
    [bulkJustWatchInput, justWatchRegion]
  );

  const existingCatalogTmdbSet = useMemo(() => {
    const set = new Set<number>();
    for (const m of catalog) {
      const idNum = Number(m.tmdbId);
      if (idNum > 0 && idNum !== 10000) {
        set.add(idNum);
      }
    }
    return set;
  }, [catalog]);

  const existingCatalogJwSet = useMemo(() => {
    const set = new Set<string>();
    for (const m of catalog) {
      const jw = (m.justWatchUrl || '').trim().toLowerCase().replace(/\/+$/, '');
      if (jw) set.add(jw);
    }
    return set;
  }, [catalog]);

  const justWatchAlreadyInCatalogCount = useMemo(
    () =>
      parsedJustWatchLinks.filter((link) =>
        existingCatalogJwSet.has(link.trim().toLowerCase().replace(/\/+$/, ''))
      ).length,
    [parsedJustWatchLinks, existingCatalogJwSet]
  );

  const tmdbBulkAlreadyInCatalogCount = useMemo(
    () =>
      parsedTmdbBulk.ids.filter((id) => existingCatalogTmdbSet.has(id)).length,
    [parsedTmdbBulk.ids, existingCatalogTmdbSet]
  );

  const tmdbBatchReadyCount = useMemo(
    () =>
      tmdbBatchResults.filter(
        (entry) => entry.status === 'extracted' && entry.draftItem
      ).length,
    [tmdbBatchResults]
  );

  useEffect(() => {
    if (isOpen) {
      setActiveAdminTab(initialTab);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (prefillMedia) {
      populateFormFromItem(prefillMedia);
      setActiveAdminTab('catalog');
    }
  }, [prefillMedia]);

  const handleAdminEmailSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsAdminLoggingIn(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await signInWithEmail(adminEmailInput.trim(), adminPasswordInput);
      setStatusMessage('Signed in successfully as administrator.');
    } catch (err: unknown) {
      const errObj = err as { code?: string; message?: string };
      setErrorMessage(errObj.message || 'Incorrect email or password.');
    } finally {
      setIsAdminLoggingIn(false);
    }
  };

  const handleAdminPasswordReset = async () => {
    try {
      await sendPasswordReset(adminEmailInput.trim() || ADMIN_EMAIL);
      setStatusMessage(`Password reset link sent to ${adminEmailInput.trim() || ADMIN_EMAIL}.`);
    } catch (err: unknown) {
      const errObj = err as { code?: string; message?: string };
      setErrorMessage(errObj.message || 'Failed to send password reset email.');
    }
  };

  const handleAdminGithubSignIn = async () => {
    setIsAdminGithubLoading(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result = await signInWithGithub();
      if (result && result.user) {
        setStatusMessage(`Signed in as ${result.user.email}`);
      }
    } catch (err: unknown) {
      const friendly = getFriendlyAuthErrorMessage(err);
      setErrorMessage(friendly);
    } finally {
      setIsAdminGithubLoading(false);
    }
  };

  useEffect(() => {
    const numId = Number(tmdbIdInput);
    const tmdb = numId > 0 ? numId : 157336;
    setCinesrcInput(`https://vidly.pro/movie/${tmdb}`);
  }, [tmdbIdInput]);

  const populateFormFromItem = (item: MediaItem) => {
    setEditingId(item.id);
    setMediaType('movie');
    setTmdbIdInput(String(item.tmdbId));
    const numId = Number(item.tmdbId) || 157336;
    setCinesrcInput(
      item.cinesrcEmbedUrl && item.cinesrcEmbedUrl.includes('vidly.pro')
        ? item.cinesrcEmbedUrl
        : `https://vidly.pro/movie/${numId}`
    );
    setJustWatchUrl(item.justWatchUrl || '');
    setTitle(item.title);
    setTagline(item.tagline);
    setSynopsis(item.synopsis);
    setSelectedGenres(item.genres.length > 0 ? item.genres : ['Drama']);
    setReleaseYear(String(item.releaseYear));
    setDurationMinutes(String(item.durationMinutes));
    setMaturityRating(item.maturityRating);
    setPopularScore(item.popularScore || 92);
    setDirectorOrCreator(item.directorOrCreator);
    setCastInput(item.cast.join(', '));
    setCredits(Array.isArray(item.credits) ? item.credits : []);
    setDubbedTracks(
      Array.isArray(item.dubbedTracks) && item.dubbedTracks.length > 0
        ? item.dubbedTracks
        : buildDefaultDubbedTracksForItem(item)
    );
    setDirectStreamUrl(item.directStreamUrl || '');
    setDirectQualities(
      Array.isArray(item.directQualities) ? item.directQualities : []
    );
    setDirectAudioSources(
      Array.isArray(item.directAudioSources) ? item.directAudioSources : []
    );
    setDirectSubtitles(
      Array.isArray(item.directSubtitles) ? item.directSubtitles : []
    );
    setPosterUrl(item.posterUrl);
    setBackdropUrl(item.backdropUrl);
    setExtraBackdrops([]);
    setFeatured(Boolean(item.featured));
  };

  const resetForm = () => {
    setEditingId(null);
    setJustWatchUrl('');
    setMediaType('movie');
    setTmdbIdInput('');
    setCinesrcInput('');
    setTitle('');
    setTagline('');
    setSynopsis('');
    setSelectedGenres(['Action', 'Drama']);
    setReleaseYear('2024');
    setDurationMinutes('120');
    setMaturityRating('PG-13');
    setPopularScore(92);
    setDirectorOrCreator('Featured Director');
    setCastInput('Featured Cast');
    setCredits([]);
    setDubbedTracks([]);
    setDirectStreamUrl('');
    setDirectQualities([]);
    setDirectAudioSources([]);
    setDirectSubtitles([]);
    setPosterUrl('');
    setBackdropUrl('');
    setExtraBackdrops([]);
    setFeatured(true);
    setShowLivePreview(false);
  };

  const handleCineSrcInputChange = (val: string) => {
    setCinesrcInput(val);
    const streamRegex =
      /(?:https?:\/\/)?(?:www\.)?(?:vidly\.pro|embedmaster\.link|embedmaster\.com|vidlink\.pro|cinesrc\.st)(?:\/embed)?\/(movie|tv|series|show)\/(tt\d+|\d+)/i;
    const match = val.trim().match(streamRegex);
    if (match) {
      setMediaType('movie');
      const idToken = match[2];
      if (/^\d+$/.test(idToken)) {
        setTmdbIdInput(idToken);
      }
    }
  };

  const applyExtractedDataToForm = (data: any) => {
    if (data.title) setTitle(data.title);
    if (data.releaseYear) setReleaseYear(String(data.releaseYear));
    if (data.synopsis) setSynopsis(data.synopsis);
    if (data.tagline) setTagline(data.tagline);
    setMediaType('movie');
    if (data.maturityRating) {
      setMaturityRating(data.maturityRating);
    }
    if (data.durationMinutes) {
      setDurationMinutes(String(data.durationMinutes));
    }
    if (Array.isArray(data.genres) && data.genres.length > 0) {
      setSelectedGenres(data.genres);
    }
    if (typeof data.popularScore === 'number') {
      setPopularScore(data.popularScore);
    }
    if (data.directorOrCreator) {
      setDirectorOrCreator(data.directorOrCreator);
    }
    if (Array.isArray(data.cast) && data.cast.length > 0) {
      setCastInput(data.cast.join(', '));
    }
    if (Array.isArray(data.credits)) {
      setCredits(data.credits);
    }
    if (Array.isArray(data.dubbedTracks) && data.dubbedTracks.length > 0) {
      setDubbedTracks(data.dubbedTracks);
    }
    if (data.posterUrl) setPosterUrl(data.posterUrl);
    if (data.backdropUrl) setBackdropUrl(data.backdropUrl);
    if (Array.isArray(data.extraBackdrops)) {
      setExtraBackdrops(data.extraBackdrops);
    }
    if (data.justWatchUrl) {
      setJustWatchUrl(data.justWatchUrl);
    }
    if (data.tmdbId) {
      setTmdbIdInput(String(data.tmdbId));
    }
    if (data.tmdbId || data.imdbId) {
      const tmdb = Number(data.tmdbId) || 157336;
      setCinesrcInput(`https://vidly.pro/movie/${tmdb}`);
    }
  };

  /**
   * Saves a built MediaItem + serializedCredits to Cloud Firestore /catalog/{id}
   */
  const persistMediaItemToFirestore = async (
    item: MediaItem,
    serializedCredits: string
  ) => {
    if (!currentUser || !isAdmin) return;

    // Strict duplicate check: prevent uploading the same movie twice
    const duplicate = findDuplicateMovie(item, catalog, editingId);
    if (duplicate && duplicate.id !== item.id) {
      throw new Error(
        `Duplicate Movie Detected: "${duplicate.title}" (${duplicate.releaseYear}) is already in your catalog! You cannot upload the same movie twice.`
      );
    }

    const docRef = doc(db, 'catalog', item.id);
    const existingItem = catalog.find((c) => c.id === item.id);

    let serializedDubbedAudio = item.dubbedAudioJson || '[]';
    if (
      (!serializedDubbedAudio || serializedDubbedAudio === '[]') &&
      Array.isArray(item.dubbedTracks) &&
      item.dubbedTracks.length > 0
    ) {
      try {
        const rawDub = JSON.stringify(item.dubbedTracks.slice(0, 14));
        serializedDubbedAudio = rawDub.length <= 24000 ? rawDub : '[]';
      } catch {
        serializedDubbedAudio = '[]';
      }
    }

    let serializedDirectConfig = item.directStreamConfigJson || '{}';
    if (!serializedDirectConfig || serializedDirectConfig === '{}') {
      const cleanQ = (item.directQualities || []).filter((q) => q.url.trim());
      const cleanA = (item.directAudioSources || []).filter((a) => a.url.trim());
      const cleanS = (item.directSubtitles || []).filter((s) => s.url.trim());
      if (cleanQ.length > 0 || cleanA.length > 0 || cleanS.length > 0) {
        try {
          const rawCfg = JSON.stringify({
            qualities: cleanQ.slice(0, 8),
            audioSources: cleanA.slice(0, 10),
            subtitles: cleanS.slice(0, 12),
          });
          serializedDirectConfig = rawCfg.length <= 24000 ? rawCfg : '{}';
        } catch {
          serializedDirectConfig = '{}';
        }
      }
    }

    const payload: Record<string, any> = {
      id: item.id,
      tmdbId: item.tmdbId,
      mediaType: 'movie',
      contentType: 'movie',
      title: item.title,
      tagline: item.tagline,
      synopsis: item.synopsis,
      genres: item.genres,
      releaseYear: item.releaseYear,
      durationMinutes: item.durationMinutes,
      maturityRating: item.maturityRating,
      directorOrCreator: item.directorOrCreator,
      cast: item.cast,
      creditsJson: serializedCredits,
      dubbedAudioJson: serializedDubbedAudio,
      directStreamUrl: (item.directStreamUrl || '').trim().slice(0, 2048),
      directStreamConfigJson: serializedDirectConfig,
      posterUrl: item.posterUrl,
      backdropUrl: item.backdropUrl,
      cinesrcEmbedUrl: (item.cinesrcEmbedUrl || '').slice(0, 1024),
      justWatchUrl: (item.justWatchUrl || '').slice(0, 1024),
      featured: Boolean(item.featured ?? true),
      heroAddedAtMs: existingItem?.heroAddedAtMs || Date.now(),
      popularScore: item.popularScore || 92,
      seasonsCount: 0,
      episodesCount: 0,
      visibility: 'public',
      authorUid: existingItem?.authorUid || currentUser.uid,
      updatedAt: serverTimestamp(),
    };

    if (!existingItem) {
      payload.createdAt = serverTimestamp();
    }

    await setDoc(docRef, payload, { merge: true });
  };

  /**
   * Builds the Firestore document payload for a movie item
   */
  const buildFirestoreMoviePayload = (
    item: MediaItem,
    serializedCredits: string
  ): Record<string, any> => {
    const existingItem = catalog.find((c) => c.id === item.id);
    let serializedDubbedAudio = item.dubbedAudioJson || '[]';
    if (
      (!serializedDubbedAudio || serializedDubbedAudio === '[]') &&
      Array.isArray(item.dubbedTracks) &&
      item.dubbedTracks.length > 0
    ) {
      try {
        const rawDub = JSON.stringify(item.dubbedTracks.slice(0, 14));
        serializedDubbedAudio = rawDub.length <= 24000 ? rawDub : '[]';
      } catch {
        serializedDubbedAudio = '[]';
      }
    }
    let serializedDirectConfig = item.directStreamConfigJson || '{}';
    if (!serializedDirectConfig || serializedDirectConfig === '{}') {
      const cleanQ = (item.directQualities || []).filter((q) => q.url.trim());
      const cleanA = (item.directAudioSources || []).filter((a) => a.url.trim());
      const cleanS = (item.directSubtitles || []).filter((s) => s.url.trim());
      if (cleanQ.length > 0 || cleanA.length > 0 || cleanS.length > 0) {
        try {
          const rawCfg = JSON.stringify({
            qualities: cleanQ.slice(0, 8),
            audioSources: cleanA.slice(0, 10),
            subtitles: cleanS.slice(0, 12),
          });
          serializedDirectConfig = rawCfg.length <= 24000 ? rawCfg : '{}';
        } catch {
          serializedDirectConfig = '{}';
        }
      }
    }
    const payload: Record<string, any> = {
      id: item.id,
      tmdbId: item.tmdbId,
      mediaType: 'movie',
      contentType: 'movie',
      title: item.title,
      tagline: item.tagline,
      synopsis: item.synopsis,
      genres: item.genres,
      releaseYear: item.releaseYear,
      durationMinutes: item.durationMinutes,
      maturityRating: item.maturityRating,
      directorOrCreator: item.directorOrCreator,
      cast: item.cast,
      creditsJson: serializedCredits,
      dubbedAudioJson: serializedDubbedAudio,
      directStreamUrl: (item.directStreamUrl || '').trim().slice(0, 2048),
      directStreamConfigJson: serializedDirectConfig,
      posterUrl: item.posterUrl,
      backdropUrl: item.backdropUrl,
      cinesrcEmbedUrl: (item.cinesrcEmbedUrl || '').slice(0, 1024),
      justWatchUrl: (item.justWatchUrl || '').slice(0, 1024),
      featured: Boolean(item.featured ?? true),
      heroAddedAtMs: existingItem?.heroAddedAtMs || Date.now(),
      popularScore: item.popularScore || 92,
      seasonsCount: 0,
      episodesCount: 0,
      visibility: 'public',
      authorUid: existingItem?.authorUid || currentUser?.uid || '',
      updatedAt: serverTimestamp(),
    };
    if (!existingItem) {
      payload.createdAt = serverTimestamp();
    }
    return payload;
  };

  const extractTmdbMovieResilient = async (
    targetTmdbId: number
  ): Promise<{ ok: boolean; data: any }> => {
    const res = await safeApiFetchJson<any>('/api/tmdb/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tmdbId: targetTmdbId }),
    });
    if (res.ok && res.data?.title) {
      return { ok: true, data: res.data };
    }
    if (res.isStaticFallback || !res.data) {
      const direct = await extractTmdbMovieDirectBrowserFallback(targetTmdbId);
      if (direct?.title) {
        return { ok: true, data: direct };
      }
    }
    return { ok: false, data: res.data };
  };

  /**
   * Single TMDB ID Uploader (Fetch into Editor/Preview OR Publish Immediately in 1 Click).
   * Automatically switches to Bulk Mode if multiple IDs are entered or pasted.
   */
  const handleSingleTmdbUpload = async (
    autoPublish: boolean,
    overrideRaw?: string
  ) => {
    const raw = overrideRaw !== undefined ? overrideRaw : singleTmdbIdInput;
    const parsed = parseBulkTmdbIds(raw);

    if (parsed.ids.length === 0) {
      setErrorMessage(
        'Please enter a valid numeric TMDB Movie ID (for example: 157336 for Interstellar).'
      );
      return;
    }

    if (parsed.ids.length > 1) {
      setTmdbUploadMode('bulk');
      setBulkTmdbIdsInput(parsed.ids.join('\n'));
      setSingleTmdbIdInput('');
      await handleRunTmdbBulkBatch(autoPublish, parsed.ids);
      return;
    }

    if (autoPublish && (!currentUser || !isAdmin)) {
      setErrorMessage(`Only ${ADMIN_EMAIL} can publish to the catalog.`);
      return;
    }

    const targetTmdbId = parsed.ids[0];
    setIsExtractingSingleTmdb(true);
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const { ok, data: extracted } = await extractTmdbMovieResilient(targetTmdbId);

      if (!ok || !extracted?.title) {
        setErrorMessage(
          extracted?.error ||
            `Could not find TMDB movie #${targetTmdbId}. Please check the ID.`
        );
        return;
      }

      if (autoPublish) {
        const { item, serializedCredits } =
          buildMediaItemFromExtractedData(extracted);
        await persistMediaItemToFirestore(item, serializedCredits);
        setSingleTmdbIdInput('');
        setStatusMessage(
          `Uploaded "${item.title}" (${item.releaseYear}) [TMDB #${item.tmdbId}] to the live catalog!`
        );
      } else {
        applyExtractedDataToForm(extracted);
        setShowLivePreview(true);
        setStatusMessage(
          `Loaded "${extracted.title}" (${extracted.releaseYear}) from TMDB #${targetTmdbId}. Review and click Publish when ready.`
        );
      }
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : `Failed to upload TMDB movie #${targetTmdbId}.`
      );
    } finally {
      setIsExtractingSingleTmdb(false);
    }
  };

  /**
   * Bulk TMDB ID Importer (Line-separated or Comma-separated, up to 500 IDs).
   * Uses 8-way concurrency, O(1) deduplication, throttled progress updates,
   * and 50-item atomic Firestore writeBatch commits.
   */
  const handleRunTmdbBulkBatch = async (
    autoPublishToFirestore: boolean,
    explicitIds?: number[]
  ) => {
    const idsToProcess = (explicitIds || parsedTmdbBulk.ids).slice(0, 500);
    if (idsToProcess.length === 0) {
      setErrorMessage(
        'Paste one or more TMDB Movie IDs separated by commas or new lines (for example: 157336, 27205, 693134).'
      );
      return;
    }

    if (autoPublishToFirestore && (!currentUser || !isAdmin)) {
      setErrorMessage(`Only ${ADMIN_EMAIL} can publish to the catalog.`);
      return;
    }

    cancelTmdbBatchRef.current = false;
    setIsTmdbBatchRunning(true);
    setErrorMessage(null);
    setStatusMessage(null);
    setTmdbBatchTotal(idsToProcess.length);
    setTmdbBatchCompleted(0);
    setVisibleTmdbBatchCount(60);

    const workingResults: BatchLinkResultItem[] = idsToProcess.map(
      (id, idx) => ({
        index: idx,
        rawInput: `TMDB #${id}`,
        status: 'pending',
      })
    );
    setTmdbBatchResults([...workingResults]);

    const knownTitleMap = new Map<string, MediaItem>();
    const knownTmdbMap = new Map<number, MediaItem>();
    const registerKnownMovie = (m: MediaItem) => {
      const nt = m.title.trim().toLowerCase();
      if (nt) knownTitleMap.set(nt, m);
      if (m.tmdbId && m.tmdbId !== 10000) {
        knownTmdbMap.set(Number(m.tmdbId), m);
      }
    };
    catalog.forEach(registerKnownMovie);

    const findFastDuplicate = (
      candidate: Partial<MediaItem>
    ): MediaItem | undefined => {
      if (candidate.tmdbId && candidate.tmdbId !== 10000) {
        const byTmdb = knownTmdbMap.get(Number(candidate.tmdbId));
        if (byTmdb) return byTmdb;
      }
      const nt = (candidate.title || '').trim().toLowerCase();
      if (nt) {
        const byTitle = knownTitleMap.get(nt);
        if (byTitle) return byTitle;
      }
      return undefined;
    };

    const pendingFirestoreWrites: Array<{
      item: MediaItem;
      serializedCredits: string;
    }> = [];

    let completedCount = 0;
    let successCount = 0;
    let failCount = 0;
    let nextCursor = 0;
    let lastUiFlushMs = 0;

    const flushUiState = (force = false) => {
      const now = Date.now();
      if (force || now - lastUiFlushMs >= 300) {
        lastUiFlushMs = now;
        setTmdbBatchCompleted(completedCount);
        setTmdbBatchResults([...workingResults]);
      }
    };

    const flushFirestoreChunk = async (
      chunk: Array<{ item: MediaItem; serializedCredits: string }>
    ) => {
      if (chunk.length === 0 || !currentUser || !isAdmin) return;
      const batch = writeBatch(db);
      for (const entry of chunk) {
        const docRef = doc(db, 'catalog', entry.item.id);
        batch.set(
          docRef,
          buildFirestoreMoviePayload(entry.item, entry.serializedCredits),
          { merge: true }
        );
      }
      await batch.commit();
    };

    const concurrency = Math.min(8, idsToProcess.length);

    const worker = async () => {
      while (!cancelTmdbBatchRef.current) {
        const currentIndex = nextCursor;
        nextCursor += 1;
        if (currentIndex >= idsToProcess.length) break;

        const targetId = idsToProcess[currentIndex];
        const preExisting = knownTmdbMap.get(targetId);
        if (preExisting) {
          failCount += 1;
          completedCount += 1;
          workingResults[currentIndex] = {
            ...workingResults[currentIndex],
            status: 'error',
            errorText: `Already in catalog: "${preExisting.title}"`,
            draftItem: preExisting,
          };
          flushUiState(false);
          continue;
        }

        workingResults[currentIndex] = {
          ...workingResults[currentIndex],
          status: 'extracting',
        };
        flushUiState(false);

        try {
          const { ok, data: extracted } = await extractTmdbMovieResilient(targetId);

          if (!ok || !extracted?.title) {
            throw new Error(
              extracted?.error || `TMDB #${targetId} not found`
            );
          }

          const { item, serializedCredits } =
            buildMediaItemFromExtractedData(extracted);

          const existingDuplicate = findFastDuplicate(item);
          if (existingDuplicate) {
            failCount += 1;
            workingResults[currentIndex] = {
              ...workingResults[currentIndex],
              status: 'error',
              errorText: `Duplicate skipped: "${existingDuplicate.title}" is already in catalog`,
              extractedData: extracted,
              draftItem: item,
            };
            continue;
          }

          registerKnownMovie(item);

          if (autoPublishToFirestore) {
            pendingFirestoreWrites.push({ item, serializedCredits });
          }

          successCount += 1;
          workingResults[currentIndex] = {
            ...workingResults[currentIndex],
            status: autoPublishToFirestore ? 'published' : 'extracted',
            extractedData: extracted,
            draftItem: item,
          };
        } catch (err: unknown) {
          failCount += 1;
          workingResults[currentIndex] = {
            ...workingResults[currentIndex],
            status: 'error',
            errorText:
              err instanceof Error ? err.message : 'TMDB lookup failed',
          };
        } finally {
          completedCount += 1;
          flushUiState(false);
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (autoPublishToFirestore && pendingFirestoreWrites.length > 0) {
      try {
        while (pendingFirestoreWrites.length > 0) {
          const chunk = pendingFirestoreWrites.splice(0, 50);
          await flushFirestoreChunk(chunk);
        }
      } catch (err) {
        console.error('TMDB bulk Firestore commit error:', err);
        setErrorMessage(
          'Some movies could not be committed to Firestore. Please retry.'
        );
      }
    }

    flushUiState(true);
    setIsTmdbBatchRunning(false);
    if (autoPublishToFirestore) {
      setStatusMessage(
        `TMDB Bulk Upload Complete: ${successCount} of ${idsToProcess.length} movie(s) published to the live catalog.${
          failCount > 0 ? ` (${failCount} skipped or not found)` : ''
        }`
      );
    } else {
      setStatusMessage(
        `TMDB Preview Ready: ${successCount} of ${idsToProcess.length} movie(s) fetched. Click "Publish All Ready" to save them.`
      );
    }
  };

  /**
   * Release Date Range Discovery (From -> To):
   * Fetches all TMDB movie IDs released within the chosen dates and either
   * previews the list for selection or immediately uploads all new releases.
   */
  const handleDiscoverMoviesByDate = async (autoUploadAllNew: boolean) => {
    const from = dateFromInput.trim();
    const to = (dateToInput || dateFromInput).trim();
    if (!from || !to) {
      setErrorMessage('Please choose both a From date and a To date.');
      return;
    }
    if (from > to) {
      setErrorMessage('The "From" date must be on or before the "To" date.');
      return;
    }
    if (autoUploadAllNew && (!currentUser || !isAdmin)) {
      setErrorMessage(`Only ${ADMIN_EMAIL} can publish to the catalog.`);
      return;
    }

    setIsDiscoveringByDate(true);
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const apiRes = await safeApiFetchJson<{
        source?: string;
        fromDate?: string;
        toDate?: string;
        totalFound?: number;
        truncated?: boolean;
        movies?: Array<{
          tmdbId: number;
          title: string;
          releaseDate: string;
          posterUrl?: string;
        }>;
        error?: string;
      }>('/api/tmdb/discover-by-date', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromDate: from,
          toDate: to,
          limit: dateDiscoverLimit,
        }),
      });

      let foundMovies: Array<{
        tmdbId: number;
        title: string;
        releaseDate: string;
        posterUrl?: string;
      }> = [];

      if (apiRes.ok && apiRes.data) {
        foundMovies = Array.isArray(apiRes.data.movies) ? apiRes.data.movies : [];
      } else if (apiRes.isStaticFallback || !apiRes.data) {
        // Direct CORS-safe Wikidata SPARQL fallback when running on static hosting
        const sparqlLimit = Math.min(600, dateDiscoverLimit * 3);
        const sparql = `SELECT ?tmdbId (COALESCE(?titleEn, ?titleMul) AS ?title) ?pub ?sitelinks WHERE { ?item wdt:P577 ?pub . hint:Prior hint:rangeSafe true . FILTER(?pub >= "${from}T00:00:00Z"^^xsd:dateTime && ?pub <= "${to}T23:59:59Z"^^xsd:dateTime) ?item wdt:P4947 ?tmdbId . OPTIONAL { ?item rdfs:label ?titleEn . FILTER(LANG(?titleEn) = "en") } OPTIONAL { ?item rdfs:label ?titleMul . FILTER(LANG(?titleMul) = "mul") } OPTIONAL { ?item wikibase:sitelinks ?sitelinks . } } ORDER BY DESC(?sitelinks) LIMIT ${sparqlLimit}`;
        const wdRes = await fetch(
          `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(
            sparql
          )}`,
          { headers: { Accept: 'application/sparql-results+json' } }
        );
        if (!wdRes.ok) {
          throw new Error(
            'Could not find movies for that release date range right now.'
          );
        }
        const wdJson = (await wdRes.json()) as any;
        const seen = new Set<number>();
        for (const row of wdJson?.results?.bindings || []) {
          const rawId = String(row?.tmdbId?.value || '').trim();
          if (!/^\d{1,8}$/.test(rawId)) continue;
          const idNum = Number(rawId);
          if (!Number.isInteger(idNum) || idNum < 1 || seen.has(idNum)) continue;
          seen.add(idNum);
          const rawTitle = String(row?.title?.value || '').trim();
          foundMovies.push({
            tmdbId: idNum,
            title: rawTitle && !/^Q\d+$/.test(rawTitle) ? rawTitle : `TMDB #${idNum}`,
            releaseDate: String(row?.pub?.value || from).slice(0, 10),
          });
          if (foundMovies.length >= dateDiscoverLimit) break;
        }
      } else {
        throw new Error(
          apiRes.data?.error ||
            'Could not find movies for that release date range.'
        );
      }

      const rangeLabel = from === to ? from : `${from} to ${to}`;
      setDateDiscoveredMovies(foundMovies);
      setLastDiscoveredRangeLabel(rangeLabel);

      const newIds = foundMovies
        .map((m) => Number(m.tmdbId))
        .filter((id) => id > 0 && !existingCatalogTmdbSet.has(id));
      setDateSelectedTmdbIds(newIds);

      if (foundMovies.length === 0) {
        setStatusMessage(
          `No TMDB movies found with a release date on ${rangeLabel}. Try expanding the date range.`
        );
        return;
      }

      if (autoUploadAllNew) {
        if (newIds.length === 0) {
          setStatusMessage(
            `All ${foundMovies.length} movie(s) released on ${rangeLabel} are already in your catalog.`
          );
          return;
        }
        setIsDiscoveringByDate(false);
        await handleRunTmdbBulkBatch(true, newIds);
        return;
      }

      const skippedCount = foundMovies.length - newIds.length;
      setStatusMessage(
        `Found ${foundMovies.length} movie(s) released on ${rangeLabel} (${newIds.length} new${
          skippedCount > 0 ? `, ${skippedCount} already in catalog` : ''
        }).`
      );
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Failed to look up movies by release date.'
      );
    } finally {
      setIsDiscoveringByDate(false);
    }
  };

  const applyDateRangePreset = (preset: 'today' | 'yesterday' | '7d' | '30d') => {
    const end = new Date();
    const start = new Date();
    if (preset === 'yesterday') {
      start.setDate(start.getDate() - 1);
      end.setDate(end.getDate() - 1);
    } else if (preset === '7d') {
      start.setDate(start.getDate() - 7);
    } else if (preset === '30d') {
      start.setDate(start.getDate() - 30);
    }
    setDateFromInput(formatLocalIsoDate(start));
    setDateToInput(formatLocalIsoDate(end));
  };

  /**
   * Bulk JustWatch Link Uploader (1 to 500 JustWatch movie URLs or titles).
   * Uses 8-way concurrency, O(1) duplicate skipping (JustWatch URL, TMDB ID, Title),
   * and 50-item atomic Firestore writeBatch commits.
   */
  const handleRunJustWatchBulkBatch = async (
    autoPublishToFirestore: boolean
  ) => {
    const linksToProcess = parsedJustWatchLinks.slice(0, 500);
    if (linksToProcess.length === 0) {
      setErrorMessage(
        'Paste one or more JustWatch movie links (e.g. https://www.justwatch.com/in/movie/pushpa-the-rule-part-2).'
      );
      return;
    }

    if (autoPublishToFirestore && (!currentUser || !isAdmin)) {
      setErrorMessage(`Only ${ADMIN_EMAIL} can publish to the catalog.`);
      return;
    }

    cancelTmdbBatchRef.current = false;
    setIsTmdbBatchRunning(true);
    setErrorMessage(null);
    setStatusMessage(null);
    setTmdbBatchTotal(linksToProcess.length);
    setTmdbBatchCompleted(0);
    setVisibleTmdbBatchCount(60);

    const workingResults: BatchLinkResultItem[] = linksToProcess.map(
      (rawLink, idx) => ({
        index: idx,
        rawInput: rawLink,
        status: 'pending',
      })
    );
    setTmdbBatchResults([...workingResults]);

    const knownTitleMap = new Map<string, MediaItem>();
    const knownTmdbMap = new Map<number, MediaItem>();
    const knownJwMap = new Map<string, MediaItem>();
    const registerKnownMovie = (m: MediaItem) => {
      const nt = m.title.trim().toLowerCase();
      if (nt) knownTitleMap.set(nt, m);
      if (m.tmdbId && m.tmdbId !== 10000) {
        knownTmdbMap.set(Number(m.tmdbId), m);
      }
      const njw = (m.justWatchUrl || '').trim().toLowerCase().replace(/\/+$/, '');
      if (njw) knownJwMap.set(njw, m);
    };
    catalog.forEach(registerKnownMovie);

    const pendingFirestoreWrites: Array<{
      item: MediaItem;
      serializedCredits: string;
    }> = [];

    let completedCount = 0;
    let successCount = 0;
    let failCount = 0;
    let nextCursor = 0;
    let lastUiFlushMs = 0;

    const flushUiState = (force = false) => {
      const now = Date.now();
      if (force || now - lastUiFlushMs >= 300) {
        lastUiFlushMs = now;
        setTmdbBatchCompleted(completedCount);
        setTmdbBatchResults([...workingResults]);
      }
    };

    const flushFirestoreChunk = async (
      chunk: Array<{ item: MediaItem; serializedCredits: string }>
    ) => {
      if (chunk.length === 0 || !currentUser || !isAdmin) return;
      const batch = writeBatch(db);
      for (const entry of chunk) {
        const docRef = doc(db, 'catalog', entry.item.id);
        batch.set(
          docRef,
          buildFirestoreMoviePayload(entry.item, entry.serializedCredits),
          { merge: true }
        );
      }
      await batch.commit();
    };

    const concurrency = Math.min(8, linksToProcess.length);

    const worker = async () => {
      while (!cancelTmdbBatchRef.current) {
        const currentIndex = nextCursor;
        nextCursor += 1;
        if (currentIndex >= linksToProcess.length) break;

        const targetLink = linksToProcess[currentIndex];
        const normLink = targetLink.trim().toLowerCase().replace(/\/+$/, '');
        const preExistingJw = knownJwMap.get(normLink);
        if (preExistingJw) {
          failCount += 1;
          completedCount += 1;
          workingResults[currentIndex] = {
            ...workingResults[currentIndex],
            status: 'error',
            errorText: `Already in catalog: "${preExistingJw.title}"`,
            draftItem: preExistingJw,
          };
          flushUiState(false);
          continue;
        }

        workingResults[currentIndex] = {
          ...workingResults[currentIndex],
          status: 'extracting',
        };
        flushUiState(false);

        try {
          const isUrl = /^https?:\/\//i.test(targetLink) || /justwatch\.com/i.test(targetLink);
          const { ok, data: extracted } = await safeApiFetchJson<any>(
            '/api/justwatch/extract',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(
                isUrl ? { justWatchUrl: targetLink } : { title: targetLink }
              ),
            }
          );

          if (!ok || !extracted?.title) {
            throw new Error(
              extracted?.error || 'Could not extract movie from JustWatch link'
            );
          }

          const { item, serializedCredits } = buildMediaItemFromExtractedData({
            ...extracted,
            justWatchUrl: extracted.justWatchUrl || (isUrl ? targetLink : ''),
          });

          const existingDuplicate =
            (item.tmdbId && item.tmdbId !== 10000
              ? knownTmdbMap.get(Number(item.tmdbId))
              : undefined) ||
            knownJwMap.get(
              (item.justWatchUrl || '').trim().toLowerCase().replace(/\/+$/, '')
            ) ||
            knownTitleMap.get(item.title.trim().toLowerCase());

          if (existingDuplicate) {
            failCount += 1;
            workingResults[currentIndex] = {
              ...workingResults[currentIndex],
              status: 'error',
              errorText: `Duplicate skipped: "${existingDuplicate.title}" is already in catalog`,
              extractedData: extracted,
              draftItem: item,
            };
            continue;
          }

          registerKnownMovie(item);

          if (autoPublishToFirestore) {
            pendingFirestoreWrites.push({ item, serializedCredits });
          }

          successCount += 1;
          workingResults[currentIndex] = {
            ...workingResults[currentIndex],
            status: autoPublishToFirestore ? 'published' : 'extracted',
            extractedData: extracted,
            draftItem: item,
          };
        } catch (err: unknown) {
          failCount += 1;
          workingResults[currentIndex] = {
            ...workingResults[currentIndex],
            status: 'error',
            errorText:
              err instanceof Error ? err.message : 'JustWatch lookup failed',
          };
        } finally {
          completedCount += 1;
          flushUiState(false);
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (autoPublishToFirestore && pendingFirestoreWrites.length > 0) {
      try {
        while (pendingFirestoreWrites.length > 0) {
          const chunk = pendingFirestoreWrites.splice(0, 50);
          await flushFirestoreChunk(chunk);
        }
      } catch (err) {
        console.error('JustWatch bulk Firestore commit error:', err);
        setErrorMessage(
          'Some movies could not be committed to Firestore. Please retry.'
        );
      }
    }

    flushUiState(true);
    setIsTmdbBatchRunning(false);
    if (autoPublishToFirestore) {
      setStatusMessage(
        `JustWatch Bulk Upload Complete: ${successCount} of ${linksToProcess.length} movie(s) published to the live catalog.${
          failCount > 0 ? ` (${failCount} skipped or failed)` : ''
        }`
      );
    } else {
      setStatusMessage(
        `JustWatch Preview Ready: ${successCount} of ${linksToProcess.length} movie(s) fetched. Click "Publish All Ready" to save them.`
      );
    }
  };

  /**
   * Publishes all previewed TMDB batch items in 50-item atomic Firestore batches
   */
  const handlePublishAllExtractedTmdbBatch = async () => {
    if (!currentUser || !isAdmin) return;
    const readyItems = tmdbBatchResults.filter(
      (b) => b.status === 'extracted' && b.draftItem && b.extractedData
    );
    if (readyItems.length === 0) return;

    setIsTmdbBatchRunning(true);
    let publishedNow = 0;
    const nextResults = [...tmdbBatchResults];

    const knownTitleMap = new Map<string, MediaItem>();
    const knownTmdbMap = new Map<number, MediaItem>();
    const registerKnownMovie = (m: MediaItem) => {
      const nt = m.title.trim().toLowerCase();
      if (nt) knownTitleMap.set(nt, m);
      if (m.tmdbId && m.tmdbId !== 10000) {
        knownTmdbMap.set(Number(m.tmdbId), m);
      }
    };
    catalog.forEach(registerKnownMovie);

    const writesToCommit: Array<{
      item: MediaItem;
      serializedCredits: string;
      batchIndex: number;
    }> = [];

    for (const entry of readyItems) {
      try {
        const { item, serializedCredits } = buildMediaItemFromExtractedData(
          entry.extractedData
        );
        const dup =
          knownTmdbMap.get(Number(item.tmdbId)) ||
          knownTitleMap.get(item.title.trim().toLowerCase());
        if (dup) {
          const targetIdx = nextResults.findIndex((b) => b.index === entry.index);
          if (targetIdx !== -1) {
            nextResults[targetIdx] = {
              ...nextResults[targetIdx],
              status: 'error',
              errorText: `Duplicate skipped: "${dup.title}" is already in catalog`,
            };
          }
          continue;
        }
        registerKnownMovie(item);
        writesToCommit.push({
          item,
          serializedCredits,
          batchIndex: entry.index,
        });
      } catch {
        // Continue to next item
      }
    }

    try {
      for (let i = 0; i < writesToCommit.length; i += 50) {
        const slice = writesToCommit.slice(i, i + 50);
        const batch = writeBatch(db);
        for (const w of slice) {
          const docRef = doc(db, 'catalog', w.item.id);
          batch.set(
            docRef,
            buildFirestoreMoviePayload(w.item, w.serializedCredits),
            { merge: true }
          );
          const targetIdx = nextResults.findIndex((b) => b.index === w.batchIndex);
          if (targetIdx !== -1) {
            nextResults[targetIdx] = {
              ...nextResults[targetIdx],
              status: 'published',
            };
          }
          publishedNow += 1;
        }
        await batch.commit();
      }
    } catch (err) {
      console.error('Failed to commit TMDB batch:', err);
      setErrorMessage('Failed to commit one or more movies to Firestore.');
    }

    setTmdbBatchResults(nextResults);
    setIsTmdbBatchRunning(false);
    setStatusMessage(
      `Published ${publishedNow} TMDB movie(s) to the live catalog!`
    );
  };

  const buildDraftMediaItemFromForm = (): MediaItem | null => {
    const parsedCine = parseOrBuildCineSrcUrl(
      cinesrcInput,
      mediaType,
      Number(tmdbIdInput)
    );
    const finalTmdbId = parsedCine.detectedTmdbId;
    const finalEmbedUrl = `https://vidly.pro/movie/${finalTmdbId}`;

    const safeTitle = (title.trim() || 'Untitled Preview').slice(0, 200);
    const docId =
      editingId ||
      `movie-${finalTmdbId}`
        .replace(/[^a-zA-Z0-9_-]/g, '-')
        .slice(0, 120);

    const safeTagline = (
      tagline.trim() || `Watch ${safeTitle} in 4K UHD`
    ).slice(0, 300);
    const safeSynopsis = (
      synopsis.trim() || `Stream ${safeTitle} in 4K UHD.`
    ).slice(0, 2000);
    const safeDirector = (
      directorOrCreator.trim() || 'Featured Creator'
    ).slice(0, 160);
    const safeCast = castInput
      .split(',')
      .map((s) => s.trim().slice(0, 100))
      .filter(Boolean)
      .slice(0, 10);
    if (safeCast.length === 0) safeCast.push('Featured Cast');

    const safeGenres: Genre[] =
      selectedGenres.length > 0 ? selectedGenres.slice(0, 6) : ['Drama'];

    const fallbackSeed: Omit<MediaItem, 'posterUrl' | 'backdropUrl'> = {
      id: docId,
      tmdbId: finalTmdbId,
      mediaType: 'movie',
      title: safeTitle,
      tagline: safeTagline,
      synopsis: safeSynopsis,
      contentType: 'movie',
      genres: safeGenres,
      releaseYear: Math.min(2100, Math.max(1900, Number(releaseYear) || 2024)),
      durationMinutes: Math.min(
        1000,
        Math.max(1, Number(durationMinutes) || 120)
      ),
      maturityRating,
      directorOrCreator: safeDirector,
      cast: safeCast,
      credits: credits.slice(0, 14),
      cinesrcEmbedUrl: finalEmbedUrl,
      justWatchUrl: justWatchUrl.trim(),
      featured: Boolean(featured),
      popularScore: Math.min(100, Math.max(1, Math.round(popularScore || 92))),
      availabilityStatus: 'playable_demo',
      availabilityNote: '4K UHD · Instant Stream',
      visualTheme: {
        primaryHex: '#1A1625',
        secondaryHex: '#251E35',
        accentHex: '#B892FF',
        motif: 'horizon',
      },
    };

    const builtDraft: MediaItem = {
      ...fallbackSeed,
      backdropUrl: (
        backdropUrl.trim() ||
        posterUrl.trim() ||
        createBackdropDataUri(fallbackSeed)
      ).slice(0, 2048),
      posterUrl: (
        posterUrl.trim() ||
        backdropUrl.trim() ||
        createPosterDataUri(fallbackSeed)
      ).slice(0, 2048),
    };

    const resolvedDubs =
      dubbedTracks.length > 0
        ? dubbedTracks
        : buildDefaultDubbedTracksForItem(builtDraft);
    builtDraft.dubbedTracks = resolvedDubs;
    try {
      const rawDubJson = JSON.stringify(resolvedDubs.slice(0, 14));
      builtDraft.dubbedAudioJson =
        rawDubJson.length <= 24000 ? rawDubJson : '[]';
    } catch {
      builtDraft.dubbedAudioJson = '[]';
    }

    const cleanDirectUrl = directStreamUrl.trim().slice(0, 2048);
    if (cleanDirectUrl) {
      builtDraft.directStreamUrl = cleanDirectUrl;
    }
    const cleanQ = directQualities.filter((q) => q.url.trim());
    const cleanA = directAudioSources.filter((a) => a.url.trim());
    const cleanS = directSubtitles.filter((s) => s.url.trim());
    if (cleanQ.length > 0) builtDraft.directQualities = cleanQ;
    if (cleanA.length > 0) builtDraft.directAudioSources = cleanA;
    if (cleanS.length > 0) builtDraft.directSubtitles = cleanS;
    if (cleanQ.length > 0 || cleanA.length > 0 || cleanS.length > 0) {
      try {
        const cfgStr = JSON.stringify({
          qualities: cleanQ.slice(0, 8),
          audioSources: cleanA.slice(0, 10),
          subtitles: cleanS.slice(0, 12),
        });
        builtDraft.directStreamConfigJson = cfgStr.length <= 24000 ? cfgStr : '{}';
      } catch {
        builtDraft.directStreamConfigJson = '{}';
      }
    }

    return builtDraft;
  };

  const toggleGenre = (genre: Genre) => {
    setSelectedGenres((prev) => {
      if (prev.includes(genre)) {
        return prev.length > 1 ? prev.filter((g) => g !== genre) : prev;
      }
      if (prev.length >= 6) return prev;
      return [...prev, genre];
    });
  };

  const handleSaveToFirestore = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);

    if (!currentUser || !isAdmin) {
      setErrorMessage(
        `Only ${ADMIN_EMAIL} can add or update movies in the catalog.`
      );
      return;
    }

    if (!title.trim()) {
      setErrorMessage(
        'Fetch a movie using a TMDB ID above first.'
      );
      return;
    }

    const draftItem = buildDraftMediaItemFromForm();
    if (!draftItem) return;

    const duplicate = findDuplicateMovie(draftItem, catalog, editingId);
    if (duplicate && duplicate.id !== editingId) {
      setErrorMessage(
        `Duplicate Movie Detected: "${duplicate.title}" (${duplicate.releaseYear}) is already in your catalog! You cannot upload the same movie twice.`
      );
      return;
    }

    let serializedCredits = '[]';
    try {
      const compactCredits = credits.slice(0, 14).map((c) => ({
        name: String(c.name || '').slice(0, 80),
        role: c.role === 'DIRECTOR' ? 'DIRECTOR' : 'ACTOR',
        characterName: String(c.characterName || '').slice(0, 80),
        imageUrl: String(c.imageUrl || '').slice(0, 900),
      }));
      const rawJson = JSON.stringify(compactCredits);
      serializedCredits = rawJson.length <= 14800 ? rawJson : '[]';
    } catch {
      serializedCredits = '[]';
    }

    setIsSaving(true);
    try {
      await persistMediaItemToFirestore(draftItem, serializedCredits);
      setStatusMessage(
        `Successfully ${editingId ? 'updated' : 'published'} "${draftItem.title}" in Cloud Firestore!`
      );
      resetForm();
    } catch (error) {
      console.error('Failed to save media item to Firestore:', error);
      setStatusMessage(
        `Failed to save "${draftItem.title}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      setIsSaving(false);
    }
  };

  const [isClearingAll, setIsClearingAll] = useState<boolean>(false);
  const [confirmingClearAll, setConfirmingClearAll] = useState<boolean>(false);

  const handleClearEntireCatalog = async () => {
    if (!currentUser || !isAdmin) return;
    setIsClearingAll(true);
    setConfirmingClearAll(false);
    try {
      const snap = await getDocs(collection(db, 'catalog'));
      const batchPromises = snap.docs.map((docSnap) =>
        deleteDoc(doc(db, 'catalog', docSnap.id)).catch(() => {})
      );
      await Promise.all(batchPromises);
      setStatusMessage(
        `Successfully removed all ${snap.size} movies from the catalog.`
      );
      resetForm();
    } catch (error) {
      console.error('Failed to clear entire catalog:', error);
      setStatusMessage(
        `Failed to clear catalog: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      setIsClearingAll(false);
    }
  };

  const handleDeleteFromFirestore = async (
    itemId: string,
    itemTitle: string
  ) => {
    if (!currentUser || !isAdmin) return;
    try {
      await deleteDoc(doc(db, 'catalog', itemId));
      setStatusMessage(`Removed "${itemTitle}" from catalog.`);
      if (editingId === itemId) resetForm();
    } catch (error) {
      console.error('Failed to delete media item from Firestore:', error);
      setStatusMessage(
        `Failed to delete "${itemTitle}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  };

  const openSupportCount = supportMessages.filter(
    (m) => m.status === 'open'
  ).length;

  const currentDraftPreviewItem =
    showLivePreview && title.trim() ? buildDraftMediaItemFromForm() : null;

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.22 }}
          data-admin-studio="true"
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-2 sm:p-5 overflow-y-auto"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-studio-title"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.94, y: 18 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 12 }}
            transition={{ type: 'spring', stiffness: 320, damping: 28 }}
            className="w-full max-w-6xl rounded-3xl bg-[#0F1117] border border-[#292C35] shadow-2xl overflow-hidden my-auto flex flex-col max-h-[92vh]"
          >
            {/* Tier 1: Modal Identity & Global Utility Actions */}
            <div className="px-3 py-3 sm:px-6 sm:py-4 border-b border-[#292C35] bg-[#14161D] flex flex-col gap-3 shrink-0">
              <div className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
                <div className="flex items-center gap-2.5 sm:gap-4 min-w-0 flex-1">
                  <div className="h-8 sm:h-10 flex items-center justify-center shrink-0">
                    <img
                      src={LOGO_ASSET_URL}
                      alt="ZappyFun Logo"
                      className="h-8 sm:h-10 w-auto max-w-[120px] sm:max-w-[136px] object-contain select-none pointer-events-none"
                    />
                  </div>
                  <div className="min-w-0 border-l border-[#292C35] pl-2.5 sm:pl-4 flex-1">
                    <h2
                      id="admin-studio-title"
                      className="text-xs sm:text-lg font-bold text-white font-display truncate"
                    >
                      Admin Studio — Catalog &amp; Support Center
                    </h2>
                    <p className="text-[10px] sm:text-xs text-[#A7A9B4] truncate">
                      {isAdmin
                        ? `${catalog.length} movies published · Admin: ${currentUser?.email}`
                        : `Restricted to ${ADMIN_EMAIL}`}
                    </p>
                  </div>
                </div>

                {/* Global Utility Toolbar + Close Button */}
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0 max-w-full">
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(
                        ZAPPYFUN_FIRESTORE_RULES_SNIPPET
                      );
                      setRulesCopied(true);
                      setShowRulesDrawer((prev) => !prev);
                      setStatusMessage(
                        'Copied updated Firestore Security Rules to clipboard! Paste them into Firebase Console -> Firestore Database -> Rules.'
                      );
                      setTimeout(() => setRulesCopied(false), 3000);
                    }}
                    className="min-h-[36px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-[#252832] hover:bg-[#292C35] border border-[#FFC400]/40 text-[11px] sm:text-xs font-bold text-[#FFC400] flex items-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <Copy className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {rulesCopied
                        ? 'Rules Copied!'
                        : showRulesDrawer
                          ? 'Hide Rules'
                          : 'Security Rules'}
                    </span>
                  </button>

                  <div
                    className="min-h-[36px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-[#08090D] border border-[#292C35] text-[11px] sm:text-xs font-bold text-white/90 hidden xs:flex items-center gap-1.5 select-none"
                    title="Running exclusively on ZappyFun Firebase"
                  >
                    <Database className="w-3.5 h-3.5 text-[#22C55E] shrink-0" />
                    <span>DB: zappyfun</span>
                  </div>

                  <button
                    type="button"
                    onClick={onClose}
                    className="h-9 w-9 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-[#A7A9B4] hover:text-white flex items-center justify-center cursor-pointer shrink-0 transition-colors"
                    aria-label="Close Admin Studio"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Tier 2: Dedicated Navigation Tab Bar */}
              {isAdmin && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-[#292C35]/80">
                  <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
                    <button
                      type="button"
                      onClick={() => setActiveAdminTab('catalog')}
                      className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
                        activeAdminTab === 'catalog'
                          ? 'bg-[#FFC400] text-[#08090D] shadow-sm'
                          : 'bg-[#08090D] border border-[#292C35] text-[#A7A9B4] hover:text-white'
                      }`}
                    >
                      <Film className="w-3.5 h-3.5 shrink-0" />
                      <span>Catalog ({catalog.length})</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveAdminTab('support')}
                      className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
                        activeAdminTab === 'support'
                          ? 'bg-[#FFC400] text-[#08090D] shadow-sm'
                          : 'bg-[#08090D] border border-[#292C35] text-[#A7A9B4] hover:text-white'
                      }`}
                    >
                      <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                      <span>Support ({supportMessages.length})</span>
                      {openSupportCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded-md bg-[#08090D] text-[#FFC400] text-[10px] font-extrabold">
                          {openSupportCount}
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveAdminTab('legal')}
                      className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
                        activeAdminTab === 'legal'
                          ? 'bg-[#FFC400] text-[#08090D] shadow-sm'
                          : 'bg-[#08090D] border border-[#292C35] text-[#A7A9B4] hover:text-white'
                      }`}
                    >
                      <FileText className="w-3.5 h-3.5 shrink-0" />
                      <span>Legal &amp; Policies</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveAdminTab('apk')}
                      className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
                        activeAdminTab === 'apk'
                          ? 'bg-[#FFC400] text-[#08090D] shadow-sm'
                          : 'bg-[#08090D] border border-[#292C35] text-[#A7A9B4] hover:text-white'
                      }`}
                    >
                      <Smartphone className="w-3.5 h-3.5 shrink-0" />
                      <span>Android APK</span>
                      {apkDraft.enabled && apkDraft.apkUrl && (
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            activeAdminTab === 'apk'
                              ? 'bg-[#08090D]'
                              : 'bg-emerald-400'
                          }`}
                        />
                      )}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#A7A9B4] font-mono-tabular">
                    <span className="hidden md:inline text-[#747784]">
                      DB: {ACTIVE_FIREBASE_PROJECT_ID}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Expandable Firestore Security Rules Drawer */}
            {showRulesDrawer && (
              <div className="mx-4 sm:mx-6 mt-4 rounded-2xl bg-[#14161D] border border-[#FFC400]/50 p-4 space-y-2.5 shrink-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs text-[#D4D6DF]">
                    <span className="font-bold text-[#FFC400]">
                      Updated Firestore Security Rules ({ACTIVE_FIREBASE_PROJECT_ID})
                    </span>{' '}
                    — Paste into{' '}
                    <strong className="text-white">
                      Firebase Console → Firestore Database → Rules
                    </strong>{' '}
                    and click <strong className="text-white">Publish</strong>.
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(
                          ZAPPYFUN_FIRESTORE_RULES_SNIPPET
                        );
                        setRulesCopied(true);
                        setTimeout(() => setRulesCopied(false), 3000);
                      }}
                      className="px-3 py-1 rounded-lg bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D] text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{rulesCopied ? 'Copied!' : 'Copy Code'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowRulesDrawer(false)}
                      className="px-2.5 py-1 rounded-lg bg-[#08090D] border border-[#292C35] text-xs text-[#A7A9B4] hover:text-white cursor-pointer"
                    >
                      Close
                    </button>
                  </div>
                </div>
                <pre className="p-3 rounded-xl bg-[#08090D] border border-[#292C35] text-[11px] text-[#D4D6DF] font-mono overflow-x-auto max-h-48 select-all">
                  {ZAPPYFUN_FIRESTORE_RULES_SNIPPET}
                </pre>
              </div>
            )}

            {/* Status / Error Banner */}
            {(statusMessage || errorMessage) && (
              <motion.div
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                className={`mx-4 sm:mx-6 mt-4 px-4 py-3 rounded-xl border text-xs flex items-center justify-between gap-3 shrink-0 ${
                  errorMessage
                    ? 'bg-red-500/10 border-red-500/30 text-red-200'
                    : 'bg-[#FFC400]/10 border-[#FFC400]/40 text-white'
                }`}
              >
                <div className="flex items-center gap-2">
                  {errorMessage ? (
                    <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-[#FFC400]" />
                  )}
                  <span>{errorMessage || statusMessage}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setErrorMessage(null);
                    setStatusMessage(null);
                  }}
                  className="text-[#A7A9B4] hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </motion.div>
            )}

            {/* Modal Body */}
            <div className="p-4 sm:p-6 overflow-y-auto space-y-6 flex-1">
              {!isAdmin ? (
                <div className="rounded-3xl bg-[#14161D] border border-[#292C35] p-8 sm:p-10 text-center max-w-xl mx-auto my-6 space-y-5">
                  <div className="w-16 h-16 rounded-2xl bg-[#FFC400]/15 border border-[#FFC400]/40 flex items-center justify-center mx-auto text-[#FFC400]">
                    <ShieldCheck className="w-8 h-8" />
                  </div>
                  <h3 className="text-xl sm:text-2xl font-bold text-white font-display">
                    Admin Panel Access Restricted
                  </h3>
                  <p className="text-xs sm:text-sm text-[#A7A9B4] leading-relaxed">
                    Only <strong className="text-[#FFC400]">{ADMIN_EMAIL}</strong> has permission to manage the catalog and read user support messages.
                  </p>
                  {currentUser && (
                    <p className="text-xs text-[#FFC400] font-mono-tabular">
                      Currently signed in as: {currentUser.email}
                    </p>
                  )}
                  <form
                    onSubmit={handleAdminEmailSignIn}
                    className="max-w-md mx-auto space-y-3.5 text-left pt-2"
                  >
                    <div>
                      <label className="block text-xs font-bold text-[#A7A9B4] uppercase tracking-wider mb-1">
                        Admin Email
                      </label>
                      <input
                        type="email"
                        value={adminEmailInput}
                        onChange={(e) => setAdminEmailInput(e.target.value)}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white placeholder-[#5A5E70] focus:outline-none focus:border-[#FFC400]"
                        placeholder={ADMIN_EMAIL}
                        required
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-bold text-[#A7A9B4] uppercase tracking-wider">
                          Password
                        </label>
                        <button
                          type="button"
                          onClick={handleAdminPasswordReset}
                          className="text-xs text-[#FFC400] hover:underline"
                        >
                          Reset password?
                        </button>
                      </div>
                      <input
                        type="password"
                        value={adminPasswordInput}
                        onChange={(e) => setAdminPasswordInput(e.target.value)}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white placeholder-[#5A5E70] focus:outline-none focus:border-[#FFC400]"
                        placeholder="••••••••"
                        required
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={isAdminLoggingIn}
                      className="w-full py-3 rounded-xl bg-[#FFC400] text-[#08090D] font-bold text-xs hover:bg-[#FFD54A] flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-[#FFC400]/20 disabled:opacity-50 transition-all"
                    >
                      {isAdminLoggingIn ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Signing In...</span>
                        </>
                      ) : (
                        <>
                          <LogIn className="w-3.5 h-3.5" />
                          <span>Sign in as Admin ({ADMIN_EMAIL})</span>
                        </>
                      )}
                    </button>

                    <div className="relative my-3">
                      <div className="absolute inset-0 flex items-center">
                        <div className="w-full border-t border-[#292C35]" />
                      </div>
                      <div className="relative flex justify-center text-xs">
                        <span className="px-3 bg-[#14161D] text-[#7E8292] uppercase font-bold tracking-wider text-[10px]">
                          Or authenticate with
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={handleAdminGithubSignIn}
                      disabled={isAdminLoggingIn || isAdminGithubLoading}
                      className="w-full py-2.5 px-4 rounded-xl bg-[#08090D] hover:bg-[#1A1D27] border border-[#292C35] text-white font-semibold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-50"
                    >
                      {isAdminGithubLoading ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-white" />
                          <span>Connecting to GitHub...</span>
                        </>
                      ) : (
                        <>
                          <svg
                            className="w-3.5 h-3.5 fill-current text-white shrink-0"
                            viewBox="0 0 24 24"
                            aria-hidden="true"
                          >
                            <path
                              fillRule="evenodd"
                              clipRule="evenodd"
                              d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
                            />
                          </svg>
                          <span>Continue with GitHub ({ADMIN_EMAIL})</span>
                        </>
                      )}
                    </button>
                  </form>
                </div>
              ) : activeAdminTab === 'legal' ? (
                /* =========================================================
                    LEGAL & POLICIES EDITOR TAB
                ========================================================= */
                <form
                  onSubmit={handleSaveLegalToFirestore}
                  className="space-y-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#292C35] pb-4">
                    <div>
                      <h3 className="text-base sm:text-lg font-bold text-white font-display flex items-center gap-2">
                        <FileText className="w-5 h-5 text-[#FFC400]" />
                        <span>Legal Documents &amp; Official Contact Editor</span>
                      </h3>
                      <p className="text-xs text-[#A7A9B4] mt-1">
                        Edit Terms of Use, Privacy Policy, Cookie Policy, Disclaimer, and About pages.
                      </p>
                    </div>
                    <button
                      type="submit"
                      disabled={isSavingLegal}
                      className="min-h-[38px] px-4 py-2 rounded-xl bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D] text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow-lg shadow-[#FFC400]/20 disabled:opacity-60"
                    >
                      {isSavingLegal ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Saving...</span>
                        </>
                      ) : (
                        <>
                          <Save className="w-3.5 h-3.5" />
                          <span>Save All Legal Pages</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {(
                      [
                        { id: 'terms', label: 'Terms of Use' },
                        { id: 'privacy', label: 'Privacy Policy' },
                        { id: 'about', label: 'About' },
                        { id: 'disclaimer', label: 'Disclaimer & Copyright' },
                        { id: 'advertising', label: 'Cookie Policy' },
                      ] as const
                    ).map((sec) => (
                      <button
                        key={sec.id}
                        type="button"
                        onClick={() => setActiveLegalSection(sec.id)}
                        className={`min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors ${
                          activeLegalSection === sec.id
                            ? 'bg-[#FFC400] text-[#08090D]'
                            : 'bg-[#14161D] border border-[#292C35] text-[#A7A9B4] hover:text-white'
                        }`}
                      >
                        {sec.label}
                      </button>
                    ))}
                  </div>

                  <div className="rounded-2xl bg-[#14161D] border border-[#292C35] p-4 sm:p-5 space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          Section Title
                        </label>
                        <input
                          type="text"
                          value={
                            legalDraft[activeLegalSection]?.title ||
                            DEFAULT_LEGAL_PAGES[activeLegalSection].title
                          }
                          onChange={(e) =>
                            updateLegalSectionField(
                              activeLegalSection,
                              'title',
                              e.target.value
                            )
                          }
                          className="w-full h-10 px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white font-bold focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          Subtitle / Effective Date
                        </label>
                        <input
                          type="text"
                          value={
                            legalDraft[activeLegalSection]?.subtitle ||
                            DEFAULT_LEGAL_PAGES[activeLegalSection].subtitle
                          }
                          onChange={(e) =>
                            updateLegalSectionField(
                              activeLegalSection,
                              'subtitle',
                              e.target.value
                            )
                          }
                          className="w-full h-10 px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-[#FFC400] focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          Official Contact Email
                        </label>
                        <input
                          type="email"
                          value={legalDraft.contactEmail || OFFICIAL_CONTACT_EMAIL}
                          onChange={(e) =>
                            setLegalDraft((prev) => ({
                              ...prev,
                              contactEmail: e.target.value,
                            }))
                          }
                          className="w-full h-10 px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                        Document Body
                      </label>
                      <textarea
                        rows={12}
                        value={
                          legalDraft[activeLegalSection]?.body ||
                          DEFAULT_LEGAL_PAGES[activeLegalSection].body
                        }
                        onChange={(e) =>
                          updateLegalSectionField(
                            activeLegalSection,
                            'body',
                            e.target.value
                          )
                        }
                        className="w-full p-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white leading-relaxed focus:outline-none focus:border-[#FFC400]"
                      />
                    </div>
                  </div>
                </form>
              ) : activeAdminTab === 'apk' ? (
                /* =========================================================
                    ANDROID APK MANAGER TAB
                ========================================================= */
                <form onSubmit={handleSaveAndroidApk} className="space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#292C35] pb-4">
                    <div>
                      <h3 className="text-base sm:text-lg font-bold text-white font-display flex items-center gap-2">
                        <Smartphone className="w-5 h-5 text-[#FFC400]" />
                        <span>Android App &amp; APK Manager</span>
                      </h3>
                      <p className="text-xs text-[#A7A9B4] mt-1">
                        Upload your ZappyFun Android `.apk` build or paste a direct download link to publish it for users.
                      </p>
                    </div>
                    <button
                      type="submit"
                      disabled={isSavingApk || isUploadingApkFile}
                      className="min-h-[38px] px-4 py-2 rounded-xl bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D] text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow-lg shadow-[#FFC400]/20 disabled:opacity-60"
                    >
                      {isSavingApk ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Saving...</span>
                        </>
                      ) : (
                        <>
                          <Save className="w-3.5 h-3.5" />
                          <span>Save &amp; Publish APK</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* Enable / Disable Download Visibility Toggle */}
                  <div className="rounded-2xl bg-[#14161D] border border-[#292C35] p-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-0.5 min-w-0">
                      <p className="text-sm font-bold text-white">
                        Show &ldquo;Download Android App&rdquo; on ZappyFun
                      </p>
                      <p className="text-xs text-[#A7A9B4]">
                        Displays the Android APK download button in the sidebar, mobile header, and footer.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setApkDraft((prev) => ({
                          ...prev,
                          enabled: !prev.enabled,
                        }))
                      }
                      className={`min-h-[36px] px-4 py-1.5 rounded-xl text-xs font-bold cursor-pointer border transition-colors ${
                        apkDraft.enabled
                          ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                          : 'bg-[#08090D] border-[#292C35] text-[#A7A9B4] hover:text-white'
                      }`}
                    >
                      {apkDraft.enabled ? 'Enabled (Live)' : 'Hidden (Off)'}
                    </button>
                  </div>

                  {/* Upload APK File OR Paste Direct Link */}
                  <div className="rounded-2xl bg-[#14161D] border border-[#292C35] p-4 sm:p-5 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#292C35]">
                      <div>
                        <p className="text-xs font-bold text-white uppercase tracking-wide">
                          1. Upload `.apk` Build File
                        </p>
                        <p className="text-[11px] text-[#A7A9B4] mt-0.5">
                          Upload an `.apk` directly (up to 150 MB) or paste a GitHub Releases / Google Drive / Dropbox link below.
                        </p>
                      </div>
                      <div>
                        <input
                          ref={apkFileInputRef}
                          type="file"
                          accept=".apk,application/vnd.android.package-archive"
                          onChange={handleUploadApkFile}
                          className="hidden"
                        />
                        <button
                          type="button"
                          disabled={isUploadingApkFile}
                          onClick={() => apkFileInputRef.current?.click()}
                          className="min-h-[38px] px-4 py-2 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#FFC400]/50 text-[#FFC400] text-xs font-bold flex items-center gap-2 cursor-pointer transition-colors disabled:opacity-60 whitespace-nowrap"
                        >
                          {isUploadingApkFile ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" />
                              <span>Uploading APK...</span>
                            </>
                          ) : (
                            <>
                              <Upload className="w-4 h-4" />
                              <span>Choose `.apk` File</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-xs font-semibold text-[#A7A9B4]">
                        2. Direct APK Download URL (GitHub Releases, Google Drive, Firebase Storage, or Uploaded Path)
                      </label>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          value={apkDraft.apkUrl}
                          onChange={(e) =>
                            setApkDraft((prev) => ({
                              ...prev,
                              apkUrl: e.target.value,
                            }))
                          }
                          placeholder="https://github.com/your-repo/releases/download/v1.0.0/ZappyFun.apk"
                          className="flex-1 px-3.5 py-2.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white placeholder:text-[#747784] focus:outline-none focus:border-[#FFC400] font-mono-tabular"
                        />
                        {apkDraft.apkUrl.trim() && (
                          <a
                            href={
                              normalizeDirectApkDownloadUrl(apkDraft.apkUrl) ||
                              apkDraft.apkUrl
                            }
                            download={apkDraft.fileName || 'ZappyFun.apk'}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="min-h-[40px] px-3.5 py-2 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center justify-center gap-1.5 whitespace-nowrap"
                          >
                            <Download className="w-3.5 h-3.5 text-[#FFC400]" />
                            <span>Test Link</span>
                          </a>
                        )}
                      </div>
                      <p className="text-[11px] text-[#747784]">
                        Google Drive share links and Dropbox links are automatically converted into instant direct-download URLs on save.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 pt-1">
                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          App Name
                        </label>
                        <input
                          type="text"
                          value={apkDraft.appName}
                          onChange={(e) =>
                            setApkDraft((prev) => ({
                              ...prev,
                              appName: e.target.value,
                            }))
                          }
                          placeholder="ZappyFun Android"
                          className="w-full px-3 py-2 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          Version
                        </label>
                        <input
                          type="text"
                          value={apkDraft.version}
                          onChange={(e) =>
                            setApkDraft((prev) => ({
                              ...prev,
                              version: e.target.value,
                            }))
                          }
                          placeholder="1.0.0"
                          className="w-full px-3 py-2 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white font-mono-tabular focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          File Size
                        </label>
                        <input
                          type="text"
                          value={apkDraft.fileSizeMb}
                          onChange={(e) =>
                            setApkDraft((prev) => ({
                              ...prev,
                              fileSizeMb: e.target.value,
                            }))
                          }
                          placeholder="e.g. 18.5 MB"
                          className="w-full px-3 py-2 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white font-mono-tabular focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          Min Android
                        </label>
                        <input
                          type="text"
                          value={apkDraft.minAndroid}
                          onChange={(e) =>
                            setApkDraft((prev) => ({
                              ...prev,
                              minAndroid: e.target.value,
                            }))
                          }
                          placeholder="Android 8.0+"
                          className="w-full px-3 py-2 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                          Download File Name
                        </label>
                        <input
                          type="text"
                          value={apkDraft.fileName}
                          onChange={(e) =>
                            setApkDraft((prev) => ({
                              ...prev,
                              fileName: e.target.value,
                            }))
                          }
                          placeholder="ZappyFun-v1.0.0.apk"
                          className="w-full px-3 py-2 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white font-mono-tabular focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div className="flex items-end justify-end">
                        {apkDraft.apkUrl && (
                          <button
                            type="button"
                            onClick={() =>
                              setApkDraft((prev) => ({
                                ...prev,
                                enabled: false,
                                apkUrl: '',
                                fileSizeMb: '',
                              }))
                            }
                            className="min-h-[38px] px-3.5 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-xs font-semibold text-red-300 flex items-center gap-1.5 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Clear APK Link</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-[#A7A9B4] mb-1">
                        Release Notes (What&apos;s New)
                      </label>
                      <textarea
                        rows={4}
                        value={apkDraft.releaseNotes}
                        onChange={(e) =>
                          setApkDraft((prev) => ({
                            ...prev,
                            releaseNotes: e.target.value,
                          }))
                        }
                        placeholder="Describe what is new in this Android build..."
                        className="w-full p-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white leading-relaxed focus:outline-none focus:border-[#FFC400]"
                      />
                    </div>
                  </div>
                </form>
              ) : activeAdminTab === 'support' ? (
                /* =========================================================
                    USER SUPPORT MESSAGES INBOX TAB
                ========================================================= */
                <div className="space-y-5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#292C35] pb-4">
                    <div>
                      <h3 className="text-base sm:text-lg font-bold text-white font-display flex items-center gap-2">
                        <MessageSquare className="w-5 h-5 text-[#FFC400]" />
                        <span>
                          User Support Messages ({supportMessages.length})
                        </span>
                      </h3>
                      <p className="text-xs text-[#A7A9B4] mt-1">
                        Every message sent by users on the Support page appears here in real time.
                      </p>
                    </div>

                    <div className="flex items-center gap-3 text-xs text-[#A7A9B4] font-mono-tabular">
                      <span>Open: {openSupportCount}</span>
                      <span>·</span>
                      <span>
                        Resolved: {supportMessages.length - openSupportCount}
                      </span>
                    </div>
                  </div>

                  {supportMessages.length === 0 ? (
                    <div className="rounded-2xl bg-[#14161D] border border-[#292C35] p-10 text-center space-y-3">
                      <MessageSquare className="w-10 h-10 text-[#747784] mx-auto" />
                      <p className="text-sm font-bold text-white">
                        No Support Messages Yet
                      </p>
                      <p className="text-xs text-[#A7A9B4] max-w-md mx-auto">
                        When users submit the contact form on the Support page, their message, email, and phone number will appear right here.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-3.5">
                      {supportMessages.map((msg) => {
                        const isResolved = msg.status === 'resolved';
                        return (
                          <div
                            key={msg.id}
                            className={`rounded-2xl border p-4 sm:p-5 space-y-3 transition-colors ${
                              isResolved
                                ? 'bg-[#08090D] border-[#292C35] opacity-80'
                                : 'bg-[#14161D] border-[#FFC400]/50'
                            }`}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div className="space-y-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span
                                    className={`text-xs font-bold uppercase tracking-wider ${
                                      isResolved
                                        ? 'text-emerald-400'
                                        : 'text-[#FFC400]'
                                    }`}
                                  >
                                    {isResolved ? 'Resolved' : 'New / Open'}
                                  </span>
                                  <span className="text-[#747784]">·</span>
                                  <h4 className="text-sm sm:text-base font-bold text-white">
                                    {msg.firstName} {msg.lastName}
                                  </h4>
                                </div>

                                <div className="flex flex-wrap items-center gap-4 text-xs text-[#A7A9B4] pt-0.5">
                                  <span className="inline-flex items-center gap-1.5">
                                    <Mail className="w-3.5 h-3.5 text-[#FFC400]" />
                                    <a
                                      href={`mailto:${msg.email}`}
                                      className="hover:underline text-white"
                                    >
                                      {msg.email}
                                    </a>
                                  </span>
                                  {msg.phone && (
                                    <span className="inline-flex items-center gap-1.5">
                                      <Phone className="w-3.5 h-3.5 text-[#747784]" />
                                      <span>{msg.phone}</span>
                                    </span>
                                  )}
                                  <span className="inline-flex items-center gap-1.5 text-[#747784]">
                                    <Clock className="w-3.5 h-3.5" />
                                    <span>
                                      {new Date(msg.createdAtMs).toLocaleString()}
                                    </span>
                                  </span>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {onUpdateSupportStatus && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onUpdateSupportStatus(
                                        msg,
                                        isResolved ? 'open' : 'resolved'
                                      )
                                    }
                                    className={`min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors ${
                                      isResolved
                                        ? 'bg-[#252832] hover:bg-[#292C35] text-white'
                                        : 'bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D]'
                                    }`}
                                  >
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                    <span>
                                      {isResolved ? 'Reopen' : 'Mark Resolved'}
                                    </span>
                                  </button>
                                )}

                                {onDeleteSupportMessage && (
                                  <button
                                    type="button"
                                    onClick={() => onDeleteSupportMessage(msg)}
                                    className="min-h-[36px] px-3 py-1.5 rounded-xl bg-red-500/15 hover:bg-red-500/25 text-red-300 text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors"
                                    title="Delete message"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                    <span>Delete</span>
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="p-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white whitespace-pre-wrap leading-relaxed">
                              {msg.message}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                /* =========================================================
                    CATALOG, MULTI-LINK BATCH IMPORTER & DIRECT JUSTWATCH TAB
                ========================================================= */
                <div className="space-y-6 min-w-0">
                  {/* HERO BANNER 8-MOVIE DAILY CYCLE (24h Batch Rotation / 28h Movie Tenure) */}
                  {heroBatchInfo && (
                    <div className="rounded-2xl bg-[#14161D] border border-[#292C35] p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 min-w-0">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Clock className="w-4 h-4 text-[#FFC400]" />
                          <h3 className="text-xs sm:text-sm font-bold text-white font-display">
                            Hero Banner 8-Movie Daily Cycle — Batch #{heroBatchInfo.activeBatchNumber} of {heroBatchInfo.totalBatches} ({heroBatchInfo.currentHeroMovies.length} Movies Active)
                          </h3>
                        </div>
                        <p className="text-xs text-[#A7A9B4]">
                          Shows 8 movies for 24 hours (with a 28-hour spotlight tenure window per movie), then automatically rotates to the next 8 movies (Next rotation in ~{heroBatchInfo.hoursUntilNextBatch}h).
                        </p>
                        {heroBatchInfo.currentHeroMovies.length > 0 && (
                          <p className="text-[11px] text-[#FFC400] truncate max-w-3xl">
                            Current 8 Hero Movies:{' '}
                            {heroBatchInfo.currentHeroMovies
                              .map((m, idx) => `${idx + 1}. ${m.title}`)
                              .join(' · ')}
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {onResetHeroCycleNow && (
                          <button
                            type="button"
                            onClick={() => onResetHeroCycleNow()}
                            className="min-h-[36px] px-3 py-1.5 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white cursor-pointer"
                          >
                            Restart 24h Cycle Now
                          </button>
                        )}
                        {onAdvanceHeroBatch && (
                          <button
                            type="button"
                            onClick={() => onAdvanceHeroBatch()}
                            className="min-h-[36px] px-3.5 py-1.5 rounded-xl bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D] text-xs font-bold cursor-pointer"
                          >
                            Rotate Next 8 Movies Now
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* =========================================================
                      MOVIE UPLOADER (TMDB IDs + RELEASE DATE + BULK JUSTWATCH)
                  ========================================================= */}
                  <div className="rounded-2xl bg-[#14161D] border border-[#E50000]/40 p-4 sm:p-6 space-y-4">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2">
                          {tmdbUploadMode === 'date' ? (
                            <Calendar className="w-4 h-4 text-[#E50000] shrink-0" />
                          ) : tmdbUploadMode === 'justwatch' ? (
                            <Link2 className="w-4 h-4 text-[#E50000] shrink-0" />
                          ) : (
                            <Hash className="w-4 h-4 text-[#E50000] shrink-0" />
                          )}
                          <h3 className="text-sm sm:text-base font-bold text-white font-display">
                            {tmdbUploadMode === 'justwatch'
                              ? 'Bulk JustWatch Link Uploader'
                              : 'Upload Movies by TMDB ID'}
                          </h3>
                        </div>
                        <p className="text-xs text-[#A7A9B4]">
                          {tmdbUploadMode === 'date'
                            ? 'Select a release date (From and To) to automatically discover and upload all TMDB movies released during those dates.'
                            : tmdbUploadMode === 'justwatch'
                            ? 'Paste 1 to 500 JustWatch movie links (one per line or comma-separated) to extract posters, cast, TMDB IDs, and publish automatically.'
                            : 'Enter a single TMDB Movie ID, paste up to 500 IDs, pick a release date range, or import bulk JustWatch links.'}
                        </p>
                      </div>

                      {/* Segmented Single / Bulk / By Date / JustWatch Switch */}
                      <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-[#08090D] border border-[#292C35] self-start lg:self-auto shrink-0">
                        <button
                          type="button"
                          disabled={isTmdbBatchRunning || isDiscoveringByDate}
                          onClick={() => setTmdbUploadMode('single')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            tmdbUploadMode === 'single'
                              ? 'bg-[#E50000] text-white'
                              : 'text-[#A7A9B4] hover:text-white'
                          }`}
                        >
                          Single ID
                        </button>
                        <button
                          type="button"
                          disabled={isTmdbBatchRunning || isDiscoveringByDate}
                          onClick={() => setTmdbUploadMode('bulk')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            tmdbUploadMode === 'bulk'
                              ? 'bg-[#E50000] text-white'
                              : 'text-[#A7A9B4] hover:text-white'
                          }`}
                        >
                          Bulk IDs
                        </button>
                        <button
                          type="button"
                          disabled={isTmdbBatchRunning || isDiscoveringByDate}
                          onClick={() => setTmdbUploadMode('date')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            tmdbUploadMode === 'date'
                              ? 'bg-[#E50000] text-white'
                              : 'text-[#A7A9B4] hover:text-white'
                          }`}
                        >
                          By Date
                        </button>
                        <button
                          type="button"
                          disabled={isTmdbBatchRunning || isDiscoveringByDate}
                          onClick={() => setTmdbUploadMode('justwatch')}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            tmdbUploadMode === 'justwatch'
                              ? 'bg-[#E50000] text-white'
                              : 'text-[#A7A9B4] hover:text-white'
                          }`}
                        >
                          JustWatch Links
                        </button>
                      </div>
                    </div>

                    {tmdbUploadMode === 'single' ? (
                      <div className="flex flex-col sm:flex-row gap-2.5">
                        <input
                          type="text"
                          inputMode="numeric"
                          value={singleTmdbIdInput}
                          disabled={isExtractingSingleTmdb}
                          onChange={(e) => setSingleTmdbIdInput(e.target.value)}
                          onPaste={(e) => {
                            const pasted = e.clipboardData?.getData('text') || '';
                            const parsed = parseBulkTmdbIds(pasted);
                            if (parsed.ids.length > 1) {
                              e.preventDefault();
                              setTmdbUploadMode('bulk');
                              setBulkTmdbIdsInput(parsed.ids.join('\n'));
                              setSingleTmdbIdInput('');
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSingleTmdbUpload(false);
                            }
                          }}
                          placeholder="e.g. 157336 (or paste multiple IDs separated by commas/lines)"
                          className="flex-1 min-h-[44px] px-4 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white placeholder:text-[#747784] focus:outline-none focus:border-[#E50000] font-mono-tabular"
                        />

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={
                              isExtractingSingleTmdb || !singleTmdbIdInput.trim()
                            }
                            onClick={() => void handleSingleTmdbUpload(false)}
                            className="min-h-[44px] flex-1 sm:flex-none px-4 py-2 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            {isExtractingSingleTmdb ? (
                              <Loader2 className="w-4 h-4 animate-spin text-[#E50000]" />
                            ) : (
                              <Eye className="w-4 h-4 text-[#A7A9B4]" />
                            )}
                            <span>Fetch &amp; Edit</span>
                          </button>

                          <button
                            type="button"
                            disabled={
                              isExtractingSingleTmdb || !singleTmdbIdInput.trim()
                            }
                            onClick={() => void handleSingleTmdbUpload(true)}
                            className="min-h-[44px] flex-1 sm:flex-none px-4 py-2 rounded-xl bg-[#E50000] hover:bg-[#CC0000] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            {isExtractingSingleTmdb ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Upload className="w-4 h-4" />
                            )}
                            <span>Upload Now</span>
                          </button>
                        </div>
                      </div>
                    ) : tmdbUploadMode === 'bulk' ? (
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#A7A9B4] font-mono-tabular">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-white font-semibold">
                              {parsedTmdbBulk.ids.length} / 500 IDs detected
                            </span>
                            {tmdbBulkAlreadyInCatalogCount > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-amber-400">
                                  {tmdbBulkAlreadyInCatalogCount} already in catalog (will skip)
                                </span>
                              </>
                            )}
                          </div>

                          {bulkTmdbIdsInput && (
                            <button
                              type="button"
                              disabled={isTmdbBatchRunning}
                              onClick={() => {
                                setBulkTmdbIdsInput('');
                                setTmdbBatchResults([]);
                              }}
                              className="text-[#A7A9B4] hover:text-white underline cursor-pointer whitespace-nowrap"
                            >
                              Clear
                            </button>
                          )}
                        </div>

                        <textarea
                          rows={4}
                          value={bulkTmdbIdsInput}
                          disabled={isTmdbBatchRunning}
                          onChange={(e) => setBulkTmdbIdsInput(e.target.value)}
                          placeholder={
                            'Paste TMDB Movie IDs line-separated or comma-separated, e.g.:\n157336, 27205, 693134\n533535\n1184918'
                          }
                          className="w-full p-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white placeholder:text-[#747784] focus:outline-none focus:border-[#E50000] font-mono-tabular leading-relaxed"
                        />

                        {parsedTmdbBulk.invalidTokens.length > 0 && (
                          <p className="text-[11px] text-amber-400 font-mono-tabular">
                            Ignored non-ID entries: {parsedTmdbBulk.invalidTokens.join(', ')}
                          </p>
                        )}

                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <p className="text-[11px] text-[#747784] min-w-0">
                            Supports commas, new lines, spaces, or TMDB movie URLs. Duplicates are skipped automatically.
                          </p>

                          <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                            {isTmdbBatchRunning ? (
                              <button
                                type="button"
                                onClick={() => {
                                  cancelTmdbBatchRef.current = true;
                                }}
                                className="min-h-[42px] w-full sm:w-auto justify-center px-4 py-2 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 text-xs font-bold flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                              >
                                <X className="w-4 h-4 shrink-0" />
                                <span className="font-mono-tabular">
                                  Stop Batch ({tmdbBatchCompleted}/{tmdbBatchTotal})
                                </span>
                              </button>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={parsedTmdbBulk.ids.length === 0}
                                  onClick={() => void handleRunTmdbBulkBatch(false)}
                                  className="min-h-[42px] w-full sm:w-auto justify-center px-4 py-2 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                                >
                                  <Eye className="w-4 h-4 text-[#A7A9B4] shrink-0" />
                                  <span className="font-mono-tabular">
                                    Preview All ({parsedTmdbBulk.ids.length})
                                  </span>
                                </button>

                                <button
                                  type="button"
                                  disabled={parsedTmdbBulk.ids.length === 0}
                                  onClick={() => void handleRunTmdbBulkBatch(true)}
                                  className="min-h-[42px] w-full sm:w-auto justify-center px-5 py-2 rounded-xl bg-[#E50000] hover:bg-[#CC0000] text-white text-xs sm:text-sm font-bold flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                                >
                                  <Upload className="w-4 h-4 shrink-0" />
                                  <span className="font-mono-tabular">
                                    Upload &amp; Publish All ({parsedTmdbBulk.ids.length})
                                  </span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : tmdbUploadMode === 'date' ? (
                      /* Release Date Range (From -> To) Discovery & Auto-Upload */
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs text-[#A7A9B4]">
                            Quick ranges:
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {(
                              [
                                { id: 'today', label: 'Today' },
                                { id: 'yesterday', label: 'Yesterday' },
                                { id: '7d', label: 'Last 7 Days' },
                                { id: '30d', label: 'Last 30 Days' },
                              ] as const
                            ).map((preset) => (
                              <button
                                key={preset.id}
                                type="button"
                                disabled={isDiscoveringByDate || isTmdbBatchRunning}
                                onClick={() => applyDateRangePreset(preset.id)}
                                className="px-2.5 py-1 rounded-lg bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-[11px] font-medium text-[#A7A9B4] hover:text-white transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50"
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <label className="space-y-1.5 block">
                            <span className="text-xs font-medium text-[#A7A9B4]">
                              From Date
                            </span>
                            <input
                              type="date"
                              value={dateFromInput}
                              disabled={isDiscoveringByDate || isTmdbBatchRunning}
                              onChange={(e) => {
                                const val = e.target.value;
                                setDateFromInput(val);
                                if (val && dateToInput && val > dateToInput) {
                                  setDateToInput(val);
                                }
                              }}
                              className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white font-mono-tabular focus:outline-none focus:border-[#E50000] [color-scheme:dark]"
                            />
                          </label>

                          <label className="space-y-1.5 block">
                            <span className="text-xs font-medium text-[#A7A9B4]">
                              To Date
                            </span>
                            <input
                              type="date"
                              value={dateToInput}
                              min={dateFromInput || undefined}
                              disabled={isDiscoveringByDate || isTmdbBatchRunning}
                              onChange={(e) => setDateToInput(e.target.value)}
                              className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white font-mono-tabular focus:outline-none focus:border-[#E50000] [color-scheme:dark]"
                            />
                          </label>

                          <label className="space-y-1.5 block">
                            <span className="text-xs font-medium text-[#A7A9B4]">
                              Max Movies
                            </span>
                            <select
                              value={dateDiscoverLimit}
                              disabled={isDiscoveringByDate || isTmdbBatchRunning}
                              onChange={(e) =>
                                setDateDiscoverLimit(Number(e.target.value))
                              }
                              className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white font-mono-tabular focus:outline-none focus:border-[#E50000]"
                            >
                              <option value={50}>Up to 50 movies</option>
                              <option value={100}>Up to 100 movies</option>
                              <option value={150}>Up to 150 movies</option>
                              <option value={250}>Up to 250 movies</option>
                            </select>
                          </label>
                        </div>

                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <p className="text-[11px] text-[#747784] min-w-0">
                            Pick the same From &amp; To date for a single day, or a range up to 1 year. Existing catalog movies are skipped automatically.
                          </p>

                          <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                            {isTmdbBatchRunning ? (
                              <button
                                type="button"
                                onClick={() => {
                                  cancelTmdbBatchRef.current = true;
                                }}
                                className="min-h-[42px] w-full sm:w-auto justify-center px-4 py-2 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 text-xs font-bold flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                              >
                                <X className="w-4 h-4 shrink-0" />
                                <span className="font-mono-tabular">
                                  Stop Batch ({tmdbBatchCompleted}/{tmdbBatchTotal})
                                </span>
                              </button>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={
                                    isDiscoveringByDate ||
                                    !dateFromInput ||
                                    !dateToInput
                                  }
                                  onClick={() =>
                                    void handleDiscoverMoviesByDate(false)
                                  }
                                  className="min-h-[42px] w-full sm:w-auto justify-center px-4 py-2 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                                >
                                  {isDiscoveringByDate ? (
                                    <Loader2 className="w-4 h-4 animate-spin text-[#E50000] shrink-0" />
                                  ) : (
                                    <Eye className="w-4 h-4 text-[#A7A9B4] shrink-0" />
                                  )}
                                  <span>Find Movies</span>
                                </button>

                                <button
                                  type="button"
                                  disabled={
                                    isDiscoveringByDate ||
                                    !dateFromInput ||
                                    !dateToInput
                                  }
                                  onClick={() =>
                                    void handleDiscoverMoviesByDate(true)
                                  }
                                  className="min-h-[42px] w-full sm:w-auto justify-center px-5 py-2 rounded-xl bg-[#E50000] hover:bg-[#CC0000] text-white text-xs sm:text-sm font-bold flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                                >
                                  {isDiscoveringByDate ? (
                                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                                  ) : (
                                    <Upload className="w-4 h-4 shrink-0" />
                                  )}
                                  <span>Find &amp; Upload All</span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {/* Discovered Release List (Selectable Preview before Uploading) */}
                        {dateDiscoveredMovies.length > 0 && !isTmdbBatchRunning && (
                          <div className="pt-3 border-t border-[#292C35] space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <div className="flex flex-wrap items-center gap-2 text-[#A7A9B4] font-mono-tabular">
                                <span className="text-white font-semibold">
                                  {dateDiscoveredMovies.length} movies ({lastDiscoveredRangeLabel})
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="text-emerald-400">
                                  {dateSelectedTmdbIds.length} selected
                                </span>
                              </div>

                              <div className="flex items-center gap-3 text-xs">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setDateSelectedTmdbIds(
                                      dateDiscoveredMovies
                                        .map((m) => m.tmdbId)
                                        .filter(
                                          (id) => !existingCatalogTmdbSet.has(id)
                                        )
                                    )
                                  }
                                  className="text-[#A7A9B4] hover:text-white underline cursor-pointer whitespace-nowrap"
                                >
                                  Select All New
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDateSelectedTmdbIds([])}
                                  className="text-[#A7A9B4] hover:text-white underline cursor-pointer whitespace-nowrap"
                                >
                                  Clear
                                </button>
                              </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-[220px] overflow-y-auto pr-1">
                              {dateDiscoveredMovies.map((movie) => {
                                const alreadyInCatalog =
                                  existingCatalogTmdbSet.has(movie.tmdbId);
                                const isChecked = dateSelectedTmdbIds.includes(
                                  movie.tmdbId
                                );
                                return (
                                  <label
                                    key={`date-found-${movie.tmdbId}`}
                                    className={`rounded-xl bg-[#08090D] border px-3 py-2 flex items-center gap-2.5 transition-colors ${
                                      alreadyInCatalog
                                        ? 'border-[#292C35] opacity-60 cursor-not-allowed'
                                        : isChecked
                                        ? 'border-[#E50000]/60 cursor-pointer'
                                        : 'border-[#292C35] hover:border-[#3A3E4A] cursor-pointer'
                                    }`}
                                  >
                                    <input
                                      type="checkbox"
                                      disabled={alreadyInCatalog}
                                      checked={!alreadyInCatalog && isChecked}
                                      onChange={(e) => {
                                        if (e.target.checked) {
                                          setDateSelectedTmdbIds((prev) =>
                                            prev.includes(movie.tmdbId)
                                              ? prev
                                              : [...prev, movie.tmdbId]
                                          );
                                        } else {
                                          setDateSelectedTmdbIds((prev) =>
                                            prev.filter((id) => id !== movie.tmdbId)
                                          );
                                        }
                                      }}
                                      className="accent-[#E50000] w-3.5 h-3.5 shrink-0"
                                    />
                                    <div className="min-w-0 flex-1">
                                      <p className="text-xs font-semibold text-white truncate">
                                        {movie.title}
                                      </p>
                                      <p className="text-[11px] text-[#A7A9B4] font-mono-tabular truncate">
                                        {movie.releaseDate} · #{movie.tmdbId}
                                        {alreadyInCatalog ? ' · In catalog' : ''}
                                      </p>
                                    </div>
                                  </label>
                                );
                              })}
                            </div>

                            <div className="flex flex-wrap items-center justify-end gap-2">
                              <button
                                type="button"
                                disabled={dateSelectedTmdbIds.length === 0}
                                onClick={() =>
                                  void handleRunTmdbBulkBatch(
                                    false,
                                    dateSelectedTmdbIds
                                  )
                                }
                                className="min-h-[38px] px-4 py-1.5 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                              >
                                <Eye className="w-3.5 h-3.5 text-[#A7A9B4]" />
                                <span className="font-mono-tabular">
                                  Preview Selected ({dateSelectedTmdbIds.length})
                                </span>
                              </button>
                              <button
                                type="button"
                                disabled={dateSelectedTmdbIds.length === 0}
                                onClick={() =>
                                  void handleRunTmdbBulkBatch(
                                    true,
                                    dateSelectedTmdbIds
                                  )
                                }
                                className="min-h-[38px] px-4 py-1.5 rounded-xl bg-[#E50000] hover:bg-[#CC0000] text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                              >
                                <Upload className="w-3.5 h-3.5" />
                                <span className="font-mono-tabular">
                                  Upload Selected ({dateSelectedTmdbIds.length})
                                </span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      /* Bulk JustWatch Movie Slugs & Links Uploader (Auto-prefixed Base URL) */
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#A7A9B4] font-mono-tabular">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-white font-semibold">
                              {parsedJustWatchLinks.length} / 500 movies ready
                            </span>
                            {justWatchAlreadyInCatalogCount > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-amber-400">
                                  {justWatchAlreadyInCatalogCount} already in catalog (will skip)
                                </span>
                              </>
                            )}
                          </div>

                          {bulkJustWatchInput && (
                            <button
                              type="button"
                              disabled={isTmdbBatchRunning}
                              onClick={() => {
                                setBulkJustWatchInput('');
                                setTmdbBatchResults([]);
                              }}
                              className="text-[#A7A9B4] hover:text-white underline cursor-pointer whitespace-nowrap"
                            >
                              Clear
                            </button>
                          )}
                        </div>

                        {/* Auto-Applied JustWatch Base URL Bar */}
                        <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 rounded-xl bg-[#08090D] border border-[#292C35] text-xs font-mono-tabular">
                          <span className="text-[#747784] mr-1 font-sans">
                            Auto-prefix:
                          </span>
                          <span className="text-[#A7A9B4]">
                            https://www.justwatch.com/
                          </span>
                          <select
                            aria-label="JustWatch region"
                            value={justWatchRegion}
                            disabled={isTmdbBatchRunning}
                            onChange={(e) => setJustWatchRegion(e.target.value)}
                            className="px-1.5 py-0.5 rounded-md bg-[#14161D] border border-[#292C35] text-white font-semibold focus:outline-none focus:border-[#E50000] cursor-pointer"
                          >
                            <option value="in">in</option>
                            <option value="us">us</option>
                            <option value="uk">uk</option>
                            <option value="ca">ca</option>
                            <option value="au">au</option>
                          </select>
                          <span className="text-[#A7A9B4]">/movie/</span>
                          <span className="text-[#E50000] font-semibold">
                            &lt;your-movie-slug&gt;
                          </span>
                        </div>

                        <textarea
                          rows={5}
                          value={bulkJustWatchInput}
                          disabled={isTmdbBatchRunning}
                          onChange={(e) => {
                            const el = e.target;
                            const raw = el.value;
                            const selStart = el.selectionStart ?? raw.length;
                            const formatted = formatBulkJustWatchInput(raw, false);
                            setBulkJustWatchInput(formatted);
                            const delta = formatted.length - raw.length;
                            if (delta !== 0) {
                              const nextPos = Math.max(0, selStart + delta);
                              window.requestAnimationFrame(() => {
                                el.setSelectionRange(nextPos, nextPos);
                              });
                            }
                          }}
                          onPaste={(e) => {
                            const pasted = e.clipboardData?.getData('text');
                            if (!pasted) return;
                            e.preventDefault();
                            const el = e.currentTarget;
                            const start = el.selectionStart ?? bulkJustWatchInput.length;
                            const end = el.selectionEnd ?? bulkJustWatchInput.length;
                            const formattedPasted = formatBulkJustWatchInput(pasted, true);
                            const combined =
                              bulkJustWatchInput.slice(0, start) +
                              formattedPasted +
                              bulkJustWatchInput.slice(end);
                            const finalVal = formatBulkJustWatchInput(combined, true);
                            setBulkJustWatchInput(finalVal);
                            const nextPos = Math.min(
                              finalVal.length,
                              start + formattedPasted.length
                            );
                            window.requestAnimationFrame(() => {
                              el.setSelectionRange(nextPos, nextPos);
                            });
                          }}
                          placeholder={
                            'Just type or paste movie names (space auto-adds -, commas separate movies):\npushpa-the-rule-part-2, dhurandhara-the-revenge\ninterstellar\ndune-part-two'
                          }
                          className="w-full p-3.5 rounded-xl bg-[#08090D] border border-[#292C35] text-xs sm:text-sm text-white placeholder:text-[#747784] focus:outline-none focus:border-[#E50000] font-mono-tabular leading-relaxed"
                        />

                        {parsedJustWatchLinks.length > 0 && (
                          <p className="text-[11px] text-[#A7A9B4] font-mono-tabular truncate">
                            First resolved URL:{' '}
                            <span className="text-white">
                              {parsedJustWatchLinks[0]}
                            </span>
                          </p>
                        )}

                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <p className="text-[11px] text-[#747784] min-w-0">
                            Spaces automatically convert to hyphens (-) inside movie names, never around commas. Full links still work too.
                          </p>

                          <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                            {isTmdbBatchRunning ? (
                              <button
                                type="button"
                                onClick={() => {
                                  cancelTmdbBatchRef.current = true;
                                }}
                                className="min-h-[42px] w-full sm:w-auto justify-center px-4 py-2 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 text-xs font-bold flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                              >
                                <X className="w-4 h-4 shrink-0" />
                                <span className="font-mono-tabular">
                                  Stop Batch ({tmdbBatchCompleted}/{tmdbBatchTotal})
                                </span>
                              </button>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={parsedJustWatchLinks.length === 0}
                                  onClick={() =>
                                    void handleRunJustWatchBulkBatch(false)
                                  }
                                  className="min-h-[42px] w-full sm:w-auto justify-center px-4 py-2 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                                >
                                  <Eye className="w-4 h-4 text-[#A7A9B4] shrink-0" />
                                  <span className="font-mono-tabular">
                                    Preview All ({parsedJustWatchLinks.length})
                                  </span>
                                </button>

                                <button
                                  type="button"
                                  disabled={parsedJustWatchLinks.length === 0}
                                  onClick={() =>
                                    void handleRunJustWatchBulkBatch(true)
                                  }
                                  className="min-h-[42px] w-full sm:w-auto justify-center px-5 py-2 rounded-xl bg-[#E50000] hover:bg-[#CC0000] text-white text-xs sm:text-sm font-bold flex items-center gap-2 cursor-pointer transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                                >
                                  <Upload className="w-4 h-4 shrink-0" />
                                  <span className="font-mono-tabular">
                                    Upload &amp; Publish All ({parsedJustWatchLinks.length})
                                  </span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Shared Bulk / By-Date / JustWatch Upload Progress & Results Grid */}
                    {tmdbUploadMode !== 'single' && tmdbBatchResults.length > 0 && (
                      <div className="pt-3 border-t border-[#292C35] space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-2">
                            {isTmdbBatchRunning && (
                              <Loader2 className="w-4 h-4 animate-spin text-[#E50000]" />
                            )}
                            <span className="font-semibold text-white font-mono-tabular">
                              Progress: {tmdbBatchCompleted} / {tmdbBatchTotal} processed
                            </span>
                          </div>

                          {tmdbBatchReadyCount > 0 && !isTmdbBatchRunning && (
                            <button
                              type="button"
                              onClick={() => void handlePublishAllExtractedTmdbBatch()}
                              className="min-h-[36px] px-4 py-1.5 rounded-xl bg-[#E50000] hover:bg-[#CC0000] text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              <span className="font-mono-tabular">
                                Publish All Ready ({tmdbBatchReadyCount})
                              </span>
                            </button>
                          )}
                        </div>

                        <div className="w-full h-2 rounded-full bg-[#08090D] overflow-hidden border border-[#292C35]">
                          <div
                            className="h-full bg-[#E50000] transition-all duration-300"
                            style={{
                              width: `${
                                tmdbBatchTotal > 0
                                  ? Math.round(
                                      (tmdbBatchCompleted / tmdbBatchTotal) * 100
                                    )
                                  : 0
                              }%`,
                            }}
                          />
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-[260px] overflow-y-auto pr-1">
                          {tmdbBatchResults
                            .slice(0, visibleTmdbBatchCount)
                            .map((entry) => {
                              const draft = entry.draftItem;
                              const thumbUrl = draft?.posterUrl
                                ? draft.posterUrl.includes('images.justwatch.com')
                                  ? draft.posterUrl
                                      .replace('/s718/', '/s166/')
                                      .replace(/\.(jpg|jpeg|png)$/i, '.webp')
                                  : draft.posterUrl
                                : '';
                              return (
                                <div
                                  key={`tmdb-${entry.index}-${entry.rawInput}`}
                                  className="rounded-xl bg-[#08090D] border border-[#292C35] p-2.5 flex items-center justify-between gap-2.5"
                                >
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    {thumbUrl ? (
                                      <img
                                        src={thumbUrl}
                                        alt={draft?.title || entry.rawInput}
                                        loading="lazy"
                                        decoding="async"
                                        referrerPolicy="no-referrer"
                                        className="w-10 h-14 rounded-lg object-cover border border-[#292C35] shrink-0 bg-black"
                                      />
                                    ) : (
                                      <div className="w-10 h-14 rounded-lg bg-[#14161D] border border-[#292C35] flex items-center justify-center text-[10px] font-mono-tabular text-[#747784] shrink-0">
                                        #{entry.index + 1}
                                      </div>
                                    )}

                                    <div className="min-w-0">
                                      <p className="text-xs font-bold text-white truncate">
                                        {draft
                                          ? `${draft.title} (${draft.releaseYear})`
                                          : entry.rawInput}
                                      </p>
                                      <p className="text-[11px] text-[#A7A9B4] truncate font-mono-tabular">
                                        {entry.status === 'published' && (
                                          <span className="text-emerald-400 font-semibold">
                                            Published · {entry.rawInput}
                                          </span>
                                        )}
                                        {entry.status === 'extracted' && (
                                          <span className="text-[#FFC400] font-semibold">
                                            Ready · {entry.rawInput}
                                          </span>
                                        )}
                                        {entry.status === 'extracting' && (
                                          <span className="text-zinc-300">
                                            Fetching {entry.rawInput}...
                                          </span>
                                        )}
                                        {entry.status === 'pending' && (
                                          <span>Queued · {entry.rawInput}</span>
                                        )}
                                        {entry.status === 'error' && (
                                          <span className="text-red-400">
                                            {entry.errorText || 'Not found'}
                                          </span>
                                        )}
                                      </p>
                                    </div>
                                  </div>

                                  {draft && entry.extractedData && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        applyExtractedDataToForm(
                                          entry.extractedData
                                        );
                                        setShowLivePreview(true);
                                      }}
                                      className="px-2.5 py-1 rounded-lg bg-[#252832] hover:bg-[#E50000] text-white text-[10px] font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0"
                                    >
                                      Preview
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                        </div>

                        {tmdbBatchResults.length > visibleTmdbBatchCount && (
                          <div className="flex justify-center pt-1">
                            <button
                              type="button"
                              onClick={() =>
                                setVisibleTmdbBatchCount((prev) =>
                                  Math.min(tmdbBatchResults.length, prev + 100)
                                )
                              }
                              className="px-4 py-1.5 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white cursor-pointer transition-colors"
                            >
                              Show More ({tmdbBatchResults.length - visibleTmdbBatchCount} remaining)
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* =========================================================
                      ADMIN LIVE PREVIEW PANEL (BEFORE PUBLISHING TO THE APP)
                  ========================================================= */}
                  {currentDraftPreviewItem && (
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="rounded-2xl bg-[#08090D] border-2 border-[#FFC400] p-4 sm:p-6 space-y-5 shadow-2xl"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#292C35] pb-4">
                        <div className="flex items-center gap-2.5">
                          <span className="text-xs font-extrabold uppercase text-[#FFC400]">
                            Live Pre-Publish Preview
                          </span>
                          <span className="text-[#747784]">·</span>
                          <h3 className="text-base sm:text-lg font-bold text-white font-display">
                            {currentDraftPreviewItem.title} (
                            {currentDraftPreviewItem.releaseYear})
                          </h3>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {onPreviewDraftInApp && (
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onPreviewDraftInApp(currentDraftPreviewItem);
                              }}
                              className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-[#14161D] hover:bg-[#252832] border border-[#292C35] text-xs font-bold text-white flex items-center gap-1.5 cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5 text-[#FFC400]" />
                              <span>Open Full-Page App Preview</span>
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={isSaving}
                            onClick={() => handleSaveToFirestore()}
                            className="min-h-[38px] px-4 py-1.5 rounded-xl bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D] text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow-lg shadow-[#FFC400]/20"
                          >
                            {isSaving ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Plus className="w-3.5 h-3.5" />
                            )}
                            <span>Publish Now to App</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setShowLivePreview(false)}
                            className="min-h-[38px] px-3 py-1.5 rounded-xl bg-[#14161D] hover:bg-[#252832] border border-[#292C35] text-xs text-[#A7A9B4] cursor-pointer"
                          >
                            Close Preview
                          </button>
                        </div>
                      </div>

                      {/* Live Video Player Stream Test (4K UHD Movie) */}
                      <VideoPlayer
                        item={currentDraftPreviewItem}
                      />

                      {/* Banner & Metadata Card Preview */}
                      <div className="grid grid-cols-1 md:grid-cols-12 gap-4 p-4 rounded-xl bg-[#14161D] border border-[#292C35] items-center">
                        <div className="md:col-span-5 aspect-video rounded-xl overflow-hidden border border-[#292C35] bg-black relative">
                          <img
                            src={
                              currentDraftPreviewItem.backdropUrl ||
                              currentDraftPreviewItem.posterUrl
                            }
                            alt={currentDraftPreviewItem.title}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        </div>

                        <div className="md:col-span-7 space-y-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-[#A7A9B4]">
                            <span className="text-[#FFC400] font-bold uppercase">
                              {currentDraftPreviewItem.mediaType === 'tv'
                                ? 'Series'
                                : 'Movie'}
                            </span>
                            <span>·</span>
                            <span>{currentDraftPreviewItem.releaseYear}</span>
                            <span>·</span>
                            <span>
                              {currentDraftPreviewItem.maturityRating}
                            </span>
                            <span>·</span>
                            <span>
                              {currentDraftPreviewItem.genres.join(' / ')}
                            </span>
                          </div>
                          <h4 className="text-lg font-bold text-white font-display">
                            {currentDraftPreviewItem.title}
                          </h4>
                          <p className="text-xs text-[#A7A9B4] line-clamp-3 leading-relaxed">
                            {currentDraftPreviewItem.synopsis}
                          </p>
                          <p className="text-[11px] text-[#747784]">
                            <strong className="text-white">Director:</strong>{' '}
                            {currentDraftPreviewItem.directorOrCreator} ·{' '}
                            <strong className="text-white">Cast:</strong>{' '}
                            {currentDraftPreviewItem.cast
                              .slice(0, 5)
                              .join(', ')}
                          </p>
                        </div>
                      </div>
                    </motion.div>
                  )}

                  {/* Review & Edit Movie Form — Only visible when reviewing a TMDB-fetched movie or editing an existing movie */}
                  {(editingId || title.trim()) && (
                  <form
                    ref={formRef}
                    onSubmit={handleSaveToFirestore}
                    className="rounded-2xl bg-[#14161D] border border-[#292C35] p-4 sm:p-5 space-y-5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#292C35] pb-3">
                      <h3 className="text-sm sm:text-base font-bold text-white font-display flex items-center gap-2">
                        <Edit3 className="w-4 h-4 text-[#E50000]" />
                        <span>
                          {editingId
                            ? `Editing: ${title || editingId}`
                            : `Review TMDB Movie: ${title}`}
                        </span>
                      </h3>
                      <div className="flex items-center gap-3">
                        {title.trim() && (
                          <button
                            type="button"
                            onClick={() => {
                              setShowLivePreview((prev) => !prev);
                            }}
                            className="px-3 py-1.5 rounded-lg bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                          >
                            <Eye className="w-3.5 h-3.5 text-[#E50000]" />
                            <span>
                              {showLivePreview
                                ? 'Hide Live Preview'
                                : 'Preview Movie'}
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={resetForm}
                          className="text-xs text-[#A7A9B4] hover:text-white underline cursor-pointer whitespace-nowrap"
                        >
                          Close Editor
                        </button>
                      </div>
                    </div>

                    {/* Stream Endpoint Row */}
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5 p-3.5 rounded-xl bg-[#08090D] border border-[#292C35]">
                      <div className="sm:col-span-3">
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          Media Type
                        </label>
                        <div className="w-full min-h-[42px] px-3 rounded-xl bg-[#14161D] border border-[#292C35] text-xs text-white font-semibold flex items-center gap-2">
                          <Film className="w-3.5 h-3.5 text-[#FFC400]" />
                          <span>Movie (4K UHD)</span>
                        </div>
                      </div>

                      <div className="sm:col-span-3">
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          TMDB Movie ID
                        </label>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={1}
                            value={tmdbIdInput}
                            onChange={(e) => setTmdbIdInput(e.target.value)}
                            placeholder="e.g. 157336"
                            className="w-full min-h-[42px] px-3 rounded-xl bg-[#14161D] border border-[#292C35] text-xs text-white font-mono-tabular"
                          />
                          <button
                            type="button"
                            disabled={
                              isExtractingSingleTmdb || !tmdbIdInput.trim()
                            }
                            onClick={() =>
                              void handleSingleTmdbUpload(false, tmdbIdInput)
                            }
                            className="min-h-[42px] px-2.5 rounded-xl bg-[#252832] hover:bg-[#E50000] text-white text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
                            title="Auto-fill movie details from TMDB ID"
                          >
                            Fetch
                          </button>
                        </div>
                      </div>

                      <div className="sm:col-span-6">
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          Catalog Stream Reference
                        </label>
                        <input
                          type="text"
                          required
                          value={cinesrcInput}
                          onChange={(e) =>
                            handleCineSrcInputChange(e.target.value)
                          }
                          placeholder="Auto-configured on select/extract"
                          className="w-full min-h-[42px] px-3 rounded-xl bg-[#14161D] border border-[#292C35] text-xs text-[#A7A9B4] font-mono-tabular"
                        />
                      </div>
                    </div>

                    {/* Title, Year, Duration, Rating */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                      <div className="sm:col-span-2">
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          Title
                        </label>
                        <input
                          type="text"
                          required
                          value={title}
                          onChange={(e) => setTitle(e.target.value)}
                          placeholder="e.g. Interstellar"
                          className="w-full min-h-[40px] px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div>
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          Release Year
                        </label>
                        <input
                          type="number"
                          min={1900}
                          max={2100}
                          value={releaseYear}
                          onChange={(e) => setReleaseYear(e.target.value)}
                          className="w-full min-h-[40px] px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white font-mono-tabular focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div>
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          Runtime (Minutes)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={1000}
                          value={durationMinutes}
                          onChange={(e) => setDurationMinutes(e.target.value)}
                          className="w-full min-h-[40px] px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white font-mono-tabular focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div>
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          Director / Creator
                        </label>
                        <input
                          type="text"
                          value={directorOrCreator}
                          onChange={(e) => setDirectorOrCreator(e.target.value)}
                          className="w-full min-h-[40px] px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>

                      <div className="sm:col-span-2 lg:col-span-3">
                        <label className="block text-xs text-[#A7A9B4] mb-1">
                          Cast Names (Comma-separated, auto-filled from TMDB)
                        </label>
                        <input
                          type="text"
                          value={castInput}
                          onChange={(e) => setCastInput(e.target.value)}
                          className="w-full min-h-[40px] px-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white focus:outline-none focus:border-[#FFC400]"
                        />
                      </div>
                    </div>

                    {/* Extracted Director & Cast Portrait Gallery */}
                    {credits.length > 0 && (
                      <div className="p-4 rounded-2xl bg-[#08090D] border border-[#292C35] space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <h4 className="text-xs sm:text-sm font-bold text-white flex items-center gap-2">
                            <Users className="w-4 h-4 text-[#FFC400]" />
                            <span>
                              Extracted Cast &amp; Director Profiles with Photos ({credits.length})
                            </span>
                          </h4>
                          <span className="text-[11px] text-[#FFC400] font-mono-tabular">
                            Saved to Cloud Firestore
                          </span>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6 gap-2.5">
                          {credits.map((person, idx) => (
                            <div
                              key={`${person.name}-${idx}`}
                              className="rounded-xl bg-[#14161D] border border-[#292C35] p-2 flex items-center gap-2.5 min-w-0"
                            >
                              <img
                                src={person.imageUrl}
                                alt={person.name}
                                referrerPolicy="no-referrer"
                                className="w-10 h-12 rounded-lg object-cover border border-[#292C35] shrink-0 bg-[#08090D]"
                              />
                              <div className="min-w-0 flex-1">
                                <span className="block text-[9px] font-bold uppercase tracking-wider font-mono-tabular text-[#FFC400]">
                                  {person.role}
                                </span>
                                <p className="text-xs font-bold text-white truncate">
                                  {person.name}
                                </p>
                                {person.characterName && (
                                  <p className="text-[10px] text-[#747784] truncate">
                                    {person.characterName}
                                  </p>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Synopsis */}
                    <div>
                      <label className="block text-xs text-[#A7A9B4] mb-1">
                        Synopsis / Description
                      </label>
                      <textarea
                        rows={2}
                        value={synopsis}
                        onChange={(e) => setSynopsis(e.target.value)}
                        placeholder="Plot overview (auto-filled from TMDB)..."
                        className="w-full p-3 rounded-xl bg-[#08090D] border border-[#292C35] text-xs text-white focus:outline-none focus:border-[#FFC400]"
                      />
                    </div>

                    {/* TMDB Banner/Backdrop & Poster URLs + Live Visual Preview */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-3.5 rounded-xl bg-[#08090D] border border-[#292C35]">
                      <div className="space-y-2">
                        <label className="block text-xs font-semibold text-[#A7A9B4] flex items-center gap-1.5">
                          <ImageIcon className="w-3.5 h-3.5 text-[#FFC400]" />
                          <span>
                            Banner / Backdrop Image URL (Auto-filled from TMDB)
                          </span>
                        </label>
                        <input
                          type="text"
                          value={backdropUrl}
                          onChange={(e) => setBackdropUrl(e.target.value)}
                          placeholder="https://image.tmdb.org/t/p/original/..."
                          className="w-full min-h-[38px] px-3 rounded-xl bg-[#14161D] border border-[#292C35] text-xs text-white font-mono-tabular focus:outline-none focus:border-[#FFC400]"
                        />
                        {backdropUrl && (
                          <div className="aspect-video w-full rounded-xl overflow-hidden border border-[#292C35] bg-black">
                            <img
                              src={backdropUrl}
                              alt="Backdrop preview"
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          </div>
                        )}
                        {extraBackdrops.length > 1 && (
                          <div className="space-y-1 pt-1">
                            <span className="text-[10px] text-[#747784]">
                              Click another backdrop to switch:
                            </span>
                            <div className="flex gap-2 overflow-x-auto pb-1">
                              {extraBackdrops.map((bUrl, idx) => (
                                <button
                                  key={bUrl}
                                  type="button"
                                  onClick={() => setBackdropUrl(bUrl)}
                                  className={`h-11 w-20 rounded-lg overflow-hidden border shrink-0 cursor-pointer ${
                                    backdropUrl === bUrl
                                      ? 'border-[#FFC400] ring-2 ring-[#FFC400]/40'
                                      : 'border-[#292C35] opacity-70 hover:opacity-100'
                                  }`}
                                >
                                  <img
                                    src={bUrl}
                                    alt={`Backdrop option ${idx + 1}`}
                                    referrerPolicy="no-referrer"
                                    className="w-full h-full object-cover"
                                  />
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="space-y-2">
                        <label className="block text-xs font-semibold text-[#A7A9B4] flex items-center gap-1.5">
                          <ImageIcon className="w-3.5 h-3.5 text-[#FFC400]" />
                          <span>
                            Poster Image URL (Auto-filled from TMDB)
                          </span>
                        </label>
                        <input
                          type="text"
                          value={posterUrl}
                          onChange={(e) => setPosterUrl(e.target.value)}
                          placeholder="https://image.tmdb.org/t/p/w780/..."
                          className="w-full min-h-[38px] px-3 rounded-xl bg-[#14161D] border border-[#292C35] text-xs text-white font-mono-tabular focus:outline-none focus:border-[#FFC400]"
                        />
                        {posterUrl && (
                          <div className="h-36 w-28 rounded-xl overflow-hidden border border-[#292C35] bg-black">
                            <img
                              src={posterUrl}
                              alt="Poster preview"
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Genre Selection & Featured Toggle */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="space-y-1.5">
                        <span className="block text-xs text-[#A7A9B4]">
                          Genres (Auto-selected from TMDB, up to 6):
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {ALL_GENRES.map((g) => {
                            const active = selectedGenres.includes(g);
                            return (
                              <button
                                key={g}
                                type="button"
                                onClick={() => toggleGenre(g)}
                                className={`px-3 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                                  active
                                    ? 'bg-[#FFC400] text-[#08090D] font-bold'
                                    : 'bg-[#08090D] border border-[#292C35] text-[#A7A9B4] hover:text-white'
                                }`}
                              >
                                {g}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <label className="flex items-center gap-2.5 text-xs text-white cursor-pointer shrink-0">
                        <input
                          type="checkbox"
                          checked={featured}
                          onChange={(e) => setFeatured(e.target.checked)}
                          className="w-4 h-4 accent-[#FFC400]"
                        />
                        <span>Feature in Hero Spotlight Banner</span>
                      </label>
                    </div>

                    {/* Action Buttons: Preview Before Publishing + Publish to App */}
                    <div className="flex flex-wrap items-center justify-end gap-2.5 sm:gap-3 pt-2">
                      <button
                        type="button"
                        onClick={() => {
                          if (!title.trim()) {
                            setErrorMessage(
                              'Select or extract a movie first to preview it.'
                            );
                            return;
                          }
                          setShowLivePreview(true);
                        }}
                        className="min-h-[44px] w-full sm:w-auto justify-center px-5 py-2.5 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-[#FFC400] font-bold text-xs sm:text-sm transition-all cursor-pointer flex items-center gap-2"
                      >
                        <Eye className="w-4 h-4 shrink-0" />
                        <span>Preview Player &amp; Layout</span>
                      </button>

                      {onPreviewDraftInApp && (
                        <button
                          type="button"
                          onClick={() => {
                            if (!title.trim()) {
                              setErrorMessage(
                                'Select or extract a movie first to preview it.'
                              );
                              return;
                            }
                            const draft = buildDraftMediaItemFromForm();
                            if (draft) {
                              onClose();
                              onPreviewDraftInApp(draft);
                            }
                          }}
                          className="min-h-[44px] w-full sm:w-auto justify-center px-5 py-2.5 rounded-xl bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-white font-bold text-xs sm:text-sm transition-all cursor-pointer flex items-center gap-2"
                        >
                          <ExternalLink className="w-4 h-4 text-[#FFC400] shrink-0" />
                          <span>Full-Page App Preview</span>
                        </button>
                      )}

                      <button
                        type="submit"
                        disabled={isSaving}
                        className="min-h-[44px] w-full sm:w-auto justify-center px-6 py-2.5 rounded-xl bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D] font-bold text-xs sm:text-sm transition-all cursor-pointer flex items-center gap-2 shadow-lg shadow-[#FFC400]/20 disabled:opacity-60"
                      >
                        {isSaving ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                            <span>Publishing to App...</span>
                          </>
                        ) : (
                          <>
                            <Plus className="w-4 h-4 shrink-0" />
                            <span>
                              {editingId
                                ? 'Update Movie in App'
                                : 'Publish Movie to App'}
                            </span>
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                  )}

                  {/* Published Firestore Catalog List (Paginated & Filterable for Zero Lag) */}
                  <div className="space-y-3 min-w-0">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <h3 className="text-sm font-bold text-white font-display">
                        Published Movies in Cloud Firestore ({catalog.length})
                      </h3>
                      <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                        {catalog.length > 0 && (
                          <input
                            type="search"
                            value={adminCatalogFilter}
                            onChange={(e) => {
                              setAdminCatalogFilter(e.target.value);
                              setVisibleAdminCatalogCount(24);
                            }}
                            placeholder="Filter published movies..."
                            className="h-9 w-full sm:w-56 px-3 rounded-lg bg-[#08090D] border border-[#292C35] text-xs text-white placeholder:text-[#747784] focus:outline-none focus:border-[#FFC400]"
                          />
                        )}
                        {catalog.length > 0 && (
                          confirmingClearAll ? (
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs text-red-300 font-semibold">
                                Confirm remove all {catalog.length} movies?
                              </span>
                              <button
                                type="button"
                                disabled={isClearingAll}
                                onClick={handleClearEntireCatalog}
                                className="min-h-[32px] px-3 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold cursor-pointer"
                              >
                                Yes, Remove All
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmingClearAll(false)}
                                className="min-h-[32px] px-3 py-1 rounded-lg bg-[#08090D] border border-[#292C35] text-xs text-[#A7A9B4] hover:text-white cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={isClearingAll}
                              onClick={() => setConfirmingClearAll(true)}
                              className="min-h-[32px] px-3 py-1.5 rounded-xl bg-red-600/20 hover:bg-red-600/30 border border-red-500/30 text-red-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                            >
                              {isClearingAll ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>Removing All Movies...</span>
                                </>
                              ) : (
                                <>
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>Remove Every Movie</span>
                                </>
                              )}
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    {filteredAdminCatalog.length === 0 ? (
                      <div className="rounded-2xl bg-[#14161D] border border-[#292C35] p-6 text-center text-xs text-[#747784]">
                        {catalog.length === 0
                          ? 'Your catalog is currently empty. Enter a TMDB Movie ID or paste bulk IDs above to upload!'
                          : 'No published movies match your filter.'}
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {filteredAdminCatalog
                            .slice(0, visibleAdminCatalogCount)
                            .map((item) => {
                              const rawThumb =
                                item.posterUrl || item.backdropUrl || '';
                              const fastThumb = rawThumb.includes(
                                'images.justwatch.com'
                              )
                                ? rawThumb
                                    .replace('/s1920/', '/s332/')
                                    .replace('/s718/', '/s166/')
                                    .replace(/\.(jpg|jpeg|png)$/i, '.webp')
                                : rawThumb;
                              return (
                                <div
                                  key={item.id}
                                  style={{
                                    contentVisibility: 'auto',
                                    containIntrinsicSize: '320px 72px',
                                  }}
                                  className="rounded-2xl bg-[#14161D] border border-[#292C35] p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                                >
                                  <div className="flex items-center gap-3 min-w-0 flex-1">
                                    <img
                                      src={fastThumb}
                                      alt={item.title}
                                      loading="lazy"
                                      decoding="async"
                                      referrerPolicy="no-referrer"
                                      className="w-12 h-16 rounded-lg object-cover border border-[#292C35] shrink-0 bg-black"
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5 text-[11px] font-mono-tabular text-[#FFC400]">
                                        <Film className="w-3 h-3 shrink-0" />
                                        <span>MOVIE</span>
                                        <span>·</span>
                                        <span>{item.releaseYear}</span>
                                      </div>
                                      <p className="text-xs sm:text-sm font-bold text-white truncate">
                                        {item.title}
                                      </p>
                                      <p className="text-[10px] text-[#A7A9B4] truncate font-mono-tabular">
                                        {item.genres.join(' · ')}
                                      </p>
                                    </div>
                                  </div>

                                  <div className="flex items-center justify-end gap-2 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-[#292C35]/60">
                                    {onSelectMediaToWatch && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          onClose();
                                          onSelectMediaToWatch(item);
                                        }}
                                        className="min-h-[34px] px-3 py-1.5 rounded-lg bg-[#FFC400] hover:bg-[#FFD54A] text-[#08090D] text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
                                        title="Watch Stream"
                                      >
                                        <Play className="w-3 h-3 fill-current shrink-0" />
                                        <span>Play</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => populateFormFromItem(item)}
                                      className="min-h-[34px] px-3 py-1.5 rounded-lg bg-[#08090D] hover:bg-[#252832] border border-[#292C35] text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
                                      title="Edit"
                                    >
                                      <Edit3 className="w-3 h-3 shrink-0" />
                                      <span>Edit</span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleDeleteFromFirestore(
                                          item.id,
                                          item.title
                                        )
                                      }
                                      className="min-h-[34px] px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-xs text-red-300 flex items-center justify-center cursor-pointer transition-colors shrink-0"
                                      title="Delete"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                        {filteredAdminCatalog.length >
                          visibleAdminCatalogCount && (
                          <div className="flex justify-center pt-2">
                            <button
                              type="button"
                              onClick={() =>
                                setVisibleAdminCatalogCount(
                                  (prev) => prev + 48
                                )
                              }
                              className="px-5 py-2 rounded-xl bg-[#14161D] hover:bg-[#252832] border border-[#292C35] hover:border-[#FFC400]/60 text-xs font-bold text-[#FFC400] cursor-pointer transition-colors"
                            >
                              Show More Movies (
                              {filteredAdminCatalog.length -
                                visibleAdminCatalogCount}{' '}
                              remaining)
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
