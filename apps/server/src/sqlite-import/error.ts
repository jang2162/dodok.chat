/** 사람이 고칠 수 있는 오류 — 무엇이 안 됐고 무엇을 할지 담는다. 값은 담지 않는다(비밀이 섞일 수 있다) */
export class SqliteImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqliteImportError";
  }
}
