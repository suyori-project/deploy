// Test-only responses from two different gateways sharing the same content.
import { createHash } from "node:crypto";

export const parity = process.env.E2E_PARITY === "1";
const started = new Set();
let availability = 0;
let candidates = 0;
let overlaps = false;
let availableBefore = false;
let active = 0;
const expected = new Map();
let sharedMovies = 0;
let sameTitleReleases = 0;
let wrongSeasonChecked = 0;

export function observation() {
  return {
    availability,
    candidates,
    overlaps,
    availableBefore,
    sharedMovies,
    sameTitleReleases,
    wrongSeasonChecked,
    delayedMovieProviders: [...started].sort(),
  };
}

// Check the published identity again on selection and warmup. A valid magnet
// alone does not bind the request's title to the intended release.
export function verifyPublication(candidate) {
  const record = expected.get(candidate.id);
  if (!record || candidate.infoHash !== record.hash || candidate.identity !== "bittorrent:" + record.hash)
    throw Error("unknown gateway ID or mismatched content identity");
  if (record.movie) {
    const peers = [...expected.values()].filter((r) => r.hash === record.hash);
    if (
      peers.length !== 2 ||
      new Set(peers.map((r) => r.title)).size !== 2 ||
      !peers.some((r) => r.title === candidate.title) ||
      candidate.indexers.join(",") !== "indexer_prowlarr,indexer_torznab"
    ) throw Error("missing movie publication or provenance");
  } else if (record.title !== candidate.title) {
    throw Error("wrong release title");
  }
  return record;
}

export function observeAvailability(rows) {
  if (!parity) return;
  const sameTitle = new Set();
  for (const candidate of rows) {
    const record = verifyPublication(candidate);
    if (record.movie) {
      sharedMovies++;
      if (active) availableBefore = true;
    }
    if (record.title.includes(".CAM.")) sameTitle.add(record.hash);
    if (record.wrongSeason) wrongSeasonChecked++;
  }
  sameTitleReleases += sameTitle.size;
  availability++;
  candidates += rows.length;
}

export function answer(provider, page, response) {
  // An unrelated search, including a request with no matching rows, must
  // never consume the two delays for the shared movie.
  if (!parity || provider === "newznab" || started.has(provider) || !page.some((row) => row.timedMovie))
    return response();
  started.add(provider);
  overlaps ||= active > 0;
  active++;
  setTimeout(
    () => {
      active--;
      response();
    },
    provider === "prowlarr" ? 1250 : 1500,
  );
  return true;
}

function row(media, provider, suffix, size, { wrongSeason = false } = {}) {
  const name = suffix.includes(" ")
    ? `${media.title} ${suffix}`
    : media.title.replaceAll(" ", ".") + "." + suffix;
  // Two different publications of one movie. Two distinct encodes with
  // identical CAM names must instead survive until the policy rejects both.
  const movie = media.domain === "movie";
  const title = movie && provider === "torznab" ? name.replace("WEB-DL", "WEB-DL.Proper") : name;
  const guid = createHash("sha256")
    .update(provider + "|" + title)
    .digest("hex")
    .slice(0, 32);
  const hash = createHash("sha1").update(name.includes(".CAM.") ? provider + name : name).digest("hex");
  expected.set(guid, { title, hash, movie, wrongSeason });
  const display = movie ? "&dn=" + encodeURIComponent(title) : "";
  return {
    guid,
    timedMovie: movie && media.ids.tmdb === 11,
    title,
    provider,
    index: 1,
    size,
    category: media.category,
    hash: provider === "prowlarr" ? hash.toUpperCase() : hash,
    contentType: "text/uri-list",
    payload: Buffer.from("magnet:?xt=urn:btih:" + hash + display + "\r\n"),
    canonical: Buffer.from("magnet:?xt=urn:btih:" + hash + "\r\n"),
  };
}

export function releases(media, provider, query) {
  if (!media || !query.indices.includes(1)) return [];
  const make = (suffix, bytes = 1_000_000_000) => row(media, provider, suffix, bytes);
  switch (media.domain) {
    case "movie":
      return [make("1080p.WEB-DL.H.264.AAC.mkv")];
    case "show":
      return [
        make("S01E01.1080p.WEB-DL.AV1.OPUS.webm"),
        make("S01E01.720p.WEB-DL.AV1.OPUS.webm"),
        make("S01E01.Archive.480p.WEB-DL.AV1.OPUS.webm"),
      ];
    case "anime":
      if (query.pack)
        return [make("S01.01-12.240p.H.264.AAC.mkv", 24_000_000_000)];
      if (media.episode === 3)
        return [
          make("S01E03.360p.WEB-DL.AV1.AAC-High.mkv"),
          make("S01E03.240p.WEB-DL.H.264.AAC.mp4"),
          make("S01E03.360p.WEB-DL.HEVC.10bit.EAC3.mkv"),
        ];
      if (media.episode === 8)
        return [
          make("S01E08.1080p.WEB-DL.H.264.AAC.mkv"),
          row(media, provider, "S02E08.1080p.WEB-DL.H.264.AAC.mkv", 1_000_000_000, { wrongSeason: true }),
          row(media, provider, "2nd Season - 08 [1080p WEB-DL H.264 AAC].mkv", 1_000_000_000, { wrongSeason: true }),
          row(media, provider, "S03E08.1080p.WEB-DL.H.264.AAC.mkv", 1_000_000_000, { wrongSeason: true }),
        ];
      return [
        make("S01.01-12.240p.H.264.AAC.mkv", 24_000_000_000),
        make("S01E02.1080p.WEB-DL.HEVC.DV.P5.AAC.mkv"),
        make("S01E02.720p.CAM.H.264.AAC.mkv"),
        make("S01E02.Part.2.E02.1080p.H.264.AAC.mkv", 6_000_000_000),
      ];
    default:
      return [];
  }
}
