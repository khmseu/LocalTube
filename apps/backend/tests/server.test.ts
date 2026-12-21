import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi, beforeAll } from "vitest";
import { openDatabase } from "../src/db.js";
import {
  buildServer,
  startServer,
  validateServerConfig,
} from "../src/server.js";

beforeAll(() => {
  // Increase timeout for Phase 3 tests with media command execution
  vi.setConfig({ testTimeout: 20000 });
});

const startedServers: Array<{ close: () => Promise<void> }> = [];
const tempDirs: string[] = [];
const mediaCommandCalls: string[] = [];
const localOriginHeader = { origin: "http://localhost:5173" };

const createVideoRoot = async () => {
  const dir = await mkdtemp(join(tmpdir(), "localtube-videos-"));
  tempDirs.push(dir);
  return dir;
};

const writeVideo = async (
  rootDir: string,
  relativePath: string,
  content = "video",
) => {
  const fullPath = join(rootDir, relativePath);
  const parentDir = dirname(fullPath);
  await mkdir(parentDir, { recursive: true });
  await writeFile(fullPath, content, "utf8");
};

afterEach(async () => {
  mediaCommandCalls.length = 0;

  while (startedServers.length > 0) {
    const server = startedServers.pop();
    if (server) {
      await server.close();
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("backend localhost-only behavior", () => {
  it("server starts on loopback only", async () => {
    const rootDir = await createVideoRoot();
    const app = buildServer({ sqlitePath: join(rootDir, "catalog.db") });
    await startServer(app, 0);
    startedServers.push(app);

    const address = app.server.address();
    expect(address).toBeTypeOf("object");

    if (address && typeof address === "object") {
      expect(address.address).toBe("127.0.0.1");
    }
  });

  it("non-loopback request blocked", async () => {
    const rootDir = await createVideoRoot();
    const app = buildServer({ sqlitePath: join(rootDir, "catalog.db") });

    const response = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "10.0.0.12",
    });

    expect(response.statusCode).toBe(403);
  });

  it("host header validation", async () => {
    const rootDir = await createVideoRoot();
    const app = buildServer({ sqlitePath: join(rootDir, "catalog.db") });

    const blockedResponse = await app.inject({
      method: "GET",
      url: "/health",
      headers: {
        host: "evil.example.com",
      },
      remoteAddress: "127.0.0.1",
    });

    expect(blockedResponse.statusCode).toBe(403);

    const allowedResponse = await app.inject({
      method: "GET",
      url: "/health",
      headers: {
        host: "localhost:3000",
      },
      remoteAddress: "127.0.0.1",
    });

    expect(allowedResponse.statusCode).toBe(200);
  });

  it("origin checks for mutating endpoints", async () => {
    const rootDir = await createVideoRoot();
    await writeVideo(rootDir, "watch.mp4", "watch-me");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    const missingOriginResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      remoteAddress: "127.0.0.1",
    });
    expect(missingOriginResponse.statusCode).toBe(200);

    const blockedResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: {
        origin: "https://evil.example.com",
      },
      remoteAddress: "127.0.0.1",
    });
    expect(blockedResponse.statusCode).toBe(403);

    const allowedResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: {
        origin: "http://localhost:5173",
      },
      remoteAddress: "127.0.0.1",
    });

    expect(allowedResponse.statusCode).toBe(200);
  });

  it("config validation rejects missing video dir", () => {
    expect(() => validateServerConfig({})).toThrowError(
      "LOCALTUBE_VIDEO_ROOTS must be configured before startup",
    );
  });

  it("config validation accepts multiple video roots from env", () => {
    const previousValue = process.env.LOCALTUBE_VIDEO_ROOTS;
    const previousLegacyValue = process.env.LOCALTUBE_VIDEO_ROOT;
    process.env.LOCALTUBE_VIDEO_ROOTS = "/tmp/one,/tmp/two";
    delete process.env.LOCALTUBE_VIDEO_ROOT;

    try {
      const config = validateServerConfig();
      expect(config.videoRootDirs).toEqual(["/tmp/one", "/tmp/two"]);
    } finally {
      if (previousValue === undefined) {
        delete process.env.LOCALTUBE_VIDEO_ROOTS;
      } else {
        process.env.LOCALTUBE_VIDEO_ROOTS = previousValue;
      }

      if (previousLegacyValue === undefined) {
        delete process.env.LOCALTUBE_VIDEO_ROOT;
      } else {
        process.env.LOCALTUBE_VIDEO_ROOT = previousLegacyValue;
      }
    }
  });

  it("config validation rejects legacy single-root env", () => {
    const previousValue = process.env.LOCALTUBE_VIDEO_ROOTS;
    const previousLegacyValue = process.env.LOCALTUBE_VIDEO_ROOT;
    delete process.env.LOCALTUBE_VIDEO_ROOTS;
    process.env.LOCALTUBE_VIDEO_ROOT = "/tmp/legacy";

    try {
      expect(() => validateServerConfig({})).toThrowError(
        "LOCALTUBE_VIDEO_ROOTS must be configured before startup",
      );
    } finally {
      if (previousValue === undefined) {
        delete process.env.LOCALTUBE_VIDEO_ROOTS;
      } else {
        process.env.LOCALTUBE_VIDEO_ROOTS = previousValue;
      }

      if (previousLegacyValue === undefined) {
        delete process.env.LOCALTUBE_VIDEO_ROOT;
      } else {
        process.env.LOCALTUBE_VIDEO_ROOT = previousLegacyValue;
      }
    }
  });
});

describe("phase 2 indexing and catalog APIs", () => {
  it("scan inserts videos", async () => {
    const rootDir = await createVideoRoot();
    await writeVideo(rootDir, "movie-one.mp4", "video-1");
    await writeVideo(rootDir, "nested/movie-two.mkv", "video-2");
    await writeVideo(rootDir, "notes.txt", "not-a-video");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    const indexResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });
    expect(indexResponse.statusCode).toBe(200);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10",
      remoteAddress: "127.0.0.1",
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toMatchObject({
      total: 2,
      page: 1,
      pageSize: 10,
    });
    expect(listResponse.json().items).toHaveLength(2);
  });

  it("rescan indexes videos from multiple roots", async () => {
    const rootDirOne = await createVideoRoot();
    const rootDirTwo = await createVideoRoot();
    await writeVideo(rootDirOne, "shared/movie.mp4", "video-one");
    await writeVideo(rootDirTwo, "shared/movie.mp4", "video-two");

    const app = buildServer({
      videoRootDirs: [rootDirOne, relative(process.cwd(), rootDirTwo)],
      sqlitePath: join(rootDirOne, "catalog.db"),
    });

    const indexResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    expect(indexResponse.statusCode).toBe(200);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10",
      remoteAddress: "127.0.0.1",
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json().total).toBe(2);
    expect(listResponse.json().items).toHaveLength(2);

    const detailPaths = await Promise.all(
      listResponse.json().items.map(async (item: { id: string }) => {
        const response = await app.inject({
          method: "GET",
          url: `/api/videos/${item.id}`,
          remoteAddress: "127.0.0.1",
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().path).toBe("shared/movie.mp4");
        return response.json().fullPath;
      }),
    );
    expect(detailPaths).toEqual(
      expect.arrayContaining([
        join(rootDirOne, "shared/movie.mp4"),
        join(rootDirTwo, "shared/movie.mp4"),
      ]),
    );
  });

  it("returns configured roots with per-root video counts", async () => {
    const rootDirOne = await createVideoRoot();
    const rootDirTwo = await createVideoRoot();
    await writeVideo(rootDirOne, "one.mp4", "video-one");
    await writeVideo(rootDirOne, "two.mkv", "video-two");

    const app = buildServer({
      videoRootDirs: [rootDirOne, rootDirTwo],
      sqlitePath: join(rootDirOne, "catalog.db"),
    });

    const indexResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    expect(indexResponse.statusCode).toBe(200);

    const rootsResponse = await app.inject({
      method: "GET",
      url: "/api/index/roots",
      remoteAddress: "127.0.0.1",
    });

    expect(rootsResponse.statusCode).toBe(200);
    const expectedRoots: Array<{ root: string; videoCount: number }> = [
      { root: rootDirOne, videoCount: 2 },
      { root: rootDirTwo, videoCount: 0 },
    ];
    expect(rootsResponse.json()).toEqual({
      items: expectedRoots.sort((left, right) =>
        left.root.localeCompare(right.root),
      ),
    });
  });

  it("includes configured and indexed-only roots in expected order", async () => {
    const configuredRootA = await createVideoRoot();
    const configuredRootB = await createVideoRoot();
    const indexedOnlyRootA = await createVideoRoot();
    const indexedOnlyRootB = await createVideoRoot();
    await writeVideo(indexedOnlyRootA, "a.mp4", "video-a");
    await writeVideo(indexedOnlyRootB, "b.mp4", "video-b");

    const sqlitePath = join(configuredRootA, "catalog.db");
    const indexingApp = buildServer({
      videoRootDirs: [indexedOnlyRootA, indexedOnlyRootB],
      sqlitePath,
    });

    const indexResponse = await indexingApp.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });
    expect(indexResponse.statusCode).toBe(200);

    const configuredApp = buildServer({
      videoRootDirs: [configuredRootB, configuredRootA],
      sqlitePath,
    });

    const rootsResponse = await configuredApp.inject({
      method: "GET",
      url: "/api/index/roots",
      remoteAddress: "127.0.0.1",
    });

    const sortedIndexedOnlyRoots = [indexedOnlyRootA, indexedOnlyRootB].sort(
      (a, b) => a.localeCompare(b),
    );
    const [sortedIndexedOnlyRootA, sortedIndexedOnlyRootB] =
      sortedIndexedOnlyRoots as [string, string];
    const expectedRoots: Array<{ root: string; videoCount: number }> = [
      { root: configuredRootB, videoCount: 0 },
      { root: configuredRootA, videoCount: 0 },
      { root: sortedIndexedOnlyRootA, videoCount: 1 },
      { root: sortedIndexedOnlyRootB, videoCount: 1 },
    ];

    expect(rootsResponse.statusCode).toBe(200);
    expect(rootsResponse.json()).toEqual({
      items: expectedRoots.sort((left, right) =>
        left.root.localeCompare(right.root),
      ),
    });
  });

  it("rescan updates and deletes stale entries", async () => {
    const rootDir = await createVideoRoot();
    await writeVideo(rootDir, "keep.mp4", "initial");
    await writeVideo(rootDir, "remove.mp4", "stale");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    await rm(join(rootDir, "remove.mp4"));
    await writeVideo(rootDir, "keep.mp4", "updated-content-and-size");

    const secondScan = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    expect(secondScan.statusCode).toBe(200);
    expect(secondScan.json().deleted).toBe(1);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10",
      remoteAddress: "127.0.0.1",
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json().total).toBe(1);
    expect(listResponse.json().items[0].title).toBe("keep");
    expect(listResponse.json().items[0].sizeBytes).toBeGreaterThan(
      "initial".length,
    );
  });

  it("rescan restores tags from filesystem sidecar files", async () => {
    const rootDir = await createVideoRoot();
    await writeVideo(rootDir, "tagged.mp4", "tagged-video");
    await writeFile(
      join(rootDir, "tagged.mp4.localtube-tags.json"),
      JSON.stringify(["beta", "alpha", "alpha"]),
      "utf8",
    );

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    const indexResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });
    expect(indexResponse.statusCode).toBe(200);

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10",
      remoteAddress: "127.0.0.1",
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json().items[0].tags).toEqual(["alpha", "beta"]);

    const tagsResponse = await app.inject({
      method: "GET",
      url: "/api/index/tags",
      remoteAddress: "127.0.0.1",
    });

    expect(tagsResponse.statusCode).toBe(200);
    expect(tagsResponse.json()).toEqual({
      items: [{ tag: "alpha", videoCount: 1 }, { tag: "beta", videoCount: 1 }],
    });
  });

  it("resume position upsert", async () => {
    const rootDir = await createVideoRoot();
    await writeVideo(rootDir, "watch.mp4", "watch-me");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const putFirst = await app.inject({
      method: "PUT",
      url: `/api/videos/${videoId}/resume`,
      headers: localOriginHeader,
      payload: { positionSeconds: 42 },
      remoteAddress: "127.0.0.1",
    });
    expect(putFirst.statusCode).toBe(200);

    const putSecond = await app.inject({
      method: "PUT",
      url: `/api/videos/${videoId}/resume`,
      headers: localOriginHeader,
      payload: { positionSeconds: 84 },
      remoteAddress: "127.0.0.1",
    });
    expect(putSecond.statusCode).toBe(200);

    const resumeResponse = await app.inject({
      method: "GET",
      url: `/api/videos/${videoId}/resume`,
      remoteAddress: "127.0.0.1",
    });

    expect(resumeResponse.statusCode).toBe(200);
    expect(resumeResponse.json().positionSeconds).toBe(84);
  });

  it("resume rejects NaN and Infinity", async () => {
    const rootDir = await createVideoRoot();
    await writeVideo(rootDir, "watch.mp4", "watch-me");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const nanResponse = await app.inject({
      method: "PUT",
      url: `/api/videos/${videoId}/resume`,
      headers: localOriginHeader,
      payload: { positionSeconds: Number.NaN },
      remoteAddress: "127.0.0.1",
    });
    expect(nanResponse.statusCode).toBe(400);
    expect(nanResponse.json()).toEqual({
      error: "positionSeconds must be a finite non-negative number",
    });

    const infinityResponse = await app.inject({
      method: "PUT",
      url: `/api/videos/${videoId}/resume`,
      payload: '{"positionSeconds":1e9999}',
      headers: {
        ...localOriginHeader,
        "content-type": "application/json",
      },
      remoteAddress: "127.0.0.1",
    });
    expect(infinityResponse.statusCode).toBe(400);
    expect(infinityResponse.json()).toEqual({
      error: "positionSeconds must be a finite non-negative number",
    });
  });

  it("rescan returns controlled error for invalid video root", async () => {
    const rootDir = await createVideoRoot();
    const invalidRoot = join(rootDir, "missing-directory");
    const app = buildServer({
      videoRootDir: invalidRoot,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: "Failed to scan video directory",
      code: "VIDEO_SCAN_FAILED",
    });
  });

  it("catalog pagination", async () => {
    const rootDir = await createVideoRoot();
    const files = [
      "alpha.mp4",
      "beta.mp4",
      "delta.mp4",
      "echo.mp4",
      "gamma.mp4",
    ];
    for (const file of files) {
      await writeVideo(rootDir, file, file);
    }

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath: join(rootDir, "catalog.db"),
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const pageTwo = await app.inject({
      method: "GET",
      url: "/api/videos?page=2&pageSize=2",
      remoteAddress: "127.0.0.1",
    });

    expect(pageTwo.statusCode).toBe(200);
    expect(pageTwo.json()).toMatchObject({
      total: 5,
      page: 2,
      pageSize: 2,
    });
    expect(pageTwo.json().items).toHaveLength(2);

    const filtered = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=5&q=alp",
      remoteAddress: "127.0.0.1",
    });

    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().total).toBe(1);
    expect(filtered.json().items[0].title).toBe("alpha");
  });

  it("catalog sort mode supports alphabetical, runtime, and file-date ordering", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    const files = ["a.mp4", "b.mp4", "c.mp4", "d.mp4"];
    for (const file of files) {
      await writeVideo(rootDir, file, file);
    }

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
      runMediaCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    });

    const rescanResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });
    expect(rescanResponse.statusCode).toBe(200);

    const db = openDatabase(sqlitePath);
    db.prepare(
      "UPDATE videos SET title = ?, duration_seconds = ?, mtime_ms = ? WHERE relative_path = ?",
    ).run("Beta Tie", 120, 5000, "a.mp4");
    db.prepare(
      "UPDATE videos SET title = ?, duration_seconds = ?, mtime_ms = ? WHERE relative_path = ?",
    ).run("Alpha Tie", 120, 5000, "b.mp4");
    db.prepare(
      "UPDATE videos SET title = ?, duration_seconds = ?, mtime_ms = ? WHERE relative_path = ?",
    ).run("Longest", 300, 3000, "c.mp4");
    db.prepare(
      "UPDATE videos SET title = ?, duration_seconds = ?, mtime_ms = ? WHERE relative_path = ?",
    ).run("Unknown", null, 1000, "d.mp4");
    db.close();

    const alphabetical = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10&sort=alphabetical",
      remoteAddress: "127.0.0.1",
    });
    expect(alphabetical.statusCode).toBe(200);
    expect(
      alphabetical.json().items.map((item: { title: string }) => item.title),
    ).toEqual(["Alpha Tie", "Beta Tie", "Longest", "Unknown"]);

    const runtime = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10&sort=runtime",
      remoteAddress: "127.0.0.1",
    });
    expect(runtime.statusCode).toBe(200);
    expect(
      runtime.json().items.map((item: { title: string }) => item.title),
    ).toEqual(["Longest", "Alpha Tie", "Beta Tie", "Unknown"]);

    const fileDate = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10&sort=filedate",
      remoteAddress: "127.0.0.1",
    });
    expect(fileDate.statusCode).toBe(200);
    expect(
      fileDate.json().items.map((item: { title: string }) => item.title),
    ).toEqual(["Alpha Tie", "Beta Tie", "Longest", "Unknown"]);
  });

  it("catalog supports filtering by selected tags", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "alpha.mp4", "alpha-video");
    await writeVideo(rootDir, "beta.mp4", "beta-video");
    await writeFile(
      join(rootDir, "alpha.mp4.localtube-tags.json"),
      JSON.stringify(["animals", "cats"]),
      "utf8",
    );
    await writeFile(
      join(rootDir, "beta.mp4.localtube-tags.json"),
      JSON.stringify(["animals", "dogs"]),
      "utf8",
    );

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
      runMediaCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    });

    const rescanResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });
    expect(rescanResponse.statusCode).toBe(200);

    const filtered = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=10&tags=animals,cats",
      remoteAddress: "127.0.0.1",
    });

    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().total).toBe(1);
    expect(filtered.json().items[0].title).toBe("alpha");
    expect(filtered.json().items[0].tags).toEqual(["animals", "cats"]);
  });
});

describe("phase 3 media APIs", () => {
  it("range request returns 206", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "clip.mp4", "0123456789");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const streamResponse = await app.inject({
      method: "GET",
      url: `/api/videos/${videoId}/stream`,
      headers: {
        range: "bytes=0-3",
      },
      remoteAddress: "127.0.0.1",
    });

    expect(streamResponse.statusCode).toBe(206);
    expect(streamResponse.headers["content-type"]).toContain("video/mp4");
    expect(streamResponse.headers["content-range"]).toBe("bytes 0-3/10");
    expect(streamResponse.body).toBe("0123");
  });

  it("stream uses extension-specific content-type", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "clip.mkv", "0123456789");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const streamResponse = await app.inject({
      method: "GET",
      url: `/api/videos/${videoId}/stream`,
      headers: {
        range: "bytes=0-3",
      },
      remoteAddress: "127.0.0.1",
    });

    expect(streamResponse.statusCode).toBe(206);
    expect(streamResponse.headers["content-type"]).toContain(
      "video/x-matroska",
    );
    expect(streamResponse.body).toBe("0123");
  });

  it("invalid range returns 416", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "clip.mp4", "0123456789");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const streamResponse = await app.inject({
      method: "GET",
      url: `/api/videos/${videoId}/stream`,
      headers: {
        range: "bytes=100-200",
      },
      remoteAddress: "127.0.0.1",
    });

    expect(streamResponse.statusCode).toBe(416);
    expect(streamResponse.headers["content-range"]).toBe("bytes */10");
  });

  it("ffprobe metadata persisted", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "meta.mp4", "metadata-video");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
      runMediaCommand: async (command) => {
        mediaCommandCalls.push(command);
        if (command === "ffprobe") {
          return {
            code: 0,
            stdout: JSON.stringify({
              format: {
                duration: "120.5",
                format_name: "mov,mp4,m4a,3gp,3g2,mj2",
              },
              streams: [
                {
                  codec_type: "video",
                  codec_name: "h264",
                  width: 1920,
                  height: 1080,
                },
              ],
            }),
            stderr: "",
          };
        }

        return {
          code: 0,
          stdout: "",
          stderr: "",
        };
      },
    });

    const rescanResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });
    expect(rescanResponse.statusCode).toBe(200);

    const db = openDatabase(sqlitePath);
    const row = db
      .prepare(
        `
          SELECT duration_seconds, width, height, codec_name, format_name
          FROM videos
          WHERE relative_path = 'meta.mp4'
        `,
      )
      .get() as
      | {
          duration_seconds: number;
          width: number;
          height: number;
          codec_name: string;
          format_name: string;
        }
      | undefined;
    db.close();

    expect(row).toBeDefined();
    expect(row?.duration_seconds).toBe(120.5);
    expect(row?.width).toBe(1920);
    expect(row?.height).toBe(1080);
    expect(row?.codec_name).toBe("h264");
    expect(row?.format_name).toContain("mp4");
  });

  it("thumbnail generation cached", async () => {
    const rootDir = await createVideoRoot();
    const cacheDir = await mkdtemp(join(tmpdir(), "localtube-thumbs-"));
    tempDirs.push(cacheDir);
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "thumb.mp4", "thumbnail-video");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
      thumbnailCacheDir: cacheDir,
      runMediaCommand: async (command, args) => {
        mediaCommandCalls.push(command);

        if (command === "ffmpeg") {
          const outputPath = args[args.length - 1];
          if (outputPath) {
            await writeFile(outputPath, "jpeg-bytes", "utf8");
          }
        }

        if (command === "ffprobe") {
          return {
            code: 0,
            stdout: JSON.stringify({ format: {}, streams: [] }),
            stderr: "",
          };
        }

        return {
          code: 0,
          stdout: "",
          stderr: "",
        };
      },
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const firstThumbnail = await app.inject({
      method: "GET",
      url: `/api/videos/${videoId}/thumbnail`,
      remoteAddress: "127.0.0.1",
    });

    const secondThumbnail = await app.inject({
      method: "GET",
      url: `/api/videos/${videoId}/thumbnail`,
      remoteAddress: "127.0.0.1",
    });

    expect(firstThumbnail.statusCode).toBe(200);
    expect(secondThumbnail.statusCode).toBe(200);

    const ffmpegCalls = mediaCommandCalls.filter(
      (command) => command === "ffmpeg",
    );
    expect(ffmpegCalls).toHaveLength(1);
  });

  it("thumbnail endpoint returns 503 when ffmpeg unavailable", async () => {
    const rootDir = await createVideoRoot();
    const cacheDir = await mkdtemp(join(tmpdir(), "localtube-thumbs-"));
    tempDirs.push(cacheDir);
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "clip.mp4", "video-bytes");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
      thumbnailCacheDir: cacheDir,
      runMediaCommand: async (command) => {
        mediaCommandCalls.push(command);

        if (command === "ffmpeg") {
          return {
            code: 127,
            stdout: "",
            stderr: "ffmpeg: not found",
          };
        }

        if (command === "ffprobe") {
          return {
            code: 0,
            stdout: JSON.stringify({ format: {}, streams: [] }),
            stderr: "",
          };
        }

        return {
          code: 0,
          stdout: "",
          stderr: "",
        };
      },
    });

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const thumbnailResponse = await app.inject({
      method: "GET",
      url: `/api/videos/${videoId}/thumbnail`,
      remoteAddress: "127.0.0.1",
    });

    expect(thumbnailResponse.statusCode).toBe(503);
    expect(thumbnailResponse.json()).toEqual({
      error: "ffmpeg is not available",
      code: "MEDIA_TOOL_UNAVAILABLE",
    });
  });

  it("rescan succeeds and metadata remains null when ffprobe unavailable", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "noprobe.mp4", "video-without-metadata");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
      runMediaCommand: async (command) => {
        mediaCommandCalls.push(command);

        if (command === "ffprobe") {
          return {
            code: 127,
            stdout: "",
            stderr: "ffprobe: not found",
          };
        }

        return {
          code: 0,
          stdout: "",
          stderr: "",
        };
      },
    });

    const rescanResponse = await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    expect(rescanResponse.statusCode).toBe(200);
    expect(rescanResponse.json()).toMatchObject({
      scanned: 1,
      inserted: 1,
    });

    const db = openDatabase(sqlitePath);
    const row = db
      .prepare(
        `
          SELECT duration_seconds, width, height, codec_name, format_name
          FROM videos
          WHERE relative_path = 'noprobe.mp4'
        `,
      )
      .get() as
      | {
          duration_seconds: number | null;
          width: number | null;
          height: number | null;
          codec_name: string | null;
          format_name: string | null;
        }
      | undefined;
    db.close();

    expect(row).toBeDefined();
    expect(row?.duration_seconds).toBeNull();
    expect(row?.width).toBeNull();
    expect(row?.height).toBeNull();
    expect(row?.codec_name).toBeNull();
    expect(row?.format_name).toBeNull();
  });

  it("malformed numeric ranges rejected (parseInt partial match)", async () => {
    const rootDir = await createVideoRoot();
    const sqlitePath = join(rootDir, "catalog.db");
    await writeVideo(rootDir, "clip.mp4", "0123456789");

    const app = buildServer({
      videoRootDir: rootDir,
      sqlitePath,
    });
    startedServers.push(app);

    await app.inject({
      method: "POST",
      url: "/api/index/rescan",
      headers: localOriginHeader,
      remoteAddress: "127.0.0.1",
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/videos?page=1&pageSize=1",
      remoteAddress: "127.0.0.1",
    });
    const videoId = listResponse.json().items[0].id as string;

    const malformedResponses = [
      { range: "bytes=0abc-3" },
      { range: "bytes=0-3xyz" },
      { range: "bytes=00-03" },
    ];

    for (const { range } of malformedResponses) {
      const response = await app.inject({
        method: "GET",
        url: `/api/videos/${videoId}/stream`,
        headers: { range },
        remoteAddress: "127.0.0.1",
      });
      expect(response.statusCode).toBe(416);
    }
  });
});
