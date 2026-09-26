import { promises as fs } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import safeRegex from "safe-regex2";
import sharp from "sharp";
import {
  assertContainedPath,
  isExcludedProjectPath,
  normalizeProjectPath,
  projectFsPath
} from "../security/paths.js";

const BINARY_EXTENSIONS = new Set([
  ".avif", ".gif", ".gz", ".ico", ".jpeg", ".jpg", ".mp3", ".mp4", ".pdf",
  ".png", ".tar", ".ttf", ".wasm", ".webm", ".webp", ".woff", ".woff2", ".zip"
]);
const MAX_READ_LINE_CODE_POINTS = 10_000;
const MAX_READ_CONTENT_CODE_POINTS = 100_000;
const LINE_TRUNCATION_MARKER = " ... [line truncated]";
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_IMAGE_EDGE = 2_048;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface GrepLine {
  line: number;
  text: string;
}

export interface GrepMatch extends GrepLine {
  path: string;
  before: GrepLine[];
  after: GrepLine[];
}

export type ImageMediaType = "image/png" | "image/jpeg";
export interface WorkspaceImageAttachment {
  path: string;
  media_type: ImageMediaType;
  data: Buffer;
}

export interface WorkspaceFileRead {
  result: unknown;
  image?: WorkspaceImageAttachment;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (point) => point.codePointAt(0)!);
  const rightPoints = Array.from(right, (point) => point.codePointAt(0)!);
  const sharedLength = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) return leftPoints[index]! - rightPoints[index]!;
  }
  return leftPoints.length - rightPoints.length;
}

function truncateLine(value: string): { content: string; truncated: boolean } {
  const prefix: string[] = [];
  for (const point of value) {
    if (prefix.length === MAX_READ_LINE_CODE_POINTS) {
      return { content: prefix.join("") + LINE_TRUNCATION_MARKER, truncated: true };
    }
    prefix.push(point);
  }
  return { content: value, truncated: false };
}

function isText(buffer: Buffer, filePath: string): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase()) || buffer.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function imageFormat(header: Buffer): "png" | "jpeg" | undefined {
  if (header.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "png";
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "jpeg";
  return undefined;
}

export class Workspace {
  constructor(readonly root: string) {}

  private async fileTarget(raw: string, existing: boolean): Promise<{ project: string; fsPath: string }> {
    const project = normalizeProjectPath(raw, false);
    if (isExcludedProjectPath(project)) throw new Error("Path targets an excluded location.");
    const fsPath = projectFsPath(this.root, project);
    await assertContainedPath(this.root, fsPath, !existing);
    return { project, fsPath };
  }

  private textResult(project: string, buffer: Buffer, offset: number, limit: number): {
    path: string;
    content: string;
    totalLines: number;
    truncated: boolean;
    nextOffset?: number;
  } {
    if (!isText(buffer, project)) throw new Error(`Cannot read binary file "${project}".`);
    const lines = buffer.toString("utf8").split("\n");
    const start = offset - 1;
    const end = Math.min(lines.length, start + limit);
    const output: string[] = [];
    let contentLength = 0;
    let nextLine = start;
    let lineTruncated = false;
    for (let index = start; index < end; index += 1) {
      const formatted = truncateLine(lines[index]!);
      const entry = `${index + 1}: ${formatted.content}`;
      const followingOffset = index + 2;
      const continuation = followingOffset <= lines.length
        ? `[truncated; continue with offset ${followingOffset}]`
        : undefined;
      const entryLength = codePointLength(entry) + (output.length > 0 ? 1 : 0);
      const continuationLength = continuation ? codePointLength(continuation) + 1 : 0;
      if (contentLength + entryLength + continuationLength > MAX_READ_CONTENT_CODE_POINTS) break;
      output.push(entry);
      contentLength += entryLength;
      lineTruncated ||= formatted.truncated;
      nextLine = index + 1;
    }
    const hasRemainingLines = nextLine < lines.length;
    if (hasRemainingLines) output.push(`[truncated; continue with offset ${nextLine + 1}]`);
    return {
      path: project,
      content: output.join("\n"),
      totalLines: lines.length,
      truncated: lineTruncated || hasRemainingLines,
      ...(hasRemainingLines ? { nextOffset: nextLine + 1 } : {})
    };
  }

  async readText(raw: string, offset = 1, limit = 2_000): Promise<{
    path: string;
    content: string;
    totalLines: number;
    truncated: boolean;
    nextOffset?: number;
  }> {
    const { project, fsPath } = await this.fileTarget(raw, true);
    return this.textResult(project, await fs.readFile(fsPath), offset, limit);
  }

  async readFile(raw: string, offset = 1, limit = 2_000): Promise<WorkspaceFileRead> {
    const { project, fsPath } = await this.fileTarget(raw, true);
    const handle = await fs.open(fsPath, "r");
    let buffer: Buffer;
    let format: "png" | "jpeg" | undefined;
    try {
      const header = Buffer.alloc(PNG_SIGNATURE.length);
      await handle.read(header, 0, header.length, 0);
      format = imageFormat(header);
      if (format && (await handle.stat()).size > MAX_IMAGE_BYTES) {
        throw new Error(`Image "${project}" exceeds the 10 MiB source size limit.`);
      }
      buffer = await handle.readFile();
    } finally {
      await handle.close();
    }
    if (!format) return { result: this.textResult(project, buffer, offset, limit) };
    if (buffer.byteLength > MAX_IMAGE_BYTES) throw new Error(`Image "${project}" exceeds the 10 MiB source size limit.`);

    const input = sharp(buffer, { failOn: "warning", limitInputPixels: MAX_IMAGE_PIXELS });
    const source = await input.metadata();
    if (source.format !== format || !source.width || !source.height) {
      throw new Error(`Image "${project}" is not a valid PNG or JPEG.`);
    }
    if (source.width > MAX_IMAGE_PIXELS / source.height) {
      throw new Error(`Image "${project}" exceeds the 40000000 pixel limit.`);
    }
    let processed = input.autoOrient().resize({
      width: MAX_IMAGE_EDGE,
      height: MAX_IMAGE_EDGE,
      fit: "inside",
      withoutEnlargement: true
    });
    processed = format === "png"
      ? processed.png({ compressionLevel: 9, adaptiveFiltering: true })
      : processed.jpeg({ quality: 85 });
    const output = await processed.toBuffer({ resolveWithObject: true });
    if (output.data.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`Processed image "${project}" exceeds the 10 MiB size limit.`);
    }
    const mediaType: ImageMediaType = format === "png" ? "image/png" : "image/jpeg";
    return {
      result: {
        path: project,
        metadata: {
          source: { mediaType, width: source.width, height: source.height, sizeBytes: buffer.byteLength },
          processed: {
            mediaType,
            width: output.info.width,
            height: output.info.height,
            sizeBytes: output.data.byteLength
          }
        }
      },
      image: { path: project, media_type: mediaType, data: output.data }
    };
  }

  async writeText(raw: string, content: string): Promise<{ path: string; bytes: number }> {
    const { project, fsPath } = await this.fileTarget(raw, false);
    await fs.mkdir(path.dirname(fsPath), { recursive: true });
    await assertContainedPath(this.root, path.dirname(fsPath));
    await fs.writeFile(fsPath, content, "utf8");
    return { path: project, bytes: Buffer.byteLength(content) };
  }

  async writeBuffer(raw: string, content: Buffer): Promise<{ path: string; bytes: number }> {
    const { project, fsPath } = await this.fileTarget(raw, false);
    await fs.mkdir(path.dirname(fsPath), { recursive: true });
    await assertContainedPath(this.root, path.dirname(fsPath));
    await fs.writeFile(fsPath, content);
    return { path: project, bytes: content.byteLength };
  }

  async editText(raw: string, context: string, replacement: string): Promise<{
    path: string;
    replacements: 1;
  }> {
    const { project, fsPath } = await this.fileTarget(raw, true);
    const buffer = await fs.readFile(fsPath);
    if (!isText(buffer, project)) throw new Error(`Cannot edit binary file "${project}".`);
    const content = buffer.toString("utf8");
    const first = content.indexOf(context);
    if (first < 0) {
      throw new Error(
        `Exact context was not found in "${project}". Re-read the file and provide its current exact text as context.`
      );
    }
    if (content.indexOf(context, first + 1) >= 0) {
      throw new Error(
        `Exact context must match exactly once in "${project}", but multiple matches were found. ` +
        "Include more surrounding context to make the match unique."
      );
    }
    await fs.writeFile(
      fsPath,
      `${content.slice(0, first)}${replacement}${content.slice(first + context.length)}`,
      "utf8"
    );
    return { path: project, replacements: 1 };
  }

  async deleteFile(raw: string): Promise<{ path: string }> {
    const { project, fsPath } = await this.fileTarget(raw, true);
    const stat = await fs.lstat(fsPath);
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error("Path is not a file.");
    await fs.unlink(fsPath);
    return { path: project };
  }

  private async walk(directory: string, prefix = ""): Promise<string[]> {
    await assertContainedPath(this.root, directory);
    const output: string[] = [];
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const project = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isExcludedProjectPath(project) || entry.isSymbolicLink()) continue;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) output.push(...(await this.walk(child, project)));
      else if (entry.isFile()) output.push(project);
    }
    return output.sort(compareCodePoints);
  }

  async list(raw?: string): Promise<string[]> {
    const project = normalizeProjectPath(raw, true);
    if (project && isExcludedProjectPath(project)) throw new Error("Path is excluded.");
    const directory = projectFsPath(this.root, project);
    const stat = await fs.stat(directory).catch(() => null);
    if (!stat?.isDirectory()) throw new Error("Search root is not a directory.");
    return this.walk(directory, project);
  }

  async glob(pattern: string, raw?: string): Promise<{ paths: string[]; truncated: boolean }> {
    const files = await this.list(raw);
    const matcher = picomatch(pattern, { basename: !pattern.includes("/"), dot: true });
    const matched = files.filter((file) => matcher(!pattern.includes("/") ? path.posix.basename(file) : file));
    return { paths: matched.slice(0, 100), truncated: matched.length > 100 };
  }

  async grep(
    pattern: string,
    options: {
      path?: string;
      glob?: string;
      ignoreCase?: boolean;
      context?: number;
    }
  ): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
    if (!safeRegex(pattern)) throw new Error("Search pattern is not a safe regular expression.");
    const regex = new RegExp(pattern, options.ignoreCase ? "i" : undefined);
    const selected = options.glob ? await this.glob(options.glob, options.path) : undefined;
    const files = selected?.paths ?? await this.list(options.path);
    const matches: GrepMatch[] = [];
    for (const file of files) {
      const buffer = await fs.readFile(projectFsPath(this.root, file));
      if (!isText(buffer, file)) continue;
      const lines = buffer.toString("utf8").split("\n");
      regex.lastIndex = 0;
      for (const [index, line] of lines.entries()) {
        regex.lastIndex = 0;
        if (!regex.test(line)) continue;
        if (matches.length === 100) return { matches, truncated: true };
        const beforeStart = Math.max(0, index - (options.context ?? 0));
        const afterEnd = Math.min(lines.length, index + 1 + (options.context ?? 0));
        matches.push({
          path: file,
          line: index + 1,
          text: line,
          before: lines.slice(beforeStart, index).map((text, contextIndex) => ({
            line: beforeStart + contextIndex + 1,
            text
          })),
          after: lines.slice(index + 1, afterEnd).map((text, contextIndex) => ({
            line: index + contextIndex + 2,
            text
          }))
        });
      }
    }
    return { matches, truncated: selected?.truncated ?? false };
  }

  async sourceEntries(): Promise<Array<{ path: string; data: Buffer }>> {
    const entries = [];
    for (const file of await this.list()) {
      entries.push({ path: file, data: await fs.readFile(projectFsPath(this.root, file)) });
    }
    return entries;
  }
}
