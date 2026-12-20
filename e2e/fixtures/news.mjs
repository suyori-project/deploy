// Generated binary articles for the isolated NNTP-over-TLS test service.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:tls";
import { crc32 } from "node:zlib";

const name = "The.Tide.Almanac.S01E02.360p.H264.AAC.mp4";
const crc = (data) => crc32(data).toString(16).padStart(8, "0");

function article(media, no, count, start, end) {
  const body = media.subarray(start, end);
  const lines = [
    "=ybegin part=" +
      no +
      " total=" +
      count +
      " line=128 size=" +
      media.length +
      " name=" +
      name,
    "=ypart begin=" + (start + 1) + " end=" + end,
  ];
  let line = "";
  const flush = () => {
    lines.push(line.startsWith(".") ? "." + line : line);
    line = "";
  };
  for (const byte of body) {
    const value = (byte + 42) & 255;
    line += [0, 9, 10, 13, 61].includes(value)
      ? "=" + String.fromCharCode((value + 64) & 255)
      : String.fromCharCode(value);
    if (line.length >= 128) flush();
  }
  if (line) flush();
  const footer =
    "=yend part=" + no + " size=" + body.length + " pcrc32=" + crc(body);
  lines.push(no === count ? footer + " crc32=" + crc(media) : footer);
  return Buffer.from(lines.join("\r\n") + "\r\n", "latin1");
}

export function newsServer(tls) {
  const media = readFileSync("/peer/garden.mp4");
  const user = readFileSync("/run/secrets/news_user", "utf8").trim();
  const password = readFileSync("/run/secrets/news_password", "utf8").trim();
  const offsets = [0, 0.12, 0.24, 0.5, 0.7, 0.86, 1].map((x) =>
    Math.floor(x * media.length),
  );
  const parts = new Map();
  const segments = [];
  const count = offsets.length - 1;
  for (let i = 1; i <= count; i++) {
    const id = "episode-" + i + "@articles.test";
    const data = article(media, i, count, offsets[i - 1], offsets[i]);
    parts.set("<" + id + ">", data);
    segments.push(
      '<segment bytes="' +
        data.length +
        '" number="' +
        i +
        '">' +
        id +
        "</segment>",
    );
  }
  const payload = Buffer.from(
    '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">' +
      '<file poster="test" date="1764774060" subject="&quot;' +
      name +
      "&quot; yEnc (1/" +
      count +
      ')">' +
      "<groups><group>example.invalid</group></groups><segments>" +
      segments.reverse().join("") +
      "</segments></file></nzb>",
  );
  const stats = {
    logins: 0,
    articles: 0,
    probes: 0,
    invalid: 0,
    downloads: 0,
    online: true,
    size: media.length,
    sha256: createHash("sha256").update(media).digest("hex"),
  };
  const server = createServer(tls, (socket) => {
    socket.on("error", () => socket.destroy());
    if (!stats.online) return socket.end("400 unavailable\r\n");
    socket.write("201 ready\r\n");
    let pending = "";
    let stage = 0;
    socket.on("data", (data) => {
      pending += data.toString("ascii");
      if (pending.length > 4096) return socket.destroy();
      while (pending.includes("\r\n")) {
        const line = pending.slice(0, pending.indexOf("\r\n"));
        pending = pending.slice(line.length + 2);
        if (!stage && line === "AUTHINFO USER " + user) {
          stage = 1;
          socket.write("381 password required\r\n");
        } else if (stage === 1 && line === "AUTHINFO PASS " + password) {
          stage = 2;
          stats.logins++;
          socket.write("281 accepted\r\n");
        } else if (line === "QUIT") {
          return socket.end("205 closing\r\n");
        } else if (stage !== 2) {
          stats.invalid++;
          return socket.end("481 denied\r\n");
        } else {
          const [cmd, id] = line.split(" ");
          if (!parts.has(id) || !["STAT", "BODY"].includes(cmd)) {
            stats.invalid++;
            return socket.end("430 missing\r\n");
          }
          if (cmd === "STAT") {
            stats.probes++;
            socket.write("223 0 " + id + "\r\n");
          } else {
            stats.articles++;
            socket.write("222 0 " + id + "\r\n");
            socket.write(parts.get(id));
            socket.write(".\r\n");
          }
        }
      }
    });
  });
  server.listen(4563, "127.0.0.1");
  return {
    server,
    payload() {
      stats.downloads++;
      return payload;
    },
    setOnline(value) {
      stats.online = value;
    },
    summary: () => ({ ...stats }),
  };
}
