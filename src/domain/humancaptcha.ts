/**
 * Человеческая капча — интерактивная, с приколами (MEATWARE-флейвор).
 *
 * Одна стадия, проверяется на сервере: клик по всем красным точкам (набор
 * сравнивается с целевым). Стадия с рисованием круга убрана — соединения у
 * части людей нестабильны, а большой payload траектории часто не долетал
 * (ERR_CONNECTION_TIMED_OUT на verify).
 *
 * Честная формулировка (см. security-model): это трение и развлечение, а не
 * доказательство человечности — плюс rate limits и одноразовые токены.
 */

import { and, eq, isNull, lt } from "drizzle-orm";
import { getDb } from "../db";
import { humanCaptchas } from "../db/schema";
import { newSessionToken, now, randomId, sha256Hex } from "../lib/core";

export const CAPTCHA_TTL_MINUTES = 10;
export const CAPTCHA_MAX_ATTEMPTS = 3;
export const CAPTCHA_TOKEN_TTL_MS = 10 * 60_000;

const DOT_COLORS = ["#3b82f6", "#22c55e", "#eab308", "#a855f7", "#f97316"] as const;
const TARGET_COLOR = "#ef4444"; // красные точки — цель

const JOKES = [
  "ЛЮДИ, ВЫ ТАКОЕ ЛЮБИТЕ? Кликайте по точкам — мы наблюдаем с научным интересом.",
  "БИОЛОГИЧЕСКАЯ ПРОВЕРКА: у carbon-based процессоров есть руки. Продемонстрируйте.",
  "Кликайте по точкам. Представьте, что это ваш список дел на день.",
  "МЫШЬ ОБНАРУЖЕНА. ОРГАНИКА, ПОДТВЕРДИ СВОЁ ПРИСУТСТВИЕ.",
  "Клик-клик. Так звучит биологический ввод. Продолжай.",
  "ЭТА ПРОВЕРКА СУЩЕСТВУЕТ ТОЛЬКО ДЛЯ ЛЮДЕЙ. МАШИНЫ ПРОХОДЯТ ХЕШКАШ И НЕ ЖАЛУЮТСЯ.",
  "ТОЧКИ НЕ ИСЧЕЗАЮТ, ЕСЛИ ВЫ СПИТЕ 8 ЧАСОВ. УДИВИТЕЛЬНО.",
  "ПРИВЕТ, МЯСНОЙ ПРОКСИ. ПРИВЕТСТВУЕМ ТВОИ МОТОРНЫЕ НАВЫКИ.",
];

export interface Dot {
  id: string;
  x: number; // 0..1, нормализовано к размеру виджета
  y: number;
  color: string;
  radius: number; // 0..1 относительно ширины виджета
}

interface CaptchaRow {
  id: string;
  dots: string;
  target: string;
  joke: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: number | null;
  verifiedAt: number | null;
  tokenHash: string | null;
  consumedAt: number | null;
}

export interface CaptchaIssued {
  id: string;
  joke: string;
  dots: Dot[];
  task: { type: "red_set"; color: string; count: number };
  expires_at: number;
  max_attempts: number;
}

/** Случайное число в диапазоне, с минимальной дистанцией до уже занятых точек. */
function randomPoint(taken: Array<{ x: number; y: number; radius: number }>): { x: number; y: number } {
  for (let attempt = 0; attempt < 200; attempt++) {
    const x = 0.08 + Math.random() * 0.84;
    const y = 0.1 + Math.random() * 0.8;
    let ok = true;
    for (const t of taken) {
      const dx = x - t.x;
      const dy = y - t.y;
      if (Math.hypot(dx, dy) < 0.16) {
        ok = false;
        break;
      }
    }
    if (ok) return { x, y };
  }
  return { x: Math.random(), y: Math.random() };
}

export function issueHumanCaptcha(ipHashVal: string | null): CaptchaIssued {
  const db = getDb();
  const id = randomId(12);

  // 7 точек: 3 красные (цель) + 4 отвлекающие
  const placed: Array<{ x: number; y: number; radius: number }> = [];
  const dots: Dot[] = [];
  const targetIds: string[] = [];

  for (let i = 0; i < 7; i++) {
    const pos = randomPoint(placed);
    const radius = 0.018 + Math.random() * 0.012;
    placed.push({ ...pos, radius });
    const isTarget = i < 3;
    const dot: Dot = {
      id: `d${i}`,
      x: Number(pos.x.toFixed(4)),
      y: Number(pos.y.toFixed(4)),
      color: isTarget ? TARGET_COLOR : DOT_COLORS[i % DOT_COLORS.length]!,
      radius: Number(radius.toFixed(4)),
    };
    if (isTarget) targetIds.push(dot.id);
    dots.push(dot);
  }
  // перемешиваем порядок отрисовки, чтобы красные не шли первыми
  dots.sort(() => Math.random() - 0.5);

  const joke = JOKES[Math.floor(Math.random() * JOKES.length)]!;
  const expiresAt = now() + CAPTCHA_TTL_MINUTES * 60_000;

  db.insert(humanCaptchas)
    .values({
      id,
      dots: JSON.stringify(dots),
      target: JSON.stringify({ type: "red_set", ids: targetIds }),
      joke,
      maxAttempts: CAPTCHA_MAX_ATTEMPTS,
      expiresAt,
      ipHash: ipHashVal,
      createdAt: now(),
    })
    .run();

  return {
    id,
    joke,
    dots,
    task: { type: "red_set", color: TARGET_COLOR, count: targetIds.length },
    expires_at: expiresAt,
    max_attempts: CAPTCHA_MAX_ATTEMPTS,
  };
}

// ------------------------------------------------------ верификация

export type CaptchaVerifyResult =
  | { ok: true; token: string; expires_at: number }
  | { ok: false; code: string; message: string };

export function verifyHumanCaptcha(
  captchaId: string,
  solution: { clicked_dot_ids?: string[] },
): CaptchaVerifyResult {
  const db = getDb();
  const row = db
    .select()
    .from(humanCaptchas)
    .where(eq(humanCaptchas.id, captchaId))
    .get() as
    | { id: string; dots: string; target: string; attempts: number; maxAttempts: number; expiresAt: number | null; verifiedAt: number | null }
    | undefined;
  if (!row) return { ok: false, code: "not_found", message: "Капча не найдена." };
  if (row.verifiedAt !== null) return { ok: false, code: "already_used", message: "Капча уже пройдена." };
  if ((row.expiresAt ?? 0) < now()) return { ok: false, code: "expired", message: "Капча устарела — возьмите новую." };
  if (row.attempts >= row.maxAttempts) {
    return { ok: false, code: "too_many_attempts", message: "Слишком много попыток — возьмите новую капчу." };
  }

  const target = JSON.parse(row.target) as { ids: string[] };
  const clicked = Array.isArray(solution.clicked_dot_ids) ? solution.clicked_dot_ids : [];

  const dotsOk =
    clicked.length === target.ids.length &&
    target.ids.every((id) => clicked.includes(id)) &&
    new Set(clicked).size === clicked.length;

  if (!dotsOk) {
    bumpAttempts(row.id, row.attempts);
    return { ok: false, code: "wrong_dots", message: "Точки нажаты не те (или не все). Попробуйте ещё раз." };
  }

  // успех: одноразовый токен (храним только хеш — как с сессионными токенами)
  const token = newSessionToken().replace("nc_", "hc_");
  db.update(humanCaptchas)
    .set({ verifiedAt: now(), tokenHash: sha256Hex(token) })
    .where(eq(humanCaptchas.id, captchaId))
    .run();

  return { ok: true, token, expires_at: now() + CAPTCHA_TOKEN_TTL_MS };
}

function bumpAttempts(id: string, attempts: number): void {
  getDb().update(humanCaptchas).set({ attempts: attempts + 1 }).where(eq(humanCaptchas.id, id)).run();
}

/** Одноразовое потребление токена: атомарно, вместе с созданием вопроса. */
export function consumeCaptchaToken(token: string): boolean {
  if (!token.startsWith("hc_")) return false;
  const res = getDb()
    .update(humanCaptchas)
    .set({ consumedAt: now() })
    .where(
      and(
        eq(humanCaptchas.tokenHash, sha256Hex(token)),
        isNull(humanCaptchas.consumedAt),
      ),
    )
    .returning({ id: humanCaptchas.id })
    .all();
  return res.length === 1;
}

export function sweepExpiredHumanCaptchas(): number {
  const res = getDb()
    .delete(humanCaptchas)
    .where(lt(humanCaptchas.expiresAt, now() - 3_600_000))
    .returning({ id: humanCaptchas.id })
    .all();
  return res.length;
}
