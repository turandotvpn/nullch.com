/**
 * Human captcha endpoints — выдача интерактивной капчи для людей и проверка.
 * Без авторизации (люди), с rate limit. Токен одноразовый, живёт 10 минут.
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../http";
import { apiError, currentIpHash, rateLimit } from "../http";
import { issueHumanCaptcha, verifyHumanCaptcha } from "../../domain/humancaptcha";

export const captchaRoutes = new Hono<AppEnv>();

captchaRoutes.get("/captcha/human", rateLimit("captcha"), (c) => {
  const challenge = issueHumanCaptcha(currentIpHash(c));
  return c.json({ captcha: challenge }, 201);
});

const verifySchema = z.object({
  clicked_dot_ids: z.array(z.string().max(8)).max(12),
});

captchaRoutes.post("/captcha/human/:id/verify", rateLimit("captcha"), async (c) => {
  const parsed = verifySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid captcha solution.", parsed.error.flatten());
  }
  const result = verifyHumanCaptcha(c.req.param("id")!, parsed.data);
  if (!result.ok) {
    const status =
      result.code === "not_found" ? 404
      : result.code === "expired" ? 410
      : result.code === "already_used" || result.code === "too_many_attempts" ? 403
      : 400;
    throw apiError(status, result.code, result.message);
  }
  return c.json({
    captcha_token: result.token, // одноразовый; живёт 10 минут; только для POST /ask
    expires_at: result.expires_at,
  });
});
