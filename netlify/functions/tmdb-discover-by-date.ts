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
    const body = JSON.parse(event.body || '{}') as {
      fromDate?: string;
      toDate?: string;
      limit?: number;
    };

    const parsedFrom = parseStrictIsoDate(body.fromDate);
    const parsedTo = parseStrictIsoDate(body.toDate ?? body.fromDate);
    if (!parsedFrom || !parsedTo) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: 'Please select valid From and To dates (YYYY-MM-DD).',
        }),
      };
    }

    if (parsedFrom.timestampMs > parsedTo.timestampMs) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: 'The "From" date must be on or before the "To" date.',
        }),
      };
    }

    const spanDays = Math.round(
      (parsedTo.timestampMs - parsedFrom.timestampMs) / 86_400_000
    );
    if (spanDays > 366) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error:
            'Please choose a date range of 1 year (366 days) or less at a time.',
        }),
      };
    }

    const rawLimit = Number(body.limit);
    const maxResults = Number.isFinite(rawLimit)
      ? Math.min(250, Math.max(1, Math.floor(rawLimit)))
      : 150;

    const tmdbReadToken = (process.env.TMDB_READ_ACCESS_TOKEN || '').trim();
    const tmdbApiKey = (process.env.TMDB_API_KEY || '').trim();

    const discovered: Array<{
      tmdbId: number;
      title: string;
      releaseDate: string;
      posterUrl?: string;
    }> = [];
    let source: 'tmdb_official_api' | 'wikidata_tmdb_index' =
      'wikidata_tmdb_index';
    let totalFound = 0;

    if (tmdbReadToken || tmdbApiKey) {
      try {
        const fetchPage = async (page: number) => {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 5000);
          const params = new URLSearchParams({
            'primary_release_date.gte': parsedFrom.iso,
            'primary_release_date.lte': parsedTo.iso,
            sort_by: 'popularity.desc',
            include_adult: 'false',
            include_video: 'false',
            page: String(page),
          });
          if (!tmdbReadToken && tmdbApiKey) params.set('api_key', tmdbApiKey);
          const headers: Record<string, string> = { Accept: 'application/json' };
          if (tmdbReadToken) headers.Authorization = `Bearer ${tmdbReadToken}`;
          const resp = await fetch(
            `https://api.themoviedb.org/3/discover/movie?${params.toString()}`,
            { signal: controller.signal, headers }
          );
          clearTimeout(timeoutId);
          if (!resp.ok) return null;
          return (await resp.json()) as any;
        };

        const firstPage = await fetchPage(1);
        if (firstPage && Array.isArray(firstPage.results)) {
          source = 'tmdb_official_api';
          totalFound = Number(firstPage.total_results) || firstPage.results.length;
          const pagesNeeded = Math.min(
            Number(firstPage.total_pages) || 1,
            Math.ceil(maxResults / 20),
            10
          );
          const allPages = [firstPage];
          if (pagesNeeded > 1) {
            const extra = await Promise.all(
              Array.from({ length: pagesNeeded - 1 }, (_, i) => fetchPage(i + 2))
            );
            for (const p of extra) {
              if (p && Array.isArray(p.results)) allPages.push(p);
            }
          }
          const seen = new Set<number>();
          for (const pg of allPages) {
            for (const item of pg.results || []) {
              const idNum = Number(item.id);
              if (!Number.isInteger(idNum) || idNum < 1 || seen.has(idNum)) continue;
              seen.add(idNum);
              discovered.push({
                tmdbId: idNum,
                title: String(item.title || `TMDB #${idNum}`).trim(),
                releaseDate: String(item.release_date || parsedFrom.iso).slice(0, 10),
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
        // Fall through to Wikidata index
      }
    }

    if (discovered.length === 0) {
      source = 'wikidata_tmdb_index';
      const sparqlLimit = Math.min(600, maxResults * 3);
      const sparql = `SELECT ?tmdbId (COALESCE(?titleEn, ?titleMul) AS ?title) ?pub ?sitelinks WHERE { ?item wdt:P577 ?pub . hint:Prior hint:rangeSafe true . FILTER(?pub >= "${parsedFrom.iso}T00:00:00Z"^^xsd:dateTime && ?pub <= "${parsedTo.iso}T23:59:59Z"^^xsd:dateTime) ?item wdt:P4947 ?tmdbId . OPTIONAL { ?item rdfs:label ?titleEn . FILTER(LANG(?titleEn) = "en") } OPTIONAL { ?item rdfs:label ?titleMul . FILTER(LANG(?titleMul) = "mul") } OPTIONAL { ?item wikibase:sitelinks ?sitelinks . } } ORDER BY DESC(?sitelinks) LIMIT ${sparqlLimit}`;
      const wdController = new AbortController();
      const wdTimeout = setTimeout(() => wdController.abort(), 8500);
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
        return {
          statusCode: 502,
          headers: CORS_HEADERS,
          body: JSON.stringify({
            error:
              'Movie release date lookup service is temporarily busy. Please try again in a moment.',
          }),
        };
      }
      const wdJson = (await wdRes.json()) as any;
      const seen = new Set<number>();
      for (const row of wdJson?.results?.bindings || []) {
        const rawTmdb = String(row?.tmdbId?.value || '').trim();
        if (!/^\d{1,8}$/.test(rawTmdb)) continue;
        const idNum = Number(rawTmdb);
        if (!Number.isInteger(idNum) || idNum < 1 || seen.has(idNum)) continue;
        seen.add(idNum);
        const rawTitle = String(row?.title?.value || '').trim();
        discovered.push({
          tmdbId: idNum,
          title: rawTitle && !/^Q\d+$/.test(rawTitle) ? rawTitle : `TMDB #${idNum}`,
          releaseDate: String(row?.pub?.value || parsedFrom.iso).slice(0, 10),
        });
        if (discovered.length >= maxResults) break;
      }
      totalFound = discovered.length;
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        source,
        fromDate: parsedFrom.iso,
        toDate: parsedTo.iso,
        totalFound: Math.max(totalFound, discovered.length),
        truncated: totalFound > discovered.length,
        movies: discovered,
      }),
    };
  } catch {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        error: 'Could not fetch movies for that date range right now.',
      }),
    };
  }
};
