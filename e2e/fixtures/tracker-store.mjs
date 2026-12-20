import { isDeepStrictEqual } from "node:util";

const domains = { mal: ["anime"], simkl: ["anime", "shows", "movies"], trakt: ["shows", "movies"] };
const allowedStatuses = {
  mal: ["watching", "plan_to_watch", "completed", "on_hold", "dropped"],
  simkl: ["watching", "plantowatch", "completed", "hold", "dropped"],
  trakt: ["watching", "watchlist", "completed", "rated"],
};
const nonnegative = (value) => Number.isSafeInteger(value) && value >= 0;
const key = (domain, id) => domain + ":" + id;

function coordinates(items) {
  const unique = new Map();
  for (const [season, number] of items) {
    if (!nonnegative(season) || !Number.isSafeInteger(number) || number <= 0) {
      throw new Error("Missing episode coordinates");
    }
    unique.set(key(season, number), [season, number]);
  }
  return [...unique.values()].sort(([s, e], [t, f]) => s - t || e - f);
}

// Catalog IDs belong to a provider. Account state and cursors belong to one user.
export function createCatalog(provider) {
  const media = new Map();
  const anime = new Set();
  function register(domain, id, aliases = {}) {
    if (!domains[provider].includes(domain) || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error("Invalid media domain or ID");
    }
    if (domain === "anime") anime.add(id);
    if (!media.has(key(domain, id))) media.set(key(domain, id), { [provider]: id });
    const ids = media.get(key(domain, id));
    for (const kind of ["mal", "anilist", "anidb", "tmdb", "tvdb", "imdb", "slug"]) {
      if (kind !== provider && aliases[kind] !== undefined) ids[kind] = aliases[kind];
    }
    return ids;
  }
  function lookup(group, ids) {
    for (const [prefix, entry] of media) {
      const [domain] = prefix.split(":");
      if (domain !== group && !(domain === "anime" && group === "shows")) continue;
      if (Object.entries(ids).some(([k, v]) => Object.hasOwn(entry, k) && String(entry[k]) === String(v))) {
        return { domain, id: entry[provider] };
      }
    }
    const id = ids[provider];
    if (!id) return;
    return { domain: group === "shows" && anime.has(id) ? "anime" : group, id };
  }
  return { register, lookup };
}

export function createAccount(provider, name, id, catalog) {
  const entries = new Map();
  let time = Date.now() - 60000;
  const stamp = () => new Date(time).toISOString();
  const activity = Object.fromEntries(domains[provider].map((domain) => [domain, { all: stamp() }]));
  const counts = { writes: 0, changes: 0, deletes: 0, history: 0, reads: 0, failed: 0 };

  function touch(domain, field) {
    time = Math.max(time + 1, Date.now());
    activity[domain].all = stamp();
    if (field) activity[domain][field] = stamp();
    counts.changes++;
    return stamp();
  }

  function rows(domain) {
    return [...entries.values()].filter((entry) => !domain || entry.domain === domain);
  }
  function find(domain, mediaId) {
    return entries.get(key(domain, mediaId));
  }
  function edit(patch) {
    const { domain, mediaId } = patch;
    const previous = find(domain, mediaId);
    const row = previous
      ? { ...previous }
      : {
          mediaId,
          domain,
          status: provider === "trakt" ? "watchlist" : "watching",
          progress: 0,
          score: 0,
          episodes: [],
          notes: "",
          repeat: 0,
          rewatching: false,
        };
    for (const field of ["status", "progress", "score", "notes", "repeat", "rewatching", "airedEpisodes"]) {
      if (patch[field] !== undefined) row[field] = patch[field];
    }
    if (patch.episodes !== undefined) {
      row.episodes = coordinates(patch.episodes);
      row.progress = row.episodes.length;
    }
    if (
      !allowedStatuses[provider].includes(row.status) ||
      typeof row.notes !== "string" ||
      ![row.progress, row.repeat, row.score].every(nonnegative) ||
      row.score > 10 ||
      typeof row.rewatching !== "boolean"
    )
      throw new Error("Invalid library update");
    if (provider !== "mal" && domain === "movies") row.progress = Number(row.status === "completed");
    if (provider !== "mal" && domain === "shows" && row.progress !== row.episodes.length) {
      throw new Error("Show history needs explicit episode coordinates");
    }
    catalog.register(domain, mediaId, patch.aliases);
    if (isDeepStrictEqual(previous, row)) return previous;
    row.updatedAt = touch(domain, row.score !== (previous?.score ?? 0) ? "rated_at" : null);
    entries.set(key(domain, mediaId), row);
    return row;
  }
  function remove(domain, mediaId) {
    if (!entries.delete(key(domain, mediaId))) return false;
    touch(domain, "removed_from_list");
    counts.deletes++;
    return true;
  }
  return { name, id, activity, counts, stamp, rows, find, edit, remove };
}
