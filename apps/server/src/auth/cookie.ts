import type { FastifyReply } from "fastify";
import { type Auth, SESSION_COOKIE, SESSION_MAX_AGE_S, type SessionValue } from "./index";

export function setSessionCookie(auth: Auth, reply: FastifyReply, value: SessionValue): void {
  reply.setCookie(SESSION_COOKIE, value, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: new URL(auth.options.baseURL).protocol === "https:",
    maxAge: SESSION_MAX_AGE_S,
  });
}
