import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession } from "./helpers";
import { uploadAttachment, bindAttachmentsToPost, getAttachment, sweepOrphanAttachments, detectImageMime, imageDimensions } from "../src/domain/attachments";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const uploadDir = mkdtempSync(join(tmpdir(), "nullchan-test-"));

const baseConfig = {
  uploadDir,
  maxImageBytes: 1024 * 1024,
  maxDocBytes: 1024 * 1024,
  imgurEnabled: false,
  imgurClientId: "",
};

// 1x1 PNG with valid CRC-less header (dimensions parseable)
const PNG_1x1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

beforeEach(() => setupTestDb());

describe("attachment magic bytes", () => {
  test("detects PNG/JPEG/GIF/WebP", () => {
    expect(detectImageMime(PNG_1x1)).toBe("image/png");
    expect(detectImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]))).toBe("image/jpeg");
    expect(detectImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 1, 2, 3, 4, 5, 6, 7, 8]))).toBe("image/gif");
    const webp = new Uint8Array(30);
    webp.set([0x52, 0x49, 0x46, 0x46], 0);
    webp.set([0x57, 0x45, 0x42, 0x50], 8);
    expect(detectImageMime(webp)).toBe("image/webp");
    expect(detectImageMime(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))).toBeNull();
  });

  test("parses PNG dimensions", () => {
    expect(imageDimensions(PNG_1x1, "image/png")).toEqual({ width: 1, height: 1 });
  });

  test("rejects disguised executables", async () => {
    // ELF binary declared as PNG — magic bytes must decide
    const elf = new Uint8Array(64);
    elf.set([0x7f, 0x45, 0x4c, 0x46], 0);
    const result = await uploadAttachment({
      bytes: elf,
      declaredMime: "image/png",
      originalName: "evil.png",
      provider: "local",
      sessionId: "s1",
      config: baseConfig,
    });
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.code).toBe("attachment_unsupported");
  });
});

describe("upload lifecycle", () => {
  test("local upload → bind to post → persisted", async () => {
    const s = await createTestSession();
    const result = await uploadAttachment({
      bytes: PNG_1x1,
      declaredMime: "image/png",
      originalName: "one.png",
      provider: "local",
      sessionId: s.sessionId,
      config: baseConfig,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.provider).toBe("local");
    expect(result.kind).toBe("image");
    expect(result.url).toBe(`/f/${result.id}`);
    expect(result.width).toBe(1);

    // bind to a post
    const bound = bindAttachmentsToPost([result.id], "post123", s.sessionId);
    expect(bound.ok).toBe(true);
    const stored = getAttachment(result.id)!;
    expect(stored.post_id).toBe("post123");
  });

  test("ownership enforced on bind", async () => {
    const s1 = await createTestSession();
    const s2 = await createTestSession();
    const result = await uploadAttachment({
      bytes: new TextEncoder().encode("hello"),
      declaredMime: "text/plain",
      originalName: "a.txt",
      provider: "local",
      sessionId: s1.sessionId,
      config: baseConfig,
    });
    if ("error" in result) return;
    const bound = bindAttachmentsToPost([result.id], "p", s2.sessionId);
    expect(bound.ok).toBe(false);
  });

  test("single-use binding", async () => {
    const s = await createTestSession();
    const result = await uploadAttachment({
      bytes: new TextEncoder().encode("x"),
      declaredMime: "text/plain",
      originalName: "x.txt",
      provider: "local",
      sessionId: s.sessionId,
      config: baseConfig,
    });
    if ("error" in result) return;
    expect(bindAttachmentsToPost([result.id], "p1", s.sessionId).ok).toBe(true);
    const again = bindAttachmentsToPost([result.id], "p2", s.sessionId);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("attachment_already_used");
  });

  test("unsupported doc type rejected", async () => {
    const result = await uploadAttachment({
      bytes: new TextEncoder().encode("MZfakeexe"),
      declaredMime: "application/x-msdownload",
      originalName: "virus.exe",
      provider: "local",
      sessionId: "s",
      config: baseConfig,
    });
    expect("error" in result).toBe(true);
  });

  test("imgur provider refused when not enabled", async () => {
    const result = await uploadAttachment({
      bytes: PNG_1x1,
      declaredMime: "image/png",
      originalName: "x.png",
      provider: "imgur",
      sessionId: "s",
      config: baseConfig,
    });
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.code).toBe("provider_unavailable");
  });

  test("orphan GC removes expired unused uploads", async () => {
    const s = await createTestSession();
    const result = await uploadAttachment({
      bytes: new TextEncoder().encode("orphan"),
      declaredMime: "text/plain",
      originalName: "o.txt",
      provider: "local",
      sessionId: s.sessionId,
      config: baseConfig,
    });
    if ("error" in result) return;
    // force expiry
    const { getDb } = await import("../src/db");
    const { attachments } = await import("../src/db/schema");
    const { eq } = await import("drizzle-orm");
    getDb().update(attachments).set({ expiresAt: Date.now() - 1000 }).where(eq(attachments.id, result.id)).run();
    const removed = sweepOrphanAttachments(24);
    expect(removed).toBe(1);
    expect(getAttachment(result.id)).toBeNull();
  });
});

afterAll(() => {
  closeDb();
  rmSync(uploadDir, { recursive: true, force: true });
});
