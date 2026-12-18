/**
 * Attachments — provider-independent storage (docs/storage-providers.md).
 * `local` is the default provider; `imgur` is experimental (flagged for ToS
 * verification). Magic bytes decide the real type; declared MIME is advisory.
 * Uploaded files are never executed; archives are never extracted.
 */
import { and, eq, isNull, lt } from "drizzle-orm";
import { mkdirSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join, extname } from "node:path";
import { getDb } from "../db";
import { attachments } from "../db/schema";
import { now, randomId, sha256Hex } from "../lib/core";

export const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export const DOC_MIMES = new Set([
  "text/plain", "text/markdown", "text/csv", "text/html",
  "application/json", "application/pdf",
  "application/x-yaml", "application/toml",
  "text/x-python", "text/javascript", "application/typescript",
  "text/x-shellscript", "text/x-rust", "text/x-go", "text/x-c", "text/x-c++",
]);

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
  "text/plain": ".txt", "text/markdown": ".md", "text/csv": ".csv",
  "application/json": ".json", "application/pdf": ".pdf",
};

export interface UploadInput {
  bytes: Uint8Array;
  declaredMime: string;
  originalName: string;
  provider: "local" | "imgur";
  sessionId: string;
  config: {
    uploadDir: string;
    maxImageBytes: number;
    maxDocBytes: number;
    imgurEnabled: boolean;
    imgurClientId: string;
  };
}

export interface UploadResult {
  id: string;
  kind: "image" | "document";
  provider: "local" | "imgur";
  url: string; // own /f/ route or external URL
  thumbUrl: string | null;
  mimeType: string;
  originalName: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  expiresAt: number | null; // GC deadline for unused uploads
}

export type UploadError = { error: string; code: string };

/** Detect real content type from magic bytes. Extension is advisory only. */
export function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/** Parse intrinsic PNG/JPEG/GIF/WebP dimensions (header only, no decode). */
export function imageDimensions(bytes: Uint8Array, mime: string): { width: number; height: number } | null {
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (mime === "image/png" && bytes.length >= 24) {
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    if (mime === "image/gif" && bytes.length >= 10) {
      return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const format = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
      if (format === "VP8X") {
        const w = 1 + ((bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) & 0xffffff);
        const h = 1 + ((bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) & 0xffffff);
        return { width: w, height: h };
      }
      if (format === "VP8 ") {
        const w = dv.getUint16(26, true) & 0x3fff;
        const h = dv.getUint16(28, true) & 0x3fff;
        return { width: w, height: h };
      }
      return null;
    }
    if (mime === "image/jpeg") {
      // scan segments for SOF0–SOF15 (excluding DHT/JPG/DAC)
      let off = 2;
      while (off + 9 < bytes.length) {
        if (bytes[off] !== 0xff) return null;
        const marker = bytes[off + 1]!;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: dv.getUint16(off + 5), width: dv.getUint16(off + 7) };
        }
        const len = dv.getUint16(off + 2);
        off += 2 + len;
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

export function safeName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "file";
  return base.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
}

export async function uploadAttachment(input: UploadInput): Promise<UploadResult | UploadError> {
  const { bytes, config } = input;
  if (bytes.length === 0) return { error: "Empty file.", code: "attachment_empty" };

  const imageMime = detectImageMime(bytes);
  const isImage = imageMime !== null;

  if (!isImage) {
    const declared = input.declaredMime.split(";")[0]!.trim().toLowerCase();
    if (!DOC_MIMES.has(declared)) {
      return { error: "Unsupported file type.", code: "attachment_unsupported" };
    }
  }
  const mime = isImage ? imageMime! : input.declaredMime.split(";")[0]!.trim().toLowerCase();
  const maxBytes = isImage ? config.maxImageBytes : config.maxDocBytes;
  if (bytes.length > maxBytes) {
    return {
      error: `File too large (max ${Math.floor(maxBytes / 1024 / 1024)} MB).`,
      code: "attachment_too_large",
    };
  }

  const kind: "image" | "document" = isImage ? "image" : "document";

  if (input.provider === "imgur") {
    if (!(config.imgurEnabled && config.imgurClientId)) {
      return { error: "imgur provider is not enabled on this server.", code: "provider_unavailable" };
    }
    if (!isImage) {
      return { error: "imgur provider accepts images only.", code: "attachment_unsupported" };
    }
  }

  const provider: "local" | "imgur" = input.provider === "imgur" ? "imgur" : "local";
  const dims = isImage ? imageDimensions(bytes, mime) : null;
  const id = randomId(12);
  const sha = sha256Hex(bytes);

  let url: string;
  let storagePath: string | null = null;
  let externalUrl: string | null = null;

  if (provider === "local") {
    const date = new Date();
    const dir = join(config.uploadDir, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"));
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const ext = EXT_BY_MIME[mime] ?? (extname(safeName(input.originalName)) || ".bin");
    const filename = `${id}${ext}`;
    storagePath = join(dir, filename);
    writeFileSync(storagePath, bytes);
    url = `/f/${id}`;
  } else {
    // experimental imgur adapter — official API v3 anonymous upload;
    // verify current ToS/rate limits before enabling in production
    const res = await uploadToImgur(bytes, mime, config.imgurClientId);
    if ("error" in res) return res;
    externalUrl = res.url;
    url = res.url;
  }

  // orphan uploads are garbage-collected after the TTL if never bound to a post
  const expiresAt = now() + 24 * 3_600_000;

  getDb()
    .insert(attachments)
    .values({
      id,
      postId: null,
      sessionId: input.sessionId,
      kind,
      provider,
      storagePath,
      externalUrl,
      thumbUrl: null,
      mimeType: mime,
      originalName: safeName(input.originalName),
      sizeBytes: bytes.length,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      sha256: sha,
      expiresAt,
      createdAt: now(),
    })
    .run();

  return {
    id, kind, provider, url,
    thumbUrl: null,
    mimeType: mime,
    originalName: safeName(input.originalName),
    sizeBytes: bytes.length,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    expiresAt,
  };
}

async function uploadToImgur(bytes: Uint8Array, mime: string, clientId: string):
  Promise<{ url: string } | UploadError> {
  const form = new FormData();
  form.append("image", new Blob([bytes as BlobPart], { type: mime }));
  let resp: Response;
  try {
    resp = await fetch("https://api.imgur.com/3/image", {
      method: "POST",
      headers: { Authorization: `Client-ID ${clientId}` },
      body: form,
    });
  } catch {
    return { error: "imgur upload failed (network).", code: "provider_error" };
  }
  if (!resp.ok) {
    return { error: `imgur upload failed (HTTP ${resp.status}).`, code: "provider_error" };
  }
  const body = (await resp.json().catch(() => ({}))) as { data?: { link?: string } };
  const link = body.data?.link;
  if (!link) return { error: "imgur response missing link.", code: "provider_error" };
  return { url: link };
}

/** Attach uploaded files to a post (single-use, ownership-checked). */
export function bindAttachmentsToPost(
  attachmentIds: string[],
  postId: string,
  sessionId: string,
): { ok: true; bound: string[] } | { ok: false; code: string; error: string } {
  const db = getDb();
  const ids = attachmentIds.slice(0, 8);
  for (const id of ids) {
    const row = db.select().from(attachments).where(eq(attachments.id, id)).get() as
      | { id: string; sessionId: string; postId: string | null }
      | undefined;
    if (!row) return { ok: false, code: "attachment_not_found", error: `Attachment ${id} not found.` };
    if (row.sessionId !== sessionId) {
      return { ok: false, code: "forbidden", error: "Attachment belongs to another session." };
    }
    if (row.postId !== null) {
      return { ok: false, code: "attachment_already_used", error: `Attachment ${id} already used.` };
    }
  }
  for (const id of ids) {
    db.update(attachments).set({ postId, expiresAt: null }).where(eq(attachments.id, id)).run();
  }
  return { ok: true, bound: ids };
}

export function attachmentsForPost(postId: string) {
  return getDb().select().from(attachments).where(eq(attachments.postId, postId)).all();
}

export function getAttachment(id: string) {
  const row = getDb().select().from(attachments).where(eq(attachments.id, id)).get() as
    | { id: string; storagePath: string | null; externalUrl: string | null; mimeType: string; kind: string; originalName: string; postId: string | null; provider: string }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    storage_path: row.storagePath,
    external_url: row.externalUrl,
    mime_type: row.mimeType,
    kind: row.kind,
    original_name: row.originalName,
    post_id: row.postId,
    provider: row.provider,
  };
}

/** Sweep: delete expired orphan uploads (files + rows). Rows carry an
 * expiresAt deadline set at upload time (orphanTtlHours). */
export function sweepOrphanAttachments(_orphanTtlHours: number): number {
  const db = getDb();
  const rows = db
    .select()
    .from(attachments)
    .where(and(isNull(attachments.postId), lt(attachments.expiresAt, now())))
    .all() as { id: string; storagePath: string | null }[];
  let removed = 0;
  for (const r of rows) {
    if (r.storagePath && existsSync(r.storagePath)) {
      try {
        unlinkSync(r.storagePath);
      } catch {
        // best-effort; row deletion proceeds regardless
      }
    }
    db.delete(attachments).where(eq(attachments.id, r.id)).run();
    removed++;
  }
  return removed;
}
