import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db/client";

/**
 * 라우트 처리기 하나를 구역 하나로(db/section.ts) — 권한을 보고, 상태를 읽고, 쓰기까지 사이에 다른 요청이 끼지 않는다.
 * 어댑터·파일·비밀번호 해시처럼 바깥 일을 기다리는 처리기에는 쓰지 않는다: 그동안 모두가 멈춘다. 그런 처리기는 기다리는 일의 앞과 뒤를
 * 따로 `db.section` 으로 묶고, 뒤에서 상태를 다시 읽는다
 */
export function inSection<R>(
  db: Pick<Db, "section">,
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<R>,
): (request: FastifyRequest, reply: FastifyReply) => Promise<R> {
  return (request, reply) => db.section(() => handler(request, reply));
}
