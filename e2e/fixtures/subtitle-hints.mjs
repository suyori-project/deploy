// Only retain counters. Search strings, credentials and request URLs stay out of reports.
export const hints = { byEpisode: 0, byParent: 0, byFile: 0, unsafe: 0 };

export function matches(params) {
  const text = params.get("query") ?? "";
  const hash = params.get("moviehash");
  if (/[/:?\\]|path-marker/i.test(text) || (hash && !/^[0-9a-f]{16}$/.test(hash))) {
    hints.unsafe++;
    return false;
  }
  if (params.get("tmdb_id") === "63056") {
    if (params.has("parent_tmdb_id") || params.has("episode_number")) hints.unsafe++;
    hints.byEpisode++;
  } else if (params.get("parent_tmdb_id") === "1399" && params.get("episode_number") === "1") {
    hints.byParent++;
  } else if (text === "signal.s01e01.selected.webm" && params.get("type") === "episode") {
    hints.byFile++;
    return true;
  }
  return false;
}
