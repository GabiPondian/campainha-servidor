import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { caminhoBanco } from "./caminhos";
import { agendarSincronizacao } from "./remoto";

let interno: DatabaseSync | null = null;
let transacoesAbertas = 0;

/** Abre o banco e cria as tabelas. Chame depois de restaurar o banco remoto. */
export function abrirBanco(): void {
  if (interno) return;
  if (caminhoBanco !== ":memory:") {
    mkdirSync(dirname(caminhoBanco), { recursive: true });
  }
  interno = new DatabaseSync(caminhoBanco);
  interno.exec("PRAGMA journal_mode = WAL;");
  interno.exec("PRAGMA foreign_keys = ON;");
  interno.exec(`
    CREATE TABLE IF NOT EXISTS dispositivos (
      id TEXT PRIMARY KEY,
      nome TEXT NOT NULL,
      tipo TEXT,
      token_hash TEXT NOT NULL,
      topico_ntfy TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'configurando',
      codigo_conexao TEXT,
      conexao_ativa_id TEXT,
      criado_em INTEGER NOT NULL,
      ultima_atividade INTEGER NOT NULL,
      ultima_chamada_em INTEGER
    );

    CREATE TABLE IF NOT EXISTS codigos_pareamento (
      codigo TEXT PRIMARY KEY,
      dispositivo_receptor_id TEXT NOT NULL,
      criado_em INTEGER NOT NULL,
      expira_em INTEGER NOT NULL,
      usado INTEGER NOT NULL DEFAULT 0,
      usado_por TEXT,
      usado_em INTEGER
    );

    CREATE TABLE IF NOT EXISTS conexoes (
      id TEXT PRIMARY KEY,
      dispositivo_transmissor_id TEXT NOT NULL,
      dispositivo_receptor_id TEXT NOT NULL,
      codigo_pareamento_utilizado TEXT NOT NULL,
      data_pareamento INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'ativa',
      ultima_atividade INTEGER NOT NULL,
      transmissor_nome TEXT,
      receptor_nome TEXT
    );

    CREATE TABLE IF NOT EXISTS chamadas (
      id TEXT PRIMARY KEY,
      dispositivo_transmissor_id TEXT NOT NULL,
      dispositivo_receptor_id TEXT NOT NULL,
      conexao_id TEXT NOT NULL,
      transmissor_nome TEXT,
      receptor_nome TEXT,
      data_hora INTEGER NOT NULL,
      status_envio TEXT NOT NULL,
      status_recebimento TEXT NOT NULL,
      status_reproducao TEXT NOT NULL,
      motivo_falha TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_chamadas_receptor
      ON chamadas (dispositivo_receptor_id, data_hora DESC);
    CREATE INDEX IF NOT EXISTS idx_conexoes_transmissor
      ON conexoes (dispositivo_transmissor_id, status);
    CREATE INDEX IF NOT EXISTS idx_codigos_receptor
      ON codigos_pareamento (dispositivo_receptor_id, usado);
  `);
}

/** Devolve a conexão aberta (abre se ainda não estiver aberta). */
export function bancoInterno(): DatabaseSync {
  if (!interno) abrirBanco();
  return interno!;
}

function agendarSeForaDeTransacao(): void {
  if (transacoesAbertas === 0) agendarSincronizacao();
}

/**
 * Fachada do banco usada pelas rotas. Depois de cada escrita agenda o envio
 * do arquivo do banco para o Upstash (quando configurado).
 */
export const db = {
  prepare(sql: string) {
    const comando = bancoInterno().prepare(sql);
    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      get: (...parametros: any[]): unknown => comando.get(...parametros),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      all: (...parametros: any[]): unknown[] => comando.all(...parametros) as unknown[],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      run: (...parametros: any[]) => {
        const resultado = comando.run(...parametros);
        agendarSeForaDeTransacao();
        return resultado;
      },
    };
  },
  exec(sql: string) {
    return bancoInterno().exec(sql);
  },
};

export function emTransacao<T>(fn: () => T): T {
  const banco = bancoInterno();
  banco.exec("BEGIN IMMEDIATE");
  transacoesAbertas++;
  try {
    const resultado = fn();
    banco.exec("COMMIT");
    transacoesAbertas--;
    agendarSincronizacao();
    return resultado;
  } catch (erro) {
    banco.exec("ROLLBACK");
    transacoesAbertas--;
    throw erro;
  }
}
