import { readFileSync } from "node:fs";

const records = JSON.parse(readFileSync(new URL("./anime-records.json", import.meta.url), "utf8"));
const escapeXml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const day = (row, week) => new Date(Date.UTC(row.year, 3, 15 + week * 7));
const iso = (row, week) => day(row, week).toISOString().slice(0, 10);

function fuzzy(date) {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function media(row, origin) {
  const art = `${origin}/metadata/art/anilist/${row.anilist}`;
  return {
    id: row.anilist,
    idMal: row.mal,
    format: row.format,
    status: "FINISHED",
    title: { english: row.title, romaji: row.romaji, native: row.native },
    description: row.synopsis,
    seasonYear: row.year,
    startDate: fuzzy(day(row, 0)),
    endDate: fuzzy(day(row, row.episodes.length - 1)),
    episodes: row.episodes.length,
    duration: row.duration,
    genres: ["Adventure"],
    tags: [
      { name: "Seafaring", isMediaSpoiler: false },
      { name: "Lost map", isMediaSpoiler: true },
    ],
    studios: { nodes: [{ name: "Saltwater Studio", isAnimationStudio: true }] },
    averageScore: 81,
    coverImage: { extraLarge: art + "-poster.svg" },
    bannerImage: art + "-banner.svg",
    isAdult: false,
    relations: {
      edges: row.edges.map(([relationType, id]) => ({ relationType, node: { id, type: "ANIME" } })),
    },
  };
}

function episodes(row, origin, page) {
  const offset = (page - 1) * 6;
  const count = row.episodes.length;
  const nodes = row.episodes.map((_, i) => ({ episode: i + 1, airingAt: day(row, i).getTime() / 1000 }));
  return {
    id: row.anilist,
    episodes: count,
    duration: row.duration,
    airingSchedule: {
      pageInfo: { currentPage: page, hasNextPage: offset + 6 < count },
      nodes: nodes.slice(offset, offset + 6),
    },
    streamingEpisodes: row.episodes.map(([title], i) => ({
      title: `Episode ${i + 1} - ${title}`,
      thumbnail: `${origin}/metadata/art/anilist/${row.anilist}-episode-${i + 1}.svg`,
    })),
  };
}

function graphql(op, args, origin) {
  if (op === "HealthPing") return { __typename: "Query" };
  if (op === "GetAnimeMedia" || op === "AnimeEpisodes") {
    const row = records.find((r) => (args.id !== undefined ? r.anilist === args.id : r.mal === args.idMal));
    if (!row) return { Media: null };
    if (op === "AnimeEpisodes" && args.perPage !== 50) throw new Error("Unexpected schedule page");
    return { Media: op === "AnimeEpisodes" ? episodes(row, origin, args.page) : media(row, origin) };
  }
  let matches;
  if (op === "FetchAnimeCatalog") {
    if (!args.sort.includes("TRENDING_DESC")) throw new Error("Unexpected catalog sort");
    matches = records;
  } else if (op === "SearchAnime") {
    matches = records.filter(
      (row) =>
        row.title.toLowerCase().includes(args.search.toLowerCase()) &&
        (args.seasonYear === undefined || row.year === args.seasonYear),
    );
  } else {
    if (args.ids.length !== args.perPage || args.perPage > 50) throw new Error("Invalid batch size");
    const key = op === "BatchAnimeById" ? "anilist" : "mal";
    matches = records.filter((row) => args.ids.includes(row[key]));
  }
  const { page = 1, perPage } = args;
  const offset = (page - 1) * perPage;
  const pageInfo = {
    total: matches.length,
    currentPage: page,
    hasNextPage: offset + perPage < matches.length,
  };
  return {
    Page: { pageInfo, media: matches.slice(offset, offset + perPage).map((row) => media(row, origin)) },
  };
}

function animeXml(row) {
  const before = row.dbBefore ?? [];
  const regular = [...before, ...row.episodes.map(([, title]) => title), ...(row.dbAfter ?? [])];
  const type = { TV: "TV Series", MOVIE: "Movie", OVA: "OVA" }[row.format];
  const related = row.edges.map(([kind, id]) => {
    const peer = records.find((r) => r.anilist === id);
    const rel = { SEQUEL: "Sequel", PREQUEL: "Prequel", ALTERNATIVE: "Alternative version" }[kind];
    return `<anime id="${peer.anidb}" type="${rel}">${escapeXml(peer.dbTitle)}</anime>`;
  });
  const episode = (title, num, special = false) => {
    const eid = row.anidb * 1000 + (special ? 500 : 0) + num;
    return `<episode id="${eid}"><epno type="${special ? 2 : 1}">${special ? "S" : ""}${num}</epno>
      <length>${special ? 8 : row.duration + 1}</length><airdate>${iso(row, num - 1 - before.length)}</airdate>
      <title xml:lang="en">${escapeXml(title)}</title><summary>A harbor log recounts ${escapeXml(title)}.</summary>
    </episode>`;
  };
  const entries = regular.map((title, i) => episode(title, i + 1));
  for (const [num, title] of row.dbSpecials ?? []) entries.push(episode(title, num, true));
  return `<?xml version="1.0" encoding="utf-8"?>
    <anime id="${row.anidb}" restricted="false">
      <type>${type}</type><episodecount>${regular.length}</episodecount>
      <startdate>${iso(row, -before.length)}</startdate><enddate>${iso(row, regular.length - 1 - before.length)}</enddate>
      <titles><title xml:lang="x-jat" type="main">${escapeXml(row.romaji)}</title>
        <title xml:lang="en" type="official">${escapeXml(row.dbTitle)}</title></titles>
      <description>${escapeXml(row.dbSynopsis)}</description><picture>${row.anidb}-poster.svg</picture>
      <ratings><permanent>7.6</permanent></ratings><creators><name type="Animation Work">Jetty Workshop</name></creators>
      <tags><tag><name>Coast</name></tag><tag localspoiler="true"><name>Last page</name></tag></tags>
      <relatedanime>${related.join("")}</relatedanime><episodes>${entries.join("")}</episodes>
    </anime>`;
}

function artwork(provider, kind) {
  const color = provider === "anilist" ? "#0a506b" : "#843f38";
  const width = kind === "poster" ? 80 : 160;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="120">` +
    `<rect width="100%" height="120" fill="${color}"/>` +
    '<circle cx="48" cy="46" r="18" fill="#ffcb67"/>' +
    '<path d="M0 75L80 56L160 82V120H0Z" fill="#16314a"/></svg>'
  );
}

export function createAnimeFixture({ origin } = {}) {
  const counts = {};
  const faults = { anilist: 0, anidb: 0 };
  const increment = (key) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  return {
    counts,
    faults,
    handle(req, res, url, rawBody) {
      const path = url.pathname;
      function send(code, payload, type = "application/json") {
        const headers = { "Content-Type": type };
        if (path === "/metadata/anilist/graphql") {
          headers["X-RateLimit-Limit"] = "90";
          headers["X-RateLimit-Remaining"] = code === 429 ? "0" : "84";
        }
        if ([429, 503].includes(code)) headers["Retry-After"] = "1";
        res.writeHead(code, headers);
        res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
        return true;
      }
      try {
        if (path === "/admin/anime/state" && req.method === "GET") return send(200, { counts, faults });
        if (path === "/admin/anime/faults" && req.method === "POST") {
          const patch = JSON.parse(rawBody);
          if (
            !Object.entries(patch).every(([k, v]) => Object.hasOwn(faults, k) && [0, 429, 503].includes(v))
          ) {
            return send(400, {});
          }
          return send(200, Object.assign(faults, patch));
        }
        const art = path.match(/^\/metadata\/art\/(anilist|anidb)\/\d+-(poster|banner|episode-\d+)\.svg$/);
        if (art && req.method === "GET") return send(200, artwork(art[1], art[2]), "image/svg+xml");
        if (path === "/metadata/anilist/graphql" && req.method === "POST") {
          const { query, variables = {} } = JSON.parse(rawBody);
          const op = query.match(/^\s*query\s+(\w+)/)?.[1];
          if (
            ![
              "HealthPing",
              "GetAnimeMedia",
              "SearchAnime",
              "AnimeEpisodes",
              "BatchAnimeById",
              "BatchAnimeByMalId",
              "FetchAnimeCatalog",
            ].includes(op)
          )
            return send(400, {});
          increment(op);
          if (faults.anilist) return send(faults.anilist, { errors: [{ message: "Upstream unavailable" }] });
          return send(200, { data: graphql(op, variables, origin ?? url.origin) });
        }
        if (path === "/metadata/anidb/httpapi" && req.method === "GET") {
          const args = url.searchParams;
          if (
            args.get("request") !== "anime" ||
            !args.get("client") ||
            args.get("protover") !== "1" ||
            !args.get("clientver")
          )
            return send(400, {});
          increment("anidb");
          if (faults.anidb)
            return send(faults.anidb, '<error code="503">Unavailable</error>', "application/xml");
          const row = records.find((r) => r.anidb === Number(args.get("aid")));
          return row
            ? send(200, animeXml(row), "application/xml")
            : send(404, '<error code="330">Not found</error>', "application/xml");
        }
      } catch {
        return send(400, { error: "invalid fixture request" });
      }
      return false;
    },
  };
}
