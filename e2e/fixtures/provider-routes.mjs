import { parity } from "./discovery.mjs";
import { timedShow } from "./timing.mjs";
// Data-only test routes. No dependency on the Python implementation.
import { readFileSync } from "node:fs";

export const data = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));
if (parity) timedShow(data);
const anime = new Set([114478, 782054]);
const missing = { success: false, status_code: 34, status_message: "Record not found." };
const success = (data, extra = {}) => [200, { status: "success", data, ...extra }];

function number(q, key, fallback, low = 0, high = 5000) {
  const raw = q[key] ?? String(fallback);
  if (!/^[0-9]{1,6}$/.test(raw) || Number(raw) < low || Number(raw) > high) throw new RangeError();
  return Number(raw);
}

function matches(query, id) {
  if (["mixed", "fixture", "all", "metadata", "test"].includes(query)) return true;
  if (["movie", "movies"].includes(query)) return data.catalog.movie.includes(id);
  if (["tv", "series", "show", "shows"].includes(query)) return data.catalog.tv.includes(id);
  if (query === "anime") return anime.has(id);
  const tokens = [String(id), ...data.aliases[id]];
  return (
    query &&
    tokens.some((text) =>
      [" (TMDB)", " (TVDB)"].some((suffix) => (text + suffix).toLowerCase().includes(query)),
    )
  );
}

function paged(rows, q, size = 2) {
  const page = number(q, "page", 1, 1, 500);
  const results = rows.slice((page - 1) * size, page * size);
  return [200, { page, results, total_pages: Math.ceil(rows.length / size), total_results: rows.length }];
}

function searchTmdb(rows, kind, q) {
  const query = (q.query ?? "").trim().toLowerCase();
  if (!query || (q.include_adult ?? "false") !== "false") throw new RangeError();
  const person = { id: 81001, media_type: "person" };
  if (query === "mixed") {
    return paged([rows[0], rows[1], rows.at(-1), rows.at(-2), person, ...rows.slice(2, -2)], q, 5);
  }
  if (query === "mismatch") {
    const wrong = rows.filter((r) => kind !== "multi" && r.media_type !== kind).slice(0, 1);
    return paged([...rows.filter((r) => anime.has(r.id)), ...wrong, person], q, 10);
  }
  const year = kind === "tv" ? q.first_air_date_year : q.year;
  const eligible = rows.filter(
    (r) =>
      (kind === "multi" || r.media_type === kind) &&
      matches(query, r.id) &&
      (!year || (r.first_air_date || r.release_date || "").startsWith(year)),
  );
  return paged(eligible, q);
}

export function tmdb(path, q) {
  const lang = /^tr/i.test(q.language ?? "") ? "tr" : "en";
  const rows = data.tmdb_search[lang];
  if (path === "configuration") return [200, data.tmdb_config];
  if (Object.hasOwn(data.tmdb, path)) return [200, data.tmdb[path][lang]];
  if (["movie/1", "tv/1"].includes(path)) return [410, missing];

  const season = /^tv\/1399\/season\/([012])$/.exec(path);
  if (season) {
    const season_number = Number(season[1]);
    const episodes = data.tmdb_episodes[lang].filter((row) => row.season_number === season_number);
    return [200, { season_number, episodes }];
  }

  if (path.startsWith("find/")) {
    const source = q.external_source;
    if (!["imdb_id", "tvdb_id"].includes(source)) throw new RangeError();
    const result = { tv_results: [], movie_results: [] };
    for (const row of rows) {
      const detail = data.tmdb[`${row.media_type}/${row.id}`][lang];
      const id = detail.external_ids[source];
      if (id != null && String(id) === path.slice(5)) result[row.media_type + "_results"].push(row);
    }
    return [200, result];
  }
  const search = /^search\/(tv|movie|multi)$/.exec(path);
  if (search) return searchTmdb(rows, search[1], q);
  const catalog = /^trending\/(tv|movie)\/(?:day|week)$/.exec(path) || /^(tv|movie)\/popular$/.exec(path);
  const recommendations = /^(tv|movie)\/([0-9]+)\/recommendations$/.exec(path);
  if (catalog || recommendations) {
    let ids = data.catalog[(catalog || recommendations)[1]];
    if (recommendations) {
      const seed = Number(recommendations[2]);
      if (!ids.includes(seed)) return [404, missing];
      ids = ids.filter((id) => id !== seed).slice(0, 2);
    }
    return paged(
      ids.map((id) => rows.find((row) => row.id === id)),
      q,
      recommendations ? 1 : 2,
    );
  }
  return [404, missing];
}

function searchTvdb(q) {
  const text = (q.query ?? "").trim().toLowerCase();
  if (!text || Object.hasOwn(q, "page")) throw new RangeError();
  const offset = number(q, "offset", 0, 0, 4999);
  const size = number(q, "limit", 20, 1, 50);
  const rows = data.tvdb_search;
  let selected;
  if (text === "mixed") selected = [...rows, { type: "company", id: "company-1" }];
  else if (text === "mismatch") {
    selected = rows.filter((row) => q.type && row.type !== q.type).slice(0, 1);
    selected.push({ type: "person", id: "person-1" });
  } else {
    selected = rows.filter(
      (row, idx) =>
        (!q.type || row.type === q.type) &&
        (!q.year || row.year === q.year) &&
        matches(text, [1399, 11, 103768][idx]),
    );
  }
  const next = offset + size < selected.length ? `@BASE@/v4/search?offset=${offset + size}` : null;
  return success(selected.slice(offset, offset + size), {
    links: { next, total_items: selected.length, page_size: size },
  });
}

function tvdbEpisodes(path, key, language, q) {
  if (!Object.hasOwn(data.tvdb, key)) return [404, data.tvdb_missing];
  if (language && (!/^(?:[a-z]{3}|pt|zhtw)$/.test(language) || Object.hasOwn(q, "season")))
    throw new RangeError();
  const page = number(q, "page", 0);
  if (key === "series/454944") return success({ series: { id: 454944, episodes: null }, episodes: null });
  // A well-formed locale without translations yields an empty successful page.
  let rows = data.tvdb_episodes[language || "eng"] ?? [];
  if (Object.hasOwn(q, "season")) {
    const season = number(q, "season", 0);
    rows = rows.filter((row) => row.seasonNumber === season);
  }
  if (language) rows = [...rows].reverse();
  const episodes = rows.slice(page, page + 1);
  const series = { id: 121361, originalLanguage: "eng" };
  const nested = language === "tur" && page % 2 === 1;
  const payload = nested
    ? { series: { ...series, episodes }, episodes: null }
    : language
      ? { ...series, episodes }
      : { series, episodes };
  let next = page + 1 < rows.length ? `@BASE@/v4/${path}?page=${page + 1}` : null;
  if (next && Object.hasOwn(q, "season")) next += "&season=" + q.season;
  return success(payload, { links: { next, total_items: rows.length, page_size: 1 } });
}

export function tvdb(path, q) {
  if (path === "languages") {
    return success([
      { id: "eng", shortCode: "en", name: "English" },
      { id: "tur", shortCode: "tr", name: "Turkish" },
      { id: "jpn", shortCode: "ja", name: "Japanese" },
    ]);
  }
  if (path === "search") return searchTvdb(q);
  if (path.startsWith("search/remoteid/")) {
    const value = path.slice("search/remoteid/".length);
    const hits = [];
    for (const [key, row] of Object.entries(data.tvdb)) {
      if (row.remoteIds?.some((record) => record.id === value)) {
        const kind = key.startsWith("movies/") ? "movie" : "series";
        hits.push({ [kind]: { id: row.id } });
      }
    }
    return success(hits);
  }
  const episodes = /^(series\/[0-9]+)\/episodes\/default(?:\/([a-z]+))?$/.exec(path);
  if (episodes) return tvdbEpisodes(path, episodes[1], episodes[2], q);
  if (path.endsWith("/extended")) {
    const key = path.slice(0, -"/extended".length);
    if (Object.hasOwn(data.tvdb, key)) return success(data.tvdb[key]);
    if (["series/1", "movies/1"].includes(key)) return [410, data.tvdb_missing];
  }
  return [404, data.tvdb_missing];
}
