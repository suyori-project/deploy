import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const HLS_STREAM_PATH_RE = /^\/media\/streams\/[^/]+\/index\.m3u8$/;

export interface ParsedVodPlaylist {
  playlistUrl: string;
  initUrl: string;
  segments: string[];
  segmentUrls: string[];
  totalDuration: number;
}

export function parseVodPlaylist(
  playlistUrl: string,
  body: string,
): ParsedVodPlaylist {
  expect(body).toContain("#EXTM3U");
  expect(body).toContain("#EXT-X-VERSION:7");
  expect(body).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
  expect(body).toContain('#EXT-X-MAP:URI="init.mp4"');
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
      expect(line).toMatch(/^seg_\d{5,10}\.m4s$/);
      segments.push(line);
    }
  }

  expect(segments.length).toBeGreaterThanOrEqual(2);
  expect(totalDuration).toBeGreaterThan(0);

  return {
    playlistUrl,
    initUrl: new URL("init.mp4", playlistUrl).href,
    segments,
    segmentUrls: segments.map((seg) => new URL(seg, playlistUrl).href),
    totalDuration,
  };
}

export async function fetchAndVerifyVodPlaylist(
  request: APIRequestContext,
  playlistUrl: string,
): Promise<ParsedVodPlaylist> {
  const resp = await request.get(playlistUrl);
  expect(resp.status()).toBe(200);
  expect(resp.headers()["content-type"] ?? "").toMatch(/mpegurl/i);
  const text = await resp.text();
  return parseVodPlaylist(playlistUrl, text);
}

export interface HlsStreamWatcher {
  readonly badResponses: Array<{ url: string; status: number }>;
  readonly seenInit: () => boolean;
  readonly seenSegmentCount: () => number;
  stop: () => void;
  assertHealthy: () => void;
}

export function watchHlsStreamResponses(page: Page): HlsStreamWatcher {
  const badResponses: Array<{ url: string; status: number }> = [];
  let sawPlaylist = false;
  let sawInit = false;
  const seenSegments = new Set<string>();
  let active = true;

  const listener = (res: import("@playwright/test").Response) => {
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
    if (status === 200) {
      if (pathname.endsWith("/index.m3u8")) sawPlaylist = true;
      else if (pathname.endsWith("/init.mp4")) sawInit = true;
      else if (/\/seg_\d{5,10}\.m4s$/.test(pathname)) {
        seenSegments.add(pathname.split("/").pop() ?? pathname);
      }
    }
  };

  page.on("response", listener);

  return {
    badResponses,
    seenInit: () => sawInit,
    seenSegmentCount: () => seenSegments.size,
    stop() {
      active = false;
      page.off("response", listener);
    },
    assertHealthy() {
      expect(
        badResponses,
        `Unexpected 401/403/5xx on /media/streams/: ${JSON.stringify(badResponses)}`,
      ).toEqual([]);
      expect(sawPlaylist, "Expected 200 OK for HLS index.m3u8").toBe(true);
      expect(sawInit, "Expected 200 OK for HLS init.mp4").toBe(true);
      expect(
        seenSegments.size,
        "Expected at least one 200 OK HLS seg_*.m4s fetch",
      ).toBeGreaterThanOrEqual(1);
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
