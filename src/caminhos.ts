import { resolve } from "node:path";

/** Caminho do arquivo SQLite local (no Render grátis fica em pasta temporária). */
export const caminhoBanco = process.env.DATABASE_PATH
  ? resolve(process.env.DATABASE_PATH)
  : resolve(process.env.DATA_DIR ?? "./data", "campainha.db");
