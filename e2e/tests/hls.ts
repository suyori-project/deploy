import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const HLS_STREAM_PATH_RE = /^\/media\/streams\/[^/]+\/index\.m3u8$/;

const MUXED_SEG_RE = /^seg_\d{5,10}\.m4s$/;
const VIDEO_SEG_RE = /^seg_v_\d{5,10}\.m4s$/;
const AUDIO_PLAYLIST_RE = /^audio_(\d+)\.m3u8$/;
const AUDIO_INIT_RE = /^init_a(\d+)\.mp4$/;
const AUDIO_SEG_RE = /^seg_a(\d+)_\d{5,10}\.m4s$/;

export interface ParsedVodPlaylist {
  playlistUrl: string;
  initUrl: string;
  segments: string[];
  segmentUrls: string[];
  totalDuration: number;
}

export interface ParsedAudioRendition {
  index: number;
  uri: string;
  playlistUrl: string;
  name: string;
  language: string | null;
  channels: string | null;
  isDefault: boolean;
  autoselect: boolean;
}

export interface ParsedMasterPlaylist {
  playlistUrl: string;
  videoUri: string;
  videoPlaylistUrl: string;
  audioRenditions: ParsedAudioRendition[];
}

export interface ParsedAudioPlaylist
  extends ParsedVodPlaylist,
    ParsedAudioRendition {}

export interface ParsedHlsPlaylist {
  isMaster: boolean;
  playlistUrl: string;
  master: ParsedMasterPlaylist | null;
  videoPlaylist: ParsedVodPlaylist;
  audioPlaylists: ParsedAudioPlaylist[];
  totalDuration: number;
}

function parseM3u8Attributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && (raw[i] === "," || raw[i] === " ")) i += 1;
    if (i >= raw.length) break;
    const eq = raw.indexOf("=", i);
    if (eq === -1) break;
    const key = raw.slice(i, eq).trim();
    i = eq + 1;
    let value = "";
    if (raw[i] === '"') {
      i += 1;
      const start = i;
      while (i < raw.length && raw[i] !== '"') i += 1;
      value = raw.slice(start, i);
      if (raw[i] === '"') i += 1;
    } else {
      const start = i;
      while (i < raw.length && raw[i] !== ",") i += 1;
      value = raw.slice(start, i).trim();
    }
    attrs[key] = value;
  }
  return attrs;
}

export function parseVodPlaylist(
  playlistUrl: string,
  body: string,
  options?: { expectedInit?: string; segmentRe?: RegExp },
): ParsedVodPlaylist {
  const expectedInit = options?.expectedInit ?? "init.mp4";
  const segmentRe = options?.segmentRe ?? MUXED_SEG_RE;

  expect(body).toContain("#EXTM3U");
  expect(body).toContain("#EXT-X-VERSION:7");
  expect(body).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
  expect(body).toContain(`#EXT-X-MAP:URI="${expectedInit}"`);
  expect(body).toContain("#EXT-X-ENDLIST");

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const segments: string[] = [];
  let totalDuration = 0;

  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      const duration = Number(line.slice("#EXTINF:".length).split(",")[0]);
      if (Number.isFinite(duration) && duration > 0) {
        totalDuration += duration;
      }
    } else if (!line.startsWith("#")) {
      expect(line).toMatch(segmentRe);
      segments.push(line);
    }
  }

  expect(segments.length).toBeGreaterThanOrEqual(2);
  expect(totalDuration).toBeGreaterThan(0);

  return {
    playlistUrl,
    initUrl: new URL(expectedInit, playlistUrl).href,
    segments,
    segmentUrls: segments.map((seg) => new URL(seg, playlistUrl).href),
    totalDuration,
  };
}

export function parseMasterPlaylist(
  playlistUrl: string,
  body: string,
): ParsedMasterPlaylist {
  expect(body).toContain("#EXTM3U");
  expect(body).toContain("#EXT-X-VERSION:7");
  expect(body).toContain("#EXT-X-INDEPENDENT-SEGMENTS");
  expect(body).toContain("#EXT-X-STREAM-INF:");

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const audioRenditions: ParsedAudioRendition[] = [];
  let videoUri = "";

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseM3u8Attributes(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.TYPE !== "AUDIO") continue;
      expect(attrs["GROUP-ID"]).toBe("audio");
      const uri = attrs.URI ?? "";
      const match = AUDIO_PLAYLIST_RE.exec(uri);
      expect(match, `Unexpected HLS audio rendition URI: ${uri}`).not.toBeNull();
      const trackIndex = Number(match![1]);
      expect(attrs.NAME?.trim().length ?? 0).toBeGreaterThan(0);
      audioRenditions.push({
        index: trackIndex,
        uri,
        playlistUrl: new URL(uri, playlistUrl).href,
        name: attrs.NAME,
        language: attrs.LANGUAGE ?? null,
        channels: attrs.CHANNELS ?? null,
        isDefault: attrs.DEFAULT === "YES",
        autoselect: attrs.AUTOSELECT === "YES",
      });
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseM3u8Attributes(line.slice("#EXT-X-STREAM-INF:".length));
      expect(attrs.AUDIO).toBe("audio");
      const next = lines[idx + 1] ?? "";
      expect(next).toBe("video.m3u8");
      videoUri = next;
    }
  }

  expect(videoUri).toBe("video.m3u8");
  expect(audioRenditions.length).toBeGreaterThanOrEqual(2);
  expect(audioRenditions.filter((r) => r.isDefault)).toHaveLength(1);

  return {
    playlistUrl,
    videoUri,
    videoPlaylistUrl: new URL(videoUri, playlistUrl).href,
    audioRenditions,
  };
}

export async function fetchAndVerifyVodPlaylist(
  request: APIRequestContext,
  playlistUrl: string,
  options?: { expectedInit?: string; segmentRe?: RegExp },
): Promise<ParsedVodPlaylist> {
  const resp = await request.get(playlistUrl);
  expect(resp.status()).toBe(200);
  expect(resp.headers()["content-type"] ?? "").toMatch(/mpegurl/i);
  const text = await resp.text();
  return parseVodPlaylist(playlistUrl, text, options);
}

export async function fetchAndVerifyHlsPlaylist(
  request: APIRequestContext,
  playlistUrl: string,
  options?: { audioIndices?: number[] },
): Promise<ParsedHlsPlaylist> {
  const resp = await request.get(playlistUrl);
  expect(resp.status()).toBe(200);
  expect(resp.headers()["content-type"] ?? "").toMatch(/mpegurl/i);
  const text = await resp.text();

  if (!text.includes("#EXT-X-STREAM-INF:")) {
    const videoPlaylist = parseVodPlaylist(playlistUrl, text);
    return {
      isMaster: false,
      playlistUrl,
      master: null,
      videoPlaylist,
      audioPlaylists: [],
      totalDuration: videoPlaylist.totalDuration,
    };
  }

  const master = parseMasterPlaylist(playlistUrl, text);
  const videoPlaylist = await fetchAndVerifyVodPlaylist(
    request,
    master.videoPlaylistUrl,
    { expectedInit: "init_v.mp4", segmentRe: VIDEO_SEG_RE },
  );

  const selectedIndices = options?.audioIndices
    ? new Set(options.audioIndices)
    : null;
  const audioPlaylists: ParsedAudioPlaylist[] = [];

  for (const rendition of master.audioRenditions) {
    if (selectedIndices && !selectedIndices.has(rendition.index)) {
      continue;
    }
    const parsedAudio = await fetchAndVerifyVodPlaylist(
      request,
      rendition.playlistUrl,
      {
        expectedInit: `init_a${rendition.index}.mp4`,
        segmentRe: new RegExp(`^seg_a${rendition.index}_\\d{5,10}\\.m4s$`),
      },
    );
    expect(parsedAudio.segments.length).toBe(videoPlaylist.segments.length);
    audioPlaylists.push({
      ...rendition,
      ...parsedAudio,
    });
  }

  return {
    isMaster: true,
    playlistUrl,
    master,
    videoPlaylist,
    audioPlaylists,
    totalDuration: videoPlaylist.totalDuration,
  };
}

export interface HlsAudioTrackObservations {
  playlist: boolean;
  init: boolean;
  segmentCount: number;
  segments: string[];
}

export interface HlsStreamWatcher {
  readonly badResponses: Array<{ url: string; status: number }>;
  readonly seenIndexPlaylist: () => boolean;
  readonly seenInit: () => boolean;
  readonly seenSegmentCount: () => number;
  readonly seenVideoPlaylist: () => boolean;
  readonly seenVideoInit: () => boolean;
  readonly seenVideoSegmentCount: () => number;
  readonly requestedAudioUrls: (trackIndex?: number) => string[];
  readonly okAudioTrack: (trackIndex: number) => HlsAudioTrackObservations;
  stop: () => void;
  assertHealthy: () => void;
}

function matchAudioFileTrackIndex(filename: string): number | null {
  const m =
    AUDIO_PLAYLIST_RE.exec(filename) ??
    AUDIO_INIT_RE.exec(filename) ??
    AUDIO_SEG_RE.exec(filename);
  return m ? Number(m[1]) : null;
}

export function watchHlsStreamResponses(page: Page): HlsStreamWatcher {
  const badResponses: Array<{ url: string; status: number }> = [];
  const requestedAudio: Array<{ trackIndex: number; pathname: string }> = [];
  let sawIndexPlaylist = false;
  let sawMuxedInit = false;
  const seenMuxedSegments = new Set<string>();
  let sawVideoPlaylist = false;
  let sawVideoInit = false;
  const seenVideoSegments = new Set<string>();
  const okAudio = new Map<
    number,
    { playlist: boolean; init: boolean; segments: Set<string> }
  >();
  let active = true;

  const ensureAudioBucket = (trackIndex: number) => {
    let bucket = okAudio.get(trackIndex);
    if (!bucket) {
      bucket = { playlist: false, init: false, segments: new Set<string>() };
      okAudio.set(trackIndex, bucket);
    }
    return bucket;
  };

  const requestListener = (req: import("@playwright/test").Request) => {
    if (!active) return;
    let pathname: string;
    try {
      pathname = new URL(req.url()).pathname;
    } catch {
      return;
    }
    if (!pathname.startsWith("/media/streams/")) return;
    const filename = pathname.split("/").pop() ?? "";
    const trackIndex = matchAudioFileTrackIndex(filename);
    if (trackIndex !== null) {
      requestedAudio.push({ trackIndex, pathname });
    }
  };

  const responseListener = (res: import("@playwright/test").Response) => {
    if (!active) return;
    let pathname: string;
    try {
      pathname = new URL(res.url()).pathname;
    } catch {
      return;
    }
    if (!pathname.startsWith("/media/streams/")) return;

    const status = res.status();
    if (status === 401 || status === 403 || status >= 500) {
      badResponses.push({ url: pathname, status });
    }
    if (status !== 200) return;

    const filename = pathname.split("/").pop() ?? "";
    if (filename === "index.m3u8") {
      sawIndexPlaylist = true;
    } else if (filename === "init.mp4") {
      sawMuxedInit = true;
    } else if (MUXED_SEG_RE.test(filename)) {
      seenMuxedSegments.add(filename);
    } else if (filename === "video.m3u8") {
      sawVideoPlaylist = true;
    } else if (filename === "init_v.mp4") {
      sawVideoInit = true;
    } else if (VIDEO_SEG_RE.test(filename)) {
      seenVideoSegments.add(filename);
    } else {
      const playlistMatch = AUDIO_PLAYLIST_RE.exec(filename);
      if (playlistMatch) {
        ensureAudioBucket(Number(playlistMatch[1])).playlist = true;
        return;
      }
      const initMatch = AUDIO_INIT_RE.exec(filename);
      if (initMatch) {
        ensureAudioBucket(Number(initMatch[1])).init = true;
        return;
      }
      const segMatch = AUDIO_SEG_RE.exec(filename);
      if (segMatch) {
        ensureAudioBucket(Number(segMatch[1])).segments.add(filename);
      }
    }
  };

  page.on("request", requestListener);
  page.on("response", responseListener);

  return {
    badResponses,
    seenIndexPlaylist: () => sawIndexPlaylist,
    seenInit: () => sawMuxedInit || sawVideoInit,
    seenSegmentCount: () => seenMuxedSegments.size + seenVideoSegments.size,
    seenVideoPlaylist: () => sawVideoPlaylist,
    seenVideoInit: () => sawVideoInit,
    seenVideoSegmentCount: () => seenVideoSegments.size,
    requestedAudioUrls: (trackIndex?: number) =>
      requestedAudio
        .filter((entry) =>
          trackIndex === undefined ? true : entry.trackIndex === trackIndex,
        )
        .map((entry) => entry.pathname),
    okAudioTrack: (trackIndex: number) => {
      const bucket = okAudio.get(trackIndex);
      if (!bucket) {
        return { playlist: false, init: false, segmentCount: 0, segments: [] };
      }
      const segments = Array.from(bucket.segments).sort();
      return {
        playlist: bucket.playlist,
        init: bucket.init,
        segmentCount: segments.length,
        segments,
      };
    },
    stop() {
      active = false;
      page.off("request", requestListener);
      page.off("response", responseListener);
    },
    assertHealthy() {
      expect(
        badResponses,
        `Unexpected 401/403/5xx on /media/streams/: ${JSON.stringify(badResponses)}`,
      ).toEqual([]);
      expect(sawIndexPlaylist, "Expected 200 OK for HLS index.m3u8").toBe(true);

      const isMultiAudio =
        sawVideoPlaylist ||
        sawVideoInit ||
        seenVideoSegments.size > 0 ||
        okAudio.size > 0;
      if (isMultiAudio) {
        expect(sawVideoPlaylist, "Expected 200 OK for HLS video.m3u8").toBe(
          true,
        );
        expect(sawVideoInit, "Expected 200 OK for HLS init_v.mp4").toBe(true);
        expect(
          seenVideoSegments.size,
          "Expected at least one 200 OK HLS seg_v_*.m4s fetch",
        ).toBeGreaterThanOrEqual(1);
        const hasHealthyAudioTrack = Array.from(okAudio.values()).some(
          (bucket) => bucket.playlist && bucket.init && bucket.segments.size >= 1,
        );
        expect(
          hasHealthyAudioTrack,
          "Expected at least one 200 OK multi-audio track (audio_*.m3u8 + init_a*.mp4 + seg_a*_*.m4s)",
        ).toBe(true);
      } else {
        expect(sawMuxedInit, "Expected 200 OK for HLS init.mp4").toBe(true);
        expect(
          seenMuxedSegments.size,
          "Expected at least one 200 OK HLS seg_*.m4s fetch",
        ).toBeGreaterThanOrEqual(1);
      }
    },
  };
}

export async function workerMetricValue(
  request: APIRequestContext,
  metricLinePrefix: string,
): Promise<number> {
  const resp = await request.get("http://worker-ffmpeg:8081/metrics");
  expect(resp.status()).toBe(200);
  const text = await resp.text();
  for (const line of text.split("\n")) {
    if (line.startsWith(metricLinePrefix)) {
      const value = Number(line.trim().split(/\s+/).at(-1));
      if (Number.isFinite(value)) return value;
    }
  }
  return 0;
}

export async function assertHlsRevoked(
  request: APIRequestContext,
  urls: string[],
  timeout = 8_000,
): Promise<void> {
  const uniqueUrls = Array.from(new Set(urls));
  await expect
    .poll(
      async () => {
        const statuses: number[] = [];
        for (const target of uniqueUrls) {
          const resp = await request.get(target);
          statuses.push(resp.status());
        }
        return statuses.every((s) => s === 410 || s === 401);
      },
      {
        message: `Expected revoked HLS URLs (${uniqueUrls.length}) to return 410/401`,
        timeout,
        intervals: [150, 300, 500],
      },
    )
    .toBe(true);
}
