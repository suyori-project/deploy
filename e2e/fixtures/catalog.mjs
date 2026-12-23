export const CATALOG = {
  154587: {
    id: 154587,
    idMal: 52991,
    format: "TV",
    status: "FINISHED",
    title: {
      english: "Frieren: Beyond Journey's End",
      romaji: "Sousou no Frieren",
      native: "葬送のフリーレン",
    },
    description: "An elven mage reflects on time and companionship after a ten-year quest.",
    seasonYear: 2023,
    startDate: { year: 2023, month: 9, day: 29 },
    endDate: { year: 2024, month: 3, day: 22 },
    episodes: 28,
    duration: 24,
    genres: ["Adventure", "Drama", "Fantasy"],
    tags: [{ name: "Magic", isMediaSpoiler: false }],
    studios: { nodes: [{ name: "Madhouse", isAnimationStudio: true }] },
    averageScore: 91,
    coverImage: {
      extraLarge: "http://127.0.0.1:4000/metadata/art/anilist/154587-poster.svg",
      large: "http://127.0.0.1:4000/metadata/art/anilist/154587-poster.svg",
      medium: "http://127.0.0.1:4000/metadata/art/anilist/154587-poster.svg",
    },
    bannerImage: "http://127.0.0.1:4000/metadata/art/anilist/154587-banner.svg",
    isAdult: false,
    relations: { edges: [] },
    airingSchedule: {
      pageInfo: { currentPage: 1, hasNextPage: false },
      nodes: [
        { episode: 1, airingAt: 1695996000 },
        { episode: 2, airingAt: 1696600800 },
        { episode: 3, airingAt: 1697205600 },
        { episode: 4, airingAt: Math.floor(Date.now() / 1000) + 3600 },
      ],
    },
    streamingEpisodes: [
      {
        title: "Episode 1 - The Journey's End",
        thumbnail: "http://127.0.0.1:4000/metadata/art/anilist/154587-episode-1.svg",
      },
      {
        title: "Episode 2 - It Didn't Have to Be Magic",
        thumbnail: "http://127.0.0.1:4000/metadata/art/anilist/154587-episode-2.svg",
      },
      {
        title: "Episode 3 - Fixture Three",
        thumbnail: "http://127.0.0.1:4000/metadata/art/anilist/154587-episode-3.svg",
      },
      {
        title: "Episode 4 - Fixture Four",
        thumbnail: "http://127.0.0.1:4000/metadata/art/anilist/154587-episode-4.svg",
      },
    ],
  },
  166240: {
    id: 166240,
    idMal: 52299,
    format: "TV",
    status: "FINISHED",
    title: {
      english: "Solo Leveling",
      romaji: "Ore dake Level Up na Ken",
      native: "俺だけレベルアップな件",
    },
    description: "A low-ranked hunter awakens a mysterious progression system.",
    seasonYear: 2024,
    startDate: { year: 2024, month: 1, day: 7 },
    endDate: { year: 2024, month: 3, day: 31 },
    episodes: 12,
    duration: 24,
    genres: ["Action", "Adventure", "Fantasy"],
    tags: [{ name: "Dungeon", isMediaSpoiler: false }],
    studios: { nodes: [{ name: "A-1 Pictures", isAnimationStudio: true }] },
    averageScore: 83,
    coverImage: {
      extraLarge: "http://127.0.0.1:4000/metadata/art/anilist/166240-poster.svg",
      large: "http://127.0.0.1:4000/metadata/art/anilist/166240-poster.svg",
      medium: "http://127.0.0.1:4000/metadata/art/anilist/166240-poster.svg",
    },
    bannerImage: "http://127.0.0.1:4000/metadata/art/anilist/166240-banner.svg",
    isAdult: false,
    relations: { edges: [] },
    airingSchedule: {
      pageInfo: { currentPage: 1, hasNextPage: false },
      nodes: [{ episode: 1, airingAt: 1704585600 }],
    },
    streamingEpisodes: [{ title: "Episode 1 - I'm Used to It" }],
  },
  113415: {
    id: 113415,
    idMal: 40748,
    format: "TV",
    status: "FINISHED",
    title: {
      english: "Jujutsu Kaisen",
      romaji: "Jujutsu Kaisen",
      native: "呪術廻戦",
    },
    description: "A student joins a secret organization of jujutsu sorcerers.",
    seasonYear: 2020,
    startDate: { year: 2020, month: 10, day: 3 },
    endDate: { year: 2021, month: 3, day: 27 },
    episodes: 24,
    duration: 24,
    genres: ["Action", "Supernatural"],
    tags: [{ name: "Urban Fantasy", isMediaSpoiler: false }],
    studios: { nodes: [{ name: "MAPPA", isAnimationStudio: true }] },
    averageScore: 85,
    coverImage: {
      extraLarge: "http://127.0.0.1:4000/metadata/art/anilist/113415-poster.svg",
      large: "http://127.0.0.1:4000/metadata/art/anilist/113415-poster.svg",
      medium: "http://127.0.0.1:4000/metadata/art/anilist/113415-poster.svg",
    },
    bannerImage: "http://127.0.0.1:4000/metadata/art/anilist/113415-banner.svg",
    isAdult: false,
    relations: { edges: [] },
    airingSchedule: {
      pageInfo: { currentPage: 1, hasNextPage: false },
      nodes: [{ episode: 1, airingAt: 1601683200 }],
    },
    streamingEpisodes: [{ title: "Episode 1 - Ryomen Sukuna" }],
  },
};

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function handleAniDb(req, res, url, faults) {
  // AniDB XML fixture keyed by `aid` (with circuit-breaker fault injection)
  if (req.method === "GET" && url.pathname === "/anidb/httpapi") {
    if (faults.failAniDb) {
      res.writeHead(503, { "Content-Type": "application/xml" });
      res.end('<error code="503">Service temporarily unavailable</error>');
      return true;
    }
    const aid = url.searchParams.get("aid") || "";
    const anidbCatalog = {
      17617: {
        id: 17617,
        en: "Frieren: Beyond Journey's End",
        main: "Sousou no Frieren",
        episodes: 28,
        start: "2023-09-29",
        rating: "9.10",
        ep1Title: "The Journey's End",
      },
      17495: {
        id: 17495,
        en: "Solo Leveling",
        main: "Ore dake Level Up na Ken",
        episodes: 12,
        start: "2024-01-07",
        rating: "8.30",
        ep1Title: "I'm Used to It",
      },
      15275: {
        id: 15275,
        en: "Jujutsu Kaisen",
        main: "Jujutsu Kaisen",
        episodes: 24,
        start: "2020-10-03",
        rating: "8.50",
        ep1Title: "Ryomen Sukuna",
      },
    };
    const item = anidbCatalog[aid];
    if (!item) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end('<error code="404">Anime not found</error>');
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/xml" });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
  <anime id="${item.id}" restricted="false">
    <type>TV Series</type>
    <episodecount>${item.episodes}</episodecount>
    <startdate>${item.start}</startdate>
    <titles>
      <title xml:lang="en" type="official">${escapeHtml(item.en)}</title>
      <title xml:lang="x-jat" type="main">${escapeHtml(item.main)}</title>
    </titles>
    <ratings><permanent count="1000">${item.rating}</permanent></ratings>
    <episodes>
      <episode id="${item.id * 10 + 1}"><epno type="1">1</epno><length>24</length><airdate>${item.start}</airdate><title xml:lang="en">${escapeHtml(item.ep1Title)}</title></episode>
    </episodes>
  </anime>`);
    return true;
  }

  return false;
}
