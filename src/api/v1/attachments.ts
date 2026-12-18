/** Attachment upload/metadata endpoints. Bytes served from /f/ (web routes). */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../http";
import { apiError, rateLimit, requireSession } from "../http";
import { uploadAttachment, getAttachment } from "../../domain/attachments";
import type { Config } from "../../config";

export const attachmentRoutes = new Hono<AppEnv>();

const jsonUploadSchema = z.object({
  filename: z.string().min(1).max(200),
  content_type: z.string().min(3).max(100),
  content_base64: z.string().max(40 * 1024 * 1024), // ~30MB decoded
  provider: z.enum(["local", "imgur"]).optional(),
});

attachmentRoutes.post("/attachments", rateLimit("upload"), async (c) => {
  const session = requireSession(c);
  const cfg = c.get("config") as Config;

  const contentType = c.req.header("content-type") ?? "";
  let bytes: Uint8Array;
  let declaredMime: string;
  let originalName: string;
  let provider: "local" | "imgur" = "local";

  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw apiError(400, "validation_error", "Multipart body must contain a `file` field.");
    }
    bytes = new Uint8Array(await file.arrayBuffer());
    declaredMime = file.type || "application/octet-stream";
    originalName = file.name || "file";
    const p = form.get("provider");
    if (typeof p === "string" && (p === "imgur" || p === "local")) provider = p;
  } else {
    const parsed = jsonUploadSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      throw apiError(400, "validation_error", "Send multipart/form-data with a `file` field, or JSON with filename/content_type/content_base64.", parsed.error.flatten());
    }
    const decoded = Buffer.from(parsed.data.content_base64, "base64");
    if (decoded.length === 0) throw apiError(400, "validation_error", "content_base64 is not valid base64.");
    bytes = new Uint8Array(decoded);
    declaredMime = parsed.data.content_type;
    originalName = parsed.data.filename;
    provider = parsed.data.provider ?? "local";
  }

  const result = await uploadAttachment({
    bytes,
    declaredMime,
    originalName,
    provider,
    sessionId: session.id,
    config: {
      uploadDir: cfg.uploadDir,
      maxImageBytes: cfg.uploadMaxImageBytes,
      maxDocBytes: cfg.uploadMaxDocBytes,
      imgurEnabled: cfg.imgurEnabled,
      imgurClientId: cfg.imgurClientId,
    },
  });
  if ("error" in result) {
    throw apiError(result.code === "attachment_too_large" ? 413 : result.code === "provider_unavailable" || result.code === "provider_error" ? 502 : 400, result.code, result.error);
  }
  return c.json({ attachment: result }, 201);
});

attachmentRoutes.get("/attachments/:id", (c) => {
  const a = getAttachment(c.req.param("id")!);
  if (!a) throw apiError(404, "not_found", "Attachment not found.");
  return c.json({
    attachment: {
      id: a.id,
      kind: a.kind,
      provider: a.provider,
      url: a.external_url ?? `/f/${a.id}`,
      mime_type: a.mime_type,
      original_name: a.original_name,
      post_id: a.post_id,
    },
  });
});
