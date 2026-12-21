import Fastify from "fastify";
import type { FastifyReply } from "fastify";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { URL } from "node:url";
import type Database from "better-sqlite3";
import { openDatabase, type ResumeRow, type VideoRow } from "./db.js";
import type { RootVideoCount } from "../../shared/src/api-types.js";
import { scanVideoDirectory } from "./video-indexer.js";

const isLoopbackAddress = (address: string) => {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
};

const isAllowedHostname = (hostname: string) => {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1"
  );
};

const parseHostHeaderHostname = (hostHeader: string) => {
  const host = hostHeader.split(",", 1)[0]?.trim().toLowerCase() ?? "";
  if (host.length === 0) {
    return "";
  }

  if (host.startsWith("[")) {
    const endBracketIndex = host.indexOf("]");
    if (endBracketIndex === -1) {
      return "";
    }

    return host.slice(1, endBracketIndex);
  }

  return host.split(":", 1)[0] ?? "";
};

const isAllowedHostHeader = (hostHeader: string) => {
  const hostname = parseHostHeaderHostname(hostHeader);
  return isAllowedHostname(hostname);
};

const isAllowedOrigin = (originHeader: string) => {
  try {
    const origin = new URL(originHeader);
    return isAllowedHostname(origin.hostname.toLowerCase());
  } catch {
    return false;
  }
};

type BuildServerOptions = {
  videoRootDirs?: string[];
  videoRootDir?: string;
  sqlitePath?: string;
  thumbnailCacheDir?: string;
  frontendDistDir?: string;
  runMediaCommand?: MediaCommandRunner;
};

type CatalogSortMode = "alphabetical" | "runtime" | "filedate";

type ConfigValidationOptions = {
  videoRootDirs?: string[];
  videoRootDir?: string;
};

type MediaCommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

type MediaCommandRunner = (
  command: string,
  args: string[],
) => Promise<MediaCommandResult>;

type VideoMetadata = {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  codecName: string | null;
  formatName: string | null;
};

type VideoListItem = {
  id: string;
  path: string;
  title: string;
  mtimeMs: number;
  sizeBytes: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  codecName: string | null;
  formatName: string | null;
  createdAt: string;
  updatedAt: string;
  tags: string[];
};

const TAG_SIDECAR_SUFFIX = ".localtube-tags.json";
const RESCAN_CONCURRENCY = 8;

const makeVideoLookupKey = (sourceRoot: string, relativePath: string) => {
  return JSON.stringify([sourceRoot, relativePath]);
};

const rowToVideo = (row: VideoRow, tags: string[]): VideoListItem => {
  return {
    id: row.id,
    path: row.relative_path,
    title: row.title,
    mtimeMs: row.mtime_ms,
    sizeBytes: row.size_bytes,
    durationSeconds: row.duration_seconds,
    width: row.width,
    height: row.height,
    codecName: row.codec_name,
    formatName: row.format_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    tags,
  };
};

const getVideoTagSidecarPath = (sourceRoot: string, relativePath: string) => {
  return join(sourceRoot, `${relativePath}${TAG_SIDECAR_SUFFIX}`);
};

const normalizeTags = (tags: string[]) => {
  const normalized = new Set<string>();

  for (const tag of tags) {
    const trimmed = tag.trim();
    if (trimmed.length === 0) {
      continue;
    }

    normalized.add(trimmed);
  }

  return Array.from(normalized).sort((a, b) => a.localeCompare(b));
};

const readVideoTagsFromSidecar = async (sidecarPath: string) => {
  try {
    const contents = await readFile(sidecarPath, "utf8");
    const parsed = JSON.parse(contents) as unknown;

    if (!Array.isArray(parsed)) {
      throw new TypeError("Tag sidecar file must contain an array of strings");
    }

    const tags = parsed.map((value) => {
      if (typeof value !== "string") {
        throw new TypeError("Tag sidecar file must contain an array of strings");
      }

      return value;
    });

    return normalizeTags(tags);
  } catch (error) {
    if (hasErrorCode(error) && error.code === "ENOENT") {
      return [];
    }

    throw error;
  }
};

const loadDiscoveryDetails = async (
  runMediaCommand: MediaCommandRunner,
  item: {
    id: string;
    sourceRoot: string;
    relativePath: string;
    title: string;
    mtimeMs: number;
    sizeBytes: number;
  },
) => {
  const sourcePath = join(item.sourceRoot, item.relativePath);

  try {
    const [metadata, tags] = await Promise.all([
      probeVideoMetadata(runMediaCommand, sourcePath),
      readVideoTagsFromSidecar(getVideoTagSidecarPath(item.sourceRoot, item.relativePath)),
    ]);

    return {
      identity: makeVideoLookupKey(item.sourceRoot, item.relativePath),
      metadata,
      tags,
    };
  } catch (error) {
    console.error(`[Scan] Failed to load metadata or tags for ${sourcePath}`, error);
    throw error;
  }
};

const writeVideoTagsToSidecar = async (
  sourceRoot: string,
  relativePath: string,
  tags: string[],
) => {
  const sidecarPath = getVideoTagSidecarPath(sourceRoot, relativePath);
  const normalizedTags = normalizeTags(tags);
  await writeFile(
    sidecarPath,
    `${JSON.stringify(normalizedTags, null, 2)}\n`,
    "utf8",
  );
  return normalizedTags;
};

const syncVideoTagsInDatabase = (
  db: Database.Database,
  videoId: string,
  tags: string[],
) => {
  db.prepare("DELETE FROM video_tags WHERE video_id = ?").run(videoId);

  if (tags.length === 0) {
    return;
  }

  const insertTag = db.prepare(
    "INSERT INTO video_tags (video_id, tag_name) VALUES (?, ?)",
  );
  for (const tag of tags) {
    insertTag.run(videoId, tag);
  }
};

const collectTagsByVideoId = (
  db: Database.Database,
  videoIds: string[],
) => {
  const tagsByVideoId = new Map<string, string[]>();
  if (videoIds.length === 0) {
    return tagsByVideoId;
  }

  const placeholders = videoIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `
        SELECT video_id, tag_name
        FROM video_tags
        WHERE video_id IN (${placeholders})
        ORDER BY video_id ASC, tag_name ASC
      `,
    )
    .all(...videoIds) as Array<{ video_id: string; tag_name: string }>;

  for (const videoId of videoIds) {
    tagsByVideoId.set(videoId, []);
  }

  for (const row of rows) {
    tagsByVideoId.get(row.video_id)?.push(row.tag_name);
  }

  return tagsByVideoId;
};

const getVideoTagsById = (db: Database.Database, videoId: string) => {
  const tagsByVideoId = collectTagsByVideoId(db, [videoId]);
  return tagsByVideoId.get(videoId) ?? [];
};

const hasErrorCode = (
  value: unknown,
): value is { code: string | number } => {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    (value as { code?: unknown }).code !== undefined
  );
};

const parsePositiveInt = (value: string | undefined, fallback: number) => {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }

  return parsed;
};

const parseCatalogSortMode = (value: string | undefined): CatalogSortMode => {
  if (value === "runtime") {
    return "runtime";
  }
  if (value === "filedate") {
    return "filedate";
  }

  return "alphabetical";
};

const isFiniteNonNegativeNumber = (value: unknown): value is number => {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
};

type ConfigSource = "option" | "env" | "default" | "none";

const getDatabasePath = (sqlitePath?: string) => {
  let source: ConfigSource;
  if (sqlitePath) {
    source = "option";
  } else if (process.env.LOCALTUBE_SQLITE_PATH) {
    source = "env";
  } else {
    source = "default";
  }
  const path =
    sqlitePath ??
    process.env.LOCALTUBE_SQLITE_PATH ??
    join(process.cwd(), "localtube.db");
  console.log(`[Config] LOCALTUBE_SQLITE_PATH: "${path}" (from ${source})`);
  return path;
};

const parseVideoRootDirs = (value: string | undefined) => {
  if (!value) {
    return [];
  }

  return value
    .split(/[,;]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
};

const getVideoRootDirs = (videoRootDirs?: string[], videoRootDir?: string) => {
  let source: ConfigSource;
  const optionValue = videoRootDirs ?? [];
  if (optionValue.length > 0) {
    source = "option";
  } else if (videoRootDir) {
    source = "option";
  } else if (process.env.LOCALTUBE_VIDEO_ROOTS) {
    source = "env";
  } else {
    source = "none";
  }

  let parsed: string[];
  if (optionValue.length > 0) {
    parsed = optionValue;
  } else if (videoRootDir) {
    parsed = [videoRootDir];
  } else {
    parsed = parseVideoRootDirs(process.env.LOCALTUBE_VIDEO_ROOTS);
  }

  const pathValue = parsed.length > 0 ? parsed.join(",") : undefined;
  console.log(`[Config] LOCALTUBE_VIDEO_ROOTS: "${pathValue}" (from ${source})`);
  return parsed;
};

export const validateServerConfig = (options: ConfigValidationOptions = {}) => {
  console.log("[Config] Validating server configuration...");
  const videoRootDirs = getVideoRootDirs(options.videoRootDirs, options.videoRootDir);
  if (videoRootDirs.length === 0) {
    throw new Error("LOCALTUBE_VIDEO_ROOTS must be configured before startup");
  }

  console.log("[Config] Server configuration valid. Ready to start.");
  return {
    videoRootDirs,
  };
};

const getThumbnailCacheDir = (thumbnailCacheDir?: string) => {
  let source: ConfigSource;
  if (thumbnailCacheDir) {
    source = "option";
  } else if (process.env.LOCALTUBE_THUMBNAIL_CACHE_DIR) {
    source = "env";
  } else {
    source = "default";
  }
  const path =
    thumbnailCacheDir ??
    process.env.LOCALTUBE_THUMBNAIL_CACHE_DIR ??
    join(process.cwd(), ".localtube-thumbnails");
  console.log(
    `[Config] LOCALTUBE_THUMBNAIL_CACHE_DIR: "${path}" (from ${source})`,
  );
  return path;
};

const getFrontendDistDir = (frontendDistDir?: string) => {
  let source: ConfigSource;
  if (frontendDistDir) {
    source = "option";
  } else if (process.env.LOCALTUBE_FRONTEND_DIST_DIR) {
    source = "env";
  } else {
    source = "default";
  }
  const path =
    frontendDistDir ??
    process.env.LOCALTUBE_FRONTEND_DIST_DIR ??
    resolve(process.cwd(), "../frontend/dist");
  console.log(
    `[Config] LOCALTUBE_FRONTEND_DIST_DIR: "${path}" (from ${source})`,
  );
  return path;
};

const getContentType = (path: string) => {
  const extension = extname(path).toLowerCase();
  switch (extension) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
};

const getVideoContentType = (path: string) => {
  const extension = extname(path).toLowerCase();
  switch (extension) {
    case ".mp4":
    case ".m4v":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mkv":
      return "video/x-matroska";
    case ".mov":
      return "video/quicktime";
    case ".avi":
      return "video/x-msvideo";
    case ".wmv":
      return "video/x-ms-wmv";
    case ".flv":
      return "video/x-flv";
    case ".mpg":
    case ".mpeg":
      return "video/mpeg";
    default:
      return "application/octet-stream";
  }
};

const defaultMediaCommandRunner: MediaCommandRunner = async (command, args) => {
  return await new Promise<MediaCommandResult>((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (error) => {
      resolve({
        code: 127,
        stdout,
        stderr: `${stderr}\n${error.message}`.trim(),
      });
    });

    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
};

const isToolUnavailable = (result: MediaCommandResult) => {
  return result.code === 127 || /not found|enoent/i.test(result.stderr);
};

const strictParseInt = (str: string): number | null => {
  if (!str || !/^\d+$/.test(str)) {
    return null;
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isFinite(num)) {
    return null;
  }
  // Reject leading zeros: '00' should not parse as valid
  if (String(num) !== str) {
    return null;
  }
  return num;
};

const parseRange = (headerValue: string, fileSize: number) => {
  if (!headerValue.startsWith("bytes=")) {
    return null;
  }

  const rangeValue = headerValue.slice("bytes=".length).trim();
  if (rangeValue.length === 0 || rangeValue.includes(",")) {
    return null;
  }

  const [rawStart, rawEnd] = rangeValue.split("-", 2);
  if (rawStart === undefined || rawEnd === undefined) {
    return null;
  }

  if (rawStart === "" && rawEnd === "") {
    return null;
  }

  if (rawStart === "") {
    const suffixLength = strictParseInt(rawEnd);
    if (suffixLength === null || suffixLength <= 0) {
      return null;
    }

    const start = Math.max(fileSize - suffixLength, 0);
    return { start, end: fileSize - 1 };
  }

  const start = strictParseInt(rawStart);
  if (start === null || start < 0 || start >= fileSize) {
    return null;
  }

  if (rawEnd === "") {
    return { start, end: fileSize - 1 };
  }

  const parsedEnd = strictParseInt(rawEnd);
  if (parsedEnd === null || parsedEnd < start) {
    return null;
  }

  return { start, end: Math.min(parsedEnd, fileSize - 1) };
};

const probeVideoMetadata = async (
  runMediaCommand: MediaCommandRunner,
  absolutePath: string,
): Promise<VideoMetadata | null> => {
  const result = await runMediaCommand("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    absolutePath,
  ]);

  if (result.code !== 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(result.stdout) as {
      format?: { duration?: string; format_name?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
      }>;
    };

    const videoStream = parsed.streams?.find(
      (stream) => stream.codec_type === "video",
    );
    const duration = parsed.format?.duration
      ? Number.parseFloat(parsed.format.duration)
      : null;

    return {
      durationSeconds:
        typeof duration === "number" && Number.isFinite(duration)
          ? duration
          : null,
      width: typeof videoStream?.width === "number" ? videoStream.width : null,
      height:
        typeof videoStream?.height === "number" ? videoStream.height : null,
      codecName: videoStream?.codec_name ?? null,
      formatName: parsed.format?.format_name ?? null,
    };
  } catch {
    return null;
  }
};

const upsertResume = (
  db: Database.Database,
  videoId: string,
  positionSeconds: number,
) => {
  const now = new Date().toISOString();
  db.prepare(
    `
      INSERT INTO resume_progress (video_id, position_seconds, updated_at)
      VALUES (@video_id, @position_seconds, @updated_at)
      ON CONFLICT(video_id) DO UPDATE SET
        position_seconds = excluded.position_seconds,
        updated_at = excluded.updated_at
    `,
  ).run({
    video_id: videoId,
    position_seconds: positionSeconds,
    updated_at: now,
  });
};

const rescanIntoDatabase = async (
  db: Database.Database,
  videoRootDirs: string[],
  runMediaCommand: MediaCommandRunner,
) => {
  const discovered: Array<{
    id: string;
    sourceRoot: string;
    relativePath: string;
    title: string;
    mtimeMs: number;
    sizeBytes: number;
  }> = [];
  for (const videoRootDir of videoRootDirs) {
    const rootDiscovered = await scanVideoDirectory(videoRootDir);
    discovered.push(
      ...rootDiscovered.map((item) => ({
        ...item,
        sourceRoot: videoRootDir,
      })),
    );
  }

  discovered.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const indexedAt = new Date().toISOString();
  const existingRows = db
    .prepare("SELECT source_root, relative_path FROM videos")
    .all() as Array<{
    source_root: string;
    relative_path: string;
  }>;
  const existingPaths = new Set(
    existingRows.map((row) => makeVideoLookupKey(row.source_root, row.relative_path)),
  );

  const metadataByPath = new Map<string, VideoMetadata | null>();
  const tagsByPath = new Map<string, string[]>();
  for (let index = 0; index < discovered.length; index += RESCAN_CONCURRENCY) {
    const batch = discovered.slice(index, index + RESCAN_CONCURRENCY);
    const batchDetails = await Promise.all(
      batch.map(async (item) => {
        const details = await loadDiscoveryDetails(runMediaCommand, item);
        return {
          ...details,
          item,
        };
      }),
    );

    for (const details of batchDetails) {
      metadataByPath.set(details.identity, details.metadata);
      tagsByPath.set(details.identity, details.tags);
    }
  }

  let inserted = 0;
  let updated = 0;

  const upsertStatement = db.prepare(
    `
      INSERT INTO videos (
        id,
        source_root,
        relative_path,
        title,
        mtime_ms,
        size_bytes,
        duration_seconds,
        width,
        height,
        codec_name,
        format_name,
        created_at,
        updated_at,
        last_indexed_at
      ) VALUES (
        @id,
        @source_root,
        @relative_path,
        @title,
        @mtime_ms,
        @size_bytes,
        @duration_seconds,
        @width,
        @height,
        @codec_name,
        @format_name,
        @created_at,
        @updated_at,
        @last_indexed_at
      )
      ON CONFLICT(id) DO UPDATE SET
        source_root = excluded.source_root,
        title = excluded.title,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        duration_seconds = excluded.duration_seconds,
        width = excluded.width,
        height = excluded.height,
        codec_name = excluded.codec_name,
        format_name = excluded.format_name,
        updated_at = excluded.updated_at,
        last_indexed_at = excluded.last_indexed_at
    `,
  );

  const transaction = db.transaction(() => {
    for (const item of discovered) {
      const identity = makeVideoLookupKey(item.sourceRoot, item.relativePath);
      const isExisting = existingPaths.has(identity);
      const metadata = metadataByPath.get(identity) ?? null;
      const payload = {
        id: item.id,
        source_root: item.sourceRoot,
        relative_path: item.relativePath,
        title: item.title,
        mtime_ms: item.mtimeMs,
        size_bytes: item.sizeBytes,
        duration_seconds: metadata?.durationSeconds ?? null,
        width: metadata?.width ?? null,
        height: metadata?.height ?? null,
        codec_name: metadata?.codecName ?? null,
        format_name: metadata?.formatName ?? null,
        created_at: indexedAt,
        updated_at: indexedAt,
        last_indexed_at: indexedAt,
      };

      upsertStatement.run(payload);
      syncVideoTagsInDatabase(db, item.id, tagsByPath.get(identity) ?? []);

      if (isExisting) {
        updated += 1;
      } else {
        inserted += 1;
      }
    }

    let deleted = 0;
    for (const videoRootDir of videoRootDirs) {
      const deleteResult = db
        .prepare("DELETE FROM videos WHERE source_root = ? AND last_indexed_at != ?")
        .run(videoRootDir, indexedAt);
      deleted += Number(deleteResult.changes);
    }

    return deleted;
  });

  const deleted = transaction();

  return {
    scanned: discovered.length,
    inserted,
    updated,
    deleted,
  };
};

export const buildServer = (options: BuildServerOptions = {}) => {
  const app = Fastify({ logger: false });
  const db = openDatabase(getDatabasePath(options.sqlitePath));
  const videoRootDirs = getVideoRootDirs(options.videoRootDirs, options.videoRootDir);
  const thumbnailCacheDir = getThumbnailCacheDir(options.thumbnailCacheDir);
  const frontendDistDir = getFrontendDistDir(options.frontendDistDir);
  const frontendRoot = resolve(frontendDistDir);
  const frontendIndexPath = join(frontendRoot, "index.html");
  const runMediaCommand = options.runMediaCommand ?? defaultMediaCommandRunner;
  const mutatingMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

  app.addHook("onRequest", async (request, reply) => {
    if (!isLoopbackAddress(request.ip)) {
      await reply.code(403).send({ error: "Loopback access only" });
      return;
    }

    const hostHeader = request.headers.host;
    if (typeof hostHeader !== "string" || !isAllowedHostHeader(hostHeader)) {
      await reply.code(403).send({ error: "Invalid host header" });
      return;
    }

    const method = request.method.toUpperCase();
    if (mutatingMethods.has(method)) {
      const originHeader = request.headers.origin;
      if (typeof originHeader === "string") {
        if (!isAllowedOrigin(originHeader)) {
          await reply.code(403).send({ error: "Origin not allowed" });
          return;
        }
      } else {
        // Allow non-browser clients (e.g., curl) on loopback for mutating endpoints.
        // Keep host authorization and loopback checks in place.
      }
    }
  });

  app.decorate("videoRootDirs", videoRootDirs);

  app.addHook("onClose", async () => {
    db.close();
  });

  app.get("/health", async () => ({ ok: true }));

  app.get("/api/videos", async (request) => {
    const query = request.query as {
      page?: string;
      pageSize?: string;
      q?: string;
      tags?: string;
      sort?: string;
    };
    const page = parsePositiveInt(query.page, 1);
    const pageSize = Math.min(parsePositiveInt(query.pageSize, 20), 100);
    const offset = (page - 1) * pageSize;
    const searchTerm = query.q?.trim() ?? "";
    const selectedTags = normalizeTags((query.tags ?? "").split(","));
    const sortMode = parseCatalogSortMode(query.sort);

    const whereConditions: string[] = [];
    const bindings: Record<string, string | number> = {};
    if (searchTerm.length > 0) {
      whereConditions.push("title LIKE @q");
      bindings.q = `%${searchTerm}%`;
    }

    if (selectedTags.length > 0) {
      const tagPlaceholders = selectedTags.map((_, index) => `@tag${index}`);
      for (const [index, tag] of selectedTags.entries()) {
        bindings[`tag${index}`] = tag;
      }
      bindings.requiredTagCount = selectedTags.length;
      whereConditions.push(`
        id IN (
          SELECT video_id
          FROM video_tags
          WHERE tag_name IN (${tagPlaceholders.join(", ")})
          GROUP BY video_id
          HAVING COUNT(DISTINCT tag_name) = @requiredTagCount
        )
      `);
    }

    const whereClause =
      whereConditions.length > 0
        ? `WHERE ${whereConditions.join(" AND ")}`
        : "";
    const orderByClause =
      sortMode === "runtime"
        ? "ORDER BY duration_seconds IS NULL ASC, duration_seconds DESC, title ASC, relative_path ASC"
        : sortMode === "filedate"
          ? "ORDER BY mtime_ms DESC, title ASC, relative_path ASC"
          : "ORDER BY title ASC, relative_path ASC";

    const totalRow = db
      .prepare(`SELECT COUNT(*) as total FROM videos ${whereClause}`)
      .get(bindings) as { total: number };
    const rows = db
      .prepare(
        `
          SELECT id, relative_path, title, mtime_ms, size_bytes, duration_seconds, width, height, codec_name, format_name, created_at, updated_at, last_indexed_at
          FROM videos
          ${whereClause}
          ${orderByClause}
          LIMIT @limit OFFSET @offset
        `,
      )
      .all({ ...bindings, limit: pageSize, offset }) as VideoRow[];
    const tagsByVideoId = collectTagsByVideoId(
      db,
      rows.map((row) => row.id),
    );

    return {
      page,
      pageSize,
      total: totalRow.total,
      items: rows.map((row) => rowToVideo(row, tagsByVideoId.get(row.id) ?? [])),
    };
  });

  app.get("/api/videos/:id", async (request, reply) => {
    const params = request.params as { id: string };
    const row = db
      .prepare(
        `
          SELECT id, source_root, relative_path, title, mtime_ms, size_bytes, duration_seconds, width, height, codec_name, format_name, created_at, updated_at, last_indexed_at
          FROM videos
          WHERE id = ?
        `,
      )
      .get(params.id) as VideoRow | undefined;

    if (!row) {
      return reply.code(404).send({ error: "Video not found" });
    }

    return {
      ...rowToVideo(row, getVideoTagsById(db, row.id)),
      fullPath: resolve(row.source_root, row.relative_path),
    };
  });

  app.get("/api/videos/:id/tags", async (request, reply) => {
    const params = request.params as { id: string };
    const videoExists = db
      .prepare("SELECT id FROM videos WHERE id = ?")
      .get(params.id) as { id: string } | undefined;

    if (!videoExists) {
      return reply.code(404).send({ error: "Video not found" });
    }

    return {
      videoId: params.id,
      tags: getVideoTagsById(db, params.id),
    };
  });

  app.put("/api/videos/:id/tags", async (request, reply) => {
    const params = request.params as { id: string };
    const body = request.body as { tags?: unknown };

    if (!Array.isArray(body?.tags) || body.tags.some((value) => typeof value !== "string")) {
      return reply.code(400).send({ error: "tags must be an array of strings" });
    }

    const videoRow = db
      .prepare("SELECT id, source_root, relative_path FROM videos WHERE id = ?")
      .get(params.id) as
      | { id: string; source_root: string; relative_path: string }
      | undefined;

    if (!videoRow) {
      return reply.code(404).send({ error: "Video not found" });
    }

    const normalizedTags = normalizeTags(body.tags);
    const previousTags = getVideoTagsById(db, videoRow.id);

    try {
      db.transaction(() => {
        syncVideoTagsInDatabase(db, videoRow.id, normalizedTags);
      })();
      await writeVideoTagsToSidecar(
        videoRow.source_root,
        videoRow.relative_path,
        normalizedTags,
      );
    } catch (error) {
      console.error(
        `[Tags] Failed to persist tags for ${join(videoRow.source_root, videoRow.relative_path)}`,
        error,
      );

      try {
        db.transaction(() => {
          syncVideoTagsInDatabase(db, videoRow.id, previousTags);
        })();
      } catch (restoreError) {
        console.error(
          `[Tags] Failed to restore previous tags for ${join(videoRow.source_root, videoRow.relative_path)}`,
          restoreError,
        );
      }

      return reply.code(500).send({ error: "Failed to update tags" });
    }

    return reply.code(200).send({
      videoId: videoRow.id,
      tags: normalizedTags,
    });
  });

  app.post("/api/index/rescan", async (_request, reply) => {
    if (videoRootDirs.length === 0) {
      return reply
        .code(400)
        .send({ error: "LOCALTUBE_VIDEO_ROOTS is not configured" });
    }

    try {
      const result = await rescanIntoDatabase(
        db,
        videoRootDirs,
        runMediaCommand,
      );
      return reply.code(200).send(result);
    } catch {
      return reply.code(500).send({
        error: "Failed to scan video directory",
        code: "VIDEO_SCAN_FAILED",
      });
    }
  });

  app.get("/api/index/roots", async () => {
    const rows = db
      .prepare(
        `
          SELECT source_root, COUNT(*) as video_count
          FROM videos
          GROUP BY source_root
        `,
      )
      .all() as Array<{ source_root: string; video_count: number }>;

    const countByRoot = new Map<string, number>();
    for (const row of rows) {
      countByRoot.set(row.source_root, row.video_count);
    }

    const configuredItems: RootVideoCount[] = videoRootDirs.map((root) => ({
      root,
      videoCount: countByRoot.get(root) ?? 0,
    }));
    const configuredRootSet = new Set(videoRootDirs);

    const indexedOnlyItems: RootVideoCount[] = rows
      .filter((row) => !configuredRootSet.has(row.source_root))
      .map((row) => ({
        root: row.source_root,
        videoCount: row.video_count,
      }));

    return {
      items: [...configuredItems, ...indexedOnlyItems]
        .sort((a, b) => a.root.localeCompare(b.root)),
    };
  });

  app.get("/api/index/tags", async () => {
    const rows = db
      .prepare(
        `
          SELECT tag_name, COUNT(DISTINCT video_id) as video_count
          FROM video_tags
          GROUP BY tag_name
          ORDER BY tag_name ASC
        `,
      )
      .all() as Array<{ tag_name: string; video_count: number }>;

    return {
      items: rows.map((row) => ({
        tag: row.tag_name,
        videoCount: row.video_count,
      })),
    };
  });

  app.get("/api/videos/:id/resume", async (request, reply) => {
    const params = request.params as { id: string };
    const videoExists = db
      .prepare("SELECT id FROM videos WHERE id = ?")
      .get(params.id) as { id: string } | undefined;

    if (!videoExists) {
      return reply.code(404).send({ error: "Video not found" });
    }

    const row = db
      .prepare(
        "SELECT video_id, position_seconds, updated_at FROM resume_progress WHERE video_id = ?",
      )
      .get(params.id) as ResumeRow | undefined;

    if (!row) {
      return reply
        .code(200)
        .send({ videoId: params.id, positionSeconds: 0, updatedAt: null });
    }

    return {
      videoId: row.video_id,
      positionSeconds: row.position_seconds,
      updatedAt: row.updated_at,
    };
  });

  app.put("/api/videos/:id/resume", async (request, reply) => {
    const params = request.params as { id: string };
    const body = request.body as { positionSeconds?: unknown };

    if (!isFiniteNonNegativeNumber(body?.positionSeconds)) {
      return reply.code(400).send({
        error: "positionSeconds must be a finite non-negative number",
      });
    }

    const videoExists = db
      .prepare("SELECT id FROM videos WHERE id = ?")
      .get(params.id) as { id: string } | undefined;

    if (!videoExists) {
      return reply.code(404).send({ error: "Video not found" });
    }

    upsertResume(db, params.id, body.positionSeconds);
    const row = db
      .prepare(
        "SELECT video_id, position_seconds, updated_at FROM resume_progress WHERE video_id = ?",
      )
      .get(params.id) as ResumeRow;

    return reply.code(200).send({
      videoId: row.video_id,
      positionSeconds: row.position_seconds,
      updatedAt: row.updated_at,
    });
  });

  app.get("/api/videos/:id/stream", async (request, reply) => {
    if (videoRootDirs.length === 0) {
      return reply
        .code(400)
        .send({ error: "LOCALTUBE_VIDEO_ROOTS is not configured" });
    }

    const params = request.params as { id: string };
    const row = db
      .prepare("SELECT source_root, relative_path, size_bytes FROM videos WHERE id = ?")
      .get(params.id) as
      { source_root: string; relative_path: string; size_bytes: number } | undefined;

    if (!row) {
      return reply.code(404).send({ error: "Video not found" });
    }

    const absolutePath = join(row.source_root, row.relative_path);
    const videoContentType = getVideoContentType(row.relative_path);
    const rangeHeader = request.headers.range;

    if (!rangeHeader || typeof rangeHeader !== "string") {
      reply.code(200);
      reply.header("content-type", videoContentType);
      reply.header("accept-ranges", "bytes");
      reply.header("content-length", String(row.size_bytes));
      return reply.send(createReadStream(absolutePath));
    }

    const parsedRange = parseRange(rangeHeader, row.size_bytes);
    if (!parsedRange) {
      return reply
        .code(416)
        .header("content-range", `bytes */${row.size_bytes}`)
        .send();
    }

    const contentLength = parsedRange.end - parsedRange.start + 1;
    reply.code(206);
    reply.header("content-type", videoContentType);
    reply.header("accept-ranges", "bytes");
    reply.header(
      "content-range",
      `bytes ${parsedRange.start}-${parsedRange.end}/${row.size_bytes}`,
    );
    reply.header("content-length", String(contentLength));
    return reply.send(
      createReadStream(absolutePath, {
        start: parsedRange.start,
        end: parsedRange.end,
      }),
    );
  });

  app.get("/api/videos/:id/thumbnail", async (request, reply) => {
    if (videoRootDirs.length === 0) {
      return reply
        .code(400)
        .send({ error: "LOCALTUBE_VIDEO_ROOTS is not configured" });
    }

    const params = request.params as { id: string };
    const row = db
      .prepare("SELECT id, source_root, relative_path, mtime_ms FROM videos WHERE id = ?")
      .get(params.id) as
      { id: string; source_root: string; relative_path: string; mtime_ms: number } | undefined;

    if (!row) {
      return reply.code(404).send({ error: "Video not found" });
    }

    await mkdir(thumbnailCacheDir, { recursive: true });
    const thumbnailPath = join(
      thumbnailCacheDir,
      `${row.id}-${row.mtime_ms}.jpg`,
    );

    try {
      await access(thumbnailPath);
      reply.code(200);
      reply.header("content-type", "image/jpeg");
      return reply.send(createReadStream(thumbnailPath));
    } catch {
      const sourcePath = join(row.source_root, row.relative_path);
      const ffmpegResult = await runMediaCommand("ffmpeg", [
        "-y",
        "-i",
        sourcePath,
        "-ss",
        "00:00:01",
        "-vframes",
        "1",
        thumbnailPath,
      ]);

      if (ffmpegResult.code !== 0) {
        if (isToolUnavailable(ffmpegResult)) {
          return reply.code(503).send({
            error: "ffmpeg is not available",
            code: "MEDIA_TOOL_UNAVAILABLE",
          });
        }
        return reply.code(500).send({ error: "Failed to generate thumbnail" });
      }

      reply.code(200);
      reply.header("content-type", "image/jpeg");
      return reply.send(createReadStream(thumbnailPath));
    }
  });

  const sendFrontendFile = async (requestPath: string, reply: FastifyReply) => {
    const normalized = requestPath.replace(/^\/+/, "");
    const requestedPath = normalized.length > 0 ? normalized : "index.html";
    const absolutePath = resolve(frontendRoot, requestedPath);
    const isUnderFrontendRoot =
      absolutePath === frontendRoot ||
      absolutePath.startsWith(`${frontendRoot}/`);

    if (!isUnderFrontendRoot) {
      return reply.code(403).send({ error: "Forbidden" });
    }

    try {
      const fileInfo = await stat(absolutePath);
      if (!fileInfo.isFile()) {
        throw new Error("not-a-file");
      }

      reply.header("content-type", getContentType(absolutePath));
      return reply.send(createReadStream(absolutePath));
    } catch {
      const indexInfo = await stat(frontendIndexPath);
      if (!indexInfo.isFile()) {
        return reply.code(503).send({
          error: "Frontend build is unavailable. Run npm run build first.",
        });
      }

      reply.header("content-type", "text/html; charset=utf-8");
      return reply.send(createReadStream(frontendIndexPath));
    }
  };

  app.get("/", async (_request, reply) => {
    return sendFrontendFile("index.html", reply);
  });

  app.get("/*", async (request, reply) => {
    const params = request.params as { "*"?: string };
    const path = params["*"] ?? "";

    if (path.startsWith("api/")) {
      return reply.code(404).send({ error: "Not found" });
    }

    return sendFrontendFile(path, reply);
  });

  return app;
};

export const startServer = async (app = buildServer(), port = 3000) => {
  console.log("[Server] Starting backend on 127.0.0.1...");
  await app.listen({ port, host: "127.0.0.1" });
  console.log(`[Server] LocalTube running → http://localhost:${port}`);
  return app;
};
