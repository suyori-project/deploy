import { json } from "./tracker-oauth.mjs";

function malStatus(row) {
  return {
    status: row.status,
    score: row.score,
    is_rewatching: row.rewatching,
    num_episodes_watched: row.progress,
    num_times_rewatched: row.repeat,
    comments: row.notes,
    updated_at: row.updatedAt,
  };
}

export function malApi({ method, path, url, raw, account, res }) {
  if (method === "GET" && path === "/users/@me") {
    return json(res, 200, { id: account.id, name: account.name });
  }
  if (method === "GET" && path === "/users/@me/animelist") {
    const params = url.searchParams;
    const offset = Number(params.get("offset"));
    const limit = Number(params.get("limit"));
    if (!(limit > 0 && offset >= 0 && params.get("sort") === "list_updated_at")) {
      return json(res, 400, { error: "invalid page" });
    }
    const list = account.rows().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const data = list.slice(offset, offset + limit).map((row) => ({
      node: { id: row.mediaId },
      list_status: malStatus(row),
    }));
    const paging = {};
    if (offset + data.length < list.length) {
      const next = new URL(url);
      next.searchParams.set("offset", offset + data.length);
      paging.next = next.href;
    }
    return json(res, 200, { data, paging });
  }
  const match = path.match(/^\/anime\/(\d+)(\/my_list_status)?$/);
  if (!match) return false;
  const mediaId = Number(match[1]);
  if (method === "GET" && !match[2]) {
    const row = account.find("anime", mediaId);
    return row && json(res, 200, { id: mediaId, my_list_status: malStatus(row) });
  }
  if (!match[2]) return false;
  if (method === "DELETE") {
    const removed = account.remove("anime", mediaId);
    return json(res, removed ? 200 : 404, {});
  }
  if (method !== "PATCH") return false;
  const fields = new URLSearchParams(raw);
  const update = { mediaId, domain: "anime" };
  for (const [key, field, convert] of [
    ["num_watched_episodes", "progress", Number],
    ["num_times_rewatched", "repeat", Number],
    ["score", "score", Number],
    ["comments", "notes", String],
    ["status", "status", String],
    ["is_rewatching", "rewatching", (value) => value === "true"],
  ]) {
    if (fields.has(key)) update[field] = convert(fields.get(key));
  }
  return json(res, 200, malStatus(account.edit(update)));
}

function seasons(row, provider) {
  const grouped = new Map();
  for (const [season, number] of row.episodes) {
    if (!grouped.has(season)) grouped.set(season, []);
    grouped
      .get(season)
      .push(
        provider === "simkl"
          ? { number, watched_at: row.updatedAt }
          : { number, plays: 1, last_watched_at: row.updatedAt },
      );
  }
  return [...grouped].map(([number, episodes]) => ({ number, episodes }));
}

function simkl({ path, url, account, catalog, res }) {
  if (path === "/sync/activities") {
    const { shows, movies, anime } = account.activity;
    return json(res, 200, { all: account.stamp(), tv_shows: shows, movies, anime });
  }
  const match = path.match(/^\/sync\/(all-items|ratings)\/(anime|shows|movies)(?:\/(\w+))?$/);
  if (!match) return false;
  const [, collection, domain, status] = match;
  const since = url.searchParams.get("date_from");
  const rows = account
    .rows(domain)
    .filter(
      (row) =>
        (!since || Date.parse(row.updatedAt) >= Date.parse(since)) &&
        (!status || status === row.status) &&
        (collection !== "ratings" || row.score > 0),
    )
    .map((row) => ({
      [domain === "movies" ? "movie" : "show"]: { ids: catalog.register(domain, row.mediaId) },
      status: row.status,
      watched_episodes_count: row.progress,
      added_to_watchlist_at: row.updatedAt,
      last_watched_at: row.progress ? row.updatedAt : null,
      seasons: seasons(row, "simkl"),
      user_rating: row.score || null,
      user_rated_at: row.score ? row.updatedAt : null,
    }));
  return json(res, 200, { [domain]: rows });
}

function traktRecord(row, kind, catalog) {
  const type = row.domain === "shows" ? "show" : "movie";
  const ids = catalog.register(row.domain, row.mediaId);
  const item = { type, [type]: { ids } };
  if (kind === "ratings") return { ...item, rated_at: row.updatedAt, rating: row.score };
  if (kind === "watchlist") return { ...item, id: row.mediaId, listed_at: row.updatedAt };
  if (type === "show") {
    item.show.aired_episodes =
      row.airedEpisodes ?? (row.status === "completed" ? row.progress : row.progress + 1);
    item.seasons = seasons(row, "trakt");
  }
  return { ...item, plays: 1, last_watched_at: row.updatedAt, last_updated_at: row.updatedAt };
}

function trakt({ path, url, account, catalog, res }) {
  if (path === "/sync/last_activities") {
    const { shows, movies } = account.activity;
    return json(res, 200, {
      all: account.stamp(),
      episodes: { watched_at: shows.all },
      movies: { watched_at: movies.all, rated_at: movies.rated_at },
      shows: { watchlisted_at: shows.all, rated_at: shows.rated_at },
    });
  }
  const search = path.match(/^\/search\/(imdb|tmdb|tvdb)\/([\w-]+)$/);
  const slug = path.match(/^\/(shows|movies)\/([\w-]+)$/);
  if (search || slug) {
    const type = search ? url.searchParams.get("type") : slug[1].slice(0, -1);
    const ids = search ? { [search[1]]: search[2] } : { slug: slug[2] };
    const item = catalog.lookup(type + "s", ids);
    if (!item) return json(res, search ? 200 : 404, search ? [] : {});
    const record = { ids: catalog.register(item.domain, item.id) };
    return json(res, 200, search ? [{ type, [type]: record }] : record);
  }
  const match = path.match(/^\/sync\/(watched|watchlist|ratings)\/(movies|shows)$/);
  if (!match) return false;
  const [, kind, domain] = match;
  const list = account
    .rows(domain)
    .filter((row) =>
      kind === "watched"
        ? row.progress > 0
        : kind === "watchlist"
          ? row.status === "watchlist"
          : row.score > 0,
    );
  const page = Number(url.searchParams.get("page"));
  const limit = Number(url.searchParams.get("limit"));
  if (!(page > 0 && limit > 0)) return json(res, 400, { error: "invalid page" });
  const data = list.slice((page - 1) * limit, page * limit).map((row) => traktRecord(row, kind, catalog));
  return json(res, 200, data, {
    "X-Pagination-Page": page,
    "X-Pagination-Limit": limit,
    "X-Pagination-Page-Count": Math.ceil(list.length / limit),
    "X-Pagination-Item-Count": list.length,
  });
}

function updateItem(account, provider, { id: mediaId, domain }, item, operation, remove) {
  const previous = account.find(domain, mediaId);
  if (remove && !previous) return 0;
  const patch = { domain, mediaId };
  if (operation === "history") {
    if (remove) {
      account.remove(domain, mediaId);
      return domain === "movies" ? 1 : previous.progress;
    }
    patch.status = item.status ?? (domain === "movies" ? "completed" : "watching");
    if (item.rating !== undefined) patch.score = item.rating;
    const episodes = (item.seasons || []).flatMap(({ number, episodes }) =>
      episodes.map((ep) => [number, ep.number]),
    );
    if (domain !== "movies") {
      if (!episodes.length) throw new Error("Expected episode history");
      patch.episodes = [...(previous?.episodes || []), ...episodes];
    }
    account.counts.history++;
    account.edit(patch);
    return domain === "movies" ? 1 : episodes.length;
  }
  if (operation === "ratings") {
    if (remove && previous.status === "rated") return Number(account.remove(domain, mediaId));
    if (!previous) patch.status = provider === "trakt" ? "rated" : "plantowatch";
    patch.score = remove ? 0 : item.rating;
  } else if (operation === "watchlist") {
    if (remove) return Number(previous.status === "watchlist" && account.remove(domain, mediaId));
    patch.status = "watchlist";
  } else {
    patch.status = item.to;
  }
  account.edit(patch);
  return 1;
}

function mutate({ path, raw, account, catalog, provider, res }) {
  const match = path.match(/^\/sync\/(history|ratings|watchlist|add-to-list)(\/remove)?$/);
  if (!match) return false;
  const [, operation, remove] = match;
  if (
    (operation === "watchlist" && provider !== "trakt") ||
    (operation === "add-to-list" && (provider !== "simkl" || remove))
  )
    return false;
  const body = JSON.parse(raw);
  const totals = { shows: 0, movies: 0, episodes: 0 };
  const not_found = { shows: [], movies: [], episodes: [] };
  for (const group of ["shows", "movies"]) {
    for (const item of body[group] || []) {
      const resolved = catalog.lookup(group, item.ids);
      if (!resolved) {
        not_found[group].push(item);
        continue;
      }
      const field = group === "shows" && operation === "history" ? "episodes" : group;
      totals[field] += updateItem(account, provider, resolved, item, operation, Boolean(remove));
    }
  }
  const report = { [remove ? "deleted" : "added"]: totals, not_found };
  if (provider === "trakt") {
    report.updated = report.existing = { shows: 0, movies: 0, episodes: 0 };
    not_found.seasons = [];
  }
  return json(res, remove ? 200 : 201, report);
}

export function syncApi(ctx) {
  if (ctx.method === "POST") return mutate(ctx);
  if (ctx.method !== "GET") return false;
  if (ctx.path === "/users/settings") {
    const { name, id } = ctx.account;
    return json(
      ctx.res,
      200,
      ctx.provider === "simkl"
        ? { user: { name }, account: { id } }
        : { user: { username: name, ids: { slug: name } } },
    );
  }
  return ctx.provider === "simkl" ? simkl(ctx) : trakt(ctx);
}
