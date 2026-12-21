// Derive the same UTC dates for both providers before answering metadata requests.
export function timedShow(data) {
  const date = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const aired = date(-2);
  const future = date(2);
  for (const title of Object.values(data.tmdb["tv/1399"])) {
    title.status = "Returning Series";
    title.last_air_date = aired;
    title.next_episode_to_air = {
      show_id: 1399,
      episode_number: 1,
      season_number: 2,
      air_date: future,
    };
  }
  const series = data.tvdb["series/121361"];
  series.status = { name: "Continuing" };
  series.lastAired = aired;
  for (const episodes of Object.values(data.tmdb_episodes)) {
    for (const row of episodes) {
      if (row.season_number === 1 && row.episode_number === 2) row.air_date = aired;
      if (row.season_number === 2) row.air_date = future;
    }
  }
  for (const episodes of Object.values(data.tvdb_episodes)) {
    for (const row of episodes) {
      if (row.seasonNumber === 1 && row.number === 2) row.aired = aired;
      if (row.seasonNumber === 2) row.aired = future;
    }
  }
}
