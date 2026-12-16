/**
 * Persistência remota do banco no Upstash Redis (API REST), usada quando o
 * servidor roda no Render grátis (que apaga arquivos locais ao dormir).
 *
 * Variáveis:
 *   UPSTASH_REDIS_REST_URL   ex.: https://algum-nome.upstash.io
 *   UPSTASH_REDIS_REST_TOKEN token REST do banco
 *
 * O banco SQLite continua local (em DATA_DIR); a cada escrita o arquivo é
 * enviado em base64 para uma chave do Upstash. Ao acordar, o servidor baixa
 * o último arquivo antes de abrir o SQLite.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { caminhoBanco } from "./caminhos";
import { bancoInterno } from "./db";

const URL_BASE = (process.env.UPSTASH_REDIS_REST_URL ?? "").trim().replace(/\/+$/, "");
const TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN ?? "").trim();
const CHAVE = (process.env.UPSTASH_CHAVE ?? "campainha:db:v1").trim();

export function armazenamentoRemotoAtivo(): boolean {
  return Boolean(URL_BASE && TOKEN);
}

async function chamarUpstash(
  metodo: "GET" | "POST",
  caminho: string,
  corpo?: string
): Promise<{ result?: unknown }> {
  const resposta = await fetch(`${URL_BASE}/${caminho}`, {
    method: metodo,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(corpo !== undefined ? { "Content-Type": "text/plain; charset=utf-8" } : {}),
    },
    body: corpo,
    signal: AbortSignal.timeout(10000),
  });
  if (!resposta.ok) {
    throw new Error(`Upstash respondeu ${resposta.status}`);
  }
  return (await resposta.json()) as { result?: unknown };
}

export type ResultadoRestauracao = "desligado" | "vazio" | "restaurado";

export async function restaurarBancoRemoto(): Promise<ResultadoRestauracao> {
  if (!armazenamentoRemotoAtivo()) return "desligado";
  let ultimoErro: unknown = null;
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    try {
      const resposta = await chamarUpstash("GET", `get/${encodeURIComponent(CHAVE)}`);
      const valor = typeof resposta.result === "string" ? resposta.result : null;
      if (!valor) return "vazio";
      const dados = Buffer.from(valor, "base64");
      if (dados.length === 0) return "vazio";
      if (caminhoBanco !== ":memory:") {
        mkdirSync(dirname(caminhoBanco), { recursive: true });
      }
      writeFileSync(caminhoBanco, dados);
      return "restaurado";
    } catch (erro) {
      ultimoErro = erro;
      if (tentativa < 3) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw ultimoErro;
}

let temporizador: ReturnType<typeof setTimeout> | null = null;
let enviando = false;
let pendente = false;

export function agendarSincronizacao(): void {
  if (!armazenamentoRemotoAtivo()) return;
  if (temporizador) clearTimeout(temporizador);
  temporizador = setTimeout(() => {
    temporizador = null;
    void sincronizarBanco();
  }, 400);
  temporizador.unref?.();
}

export async function sincronizarBanco(): Promise<void> {
  if (!armazenamentoRemotoAtivo()) return;
  if (enviando) {
    pendente = true;
    return;
  }
  enviando = true;
  try {
    // Junta o WAL ao arquivo principal para o arquivo ficar completo.
    bancoInterno().exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const base64 = readFileSync(caminhoBanco).toString("base64");
    await chamarUpstash("POST", `set/${encodeURIComponent(CHAVE)}`, base64);
  } catch (erro) {
    console.error("Falha ao sincronizar o banco no Upstash:", erro);
  } finally {
    enviando = false;
    if (pendente) {
      pendente = false;
      agendarSincronizacao();
    }
  }
}
