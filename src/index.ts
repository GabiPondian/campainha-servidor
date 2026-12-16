/**
 * Servidor da Campainha.
 *
 * - API HTTP em Node.js (sem dependências externas).
 * - Banco SQLite embutido (node:sqlite).
 * - Entrega da chamada pelo próprio servidor: o receptor mantém um stream
 *   aberto em /<topico secreto>/json e recebe a chamada na hora, sem
 *   serviços do Google e sem depender de terceiros.
 *
 * Autenticação dos aparelhos: Authorization: Bearer <dispositivoId>.<token>
 * O token é aleatório, fica só no armazenamento seguro do celular e o servidor
 * guarda apenas o hash SHA-256.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { abrirBanco, db, emTransacao } from "./db";
import {
  armazenamentoRemotoAtivo,
  restaurarBancoRemoto,
  sincronizarBanco,
} from "./remoto";

const PORTA = Number(process.env.PORT ?? 3000);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";
const VERSAO = "1.0.0";

const CODIGO_ALFABETO = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODIGO_TAMANHO = 6;
const CODIGO_VALIDADE_MS = 15 * 60 * 1000;
const INTERVALO_MINIMO_CHAMADAS_MS = 2500;
const LIMITE_HISTORICO = 200;
const PAPEIS = new Set(["transmissor", "receptor"]);

// ---------------------------------------------------------------------------
// Erros e utilidades
// ---------------------------------------------------------------------------

class HttpError extends Error {
  status: number;
  constructor(status: number, mensagem: string) {
    super(mensagem);
    this.status = status;
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function gerarToken(): string {
  return randomBytes(32).toString("hex");
}

function gerarTopico(): string {
  // Tópico secreto: quem souber o nome consegue assinar. 128 bits aleatórios.
  return `campainha_${randomBytes(16).toString("hex")}`;
}

function gerarCodigo(): string {
  let codigo = "";
  for (let i = 0; i < CODIGO_TAMANHO; i++) {
    codigo += CODIGO_ALFABETO[randomInt(CODIGO_ALFABETO.length)];
  }
  return codigo;
}

function normalizarCodigo(valor: unknown): string {
  if (typeof valor !== "string") {
    throw new HttpError(400, "Informe o código de pareamento.");
  }
  return valor.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type LinhaDispositivo = {
  id: string;
  nome: string;
  tipo: string | null;
  token_hash: string;
  topico_ntfy: string;
  status: string;
  codigo_conexao: string | null;
  conexao_ativa_id: string | null;
  criado_em: number;
  ultima_atividade: number;
  ultima_chamada_em: number | null;
};

type LinhaConexao = {
  id: string;
  dispositivo_transmissor_id: string;
  dispositivo_receptor_id: string;
  codigo_pareamento_utilizado: string;
  data_pareamento: number;
  status: string;
  ultima_atividade: number;
  transmissor_nome: string | null;
  receptor_nome: string | null;
};

type LinhaChamada = {
  id: string;
  dispositivo_transmissor_id: string;
  dispositivo_receptor_id: string;
  conexao_id: string;
  transmissor_nome: string | null;
  receptor_nome: string | null;
  data_hora: number;
  status_envio: string;
  status_recebimento: string;
  status_reproducao: string;
  motivo_falha: string | null;
};

function obterDispositivo(id: string): LinhaDispositivo | undefined {
  return db.prepare("SELECT * FROM dispositivos WHERE id = ?").get(id) as
    | LinhaDispositivo
    | undefined;
}

function obterConexao(id: string): LinhaConexao | undefined {
  return db.prepare("SELECT * FROM conexoes WHERE id = ?").get(id) as LinhaConexao | undefined;
}

function obterChamada(id: string): LinhaChamada | undefined {
  return db.prepare("SELECT * FROM chamadas WHERE id = ?").get(id) as LinhaChamada | undefined;
}

function mapDispositivo(d: LinhaDispositivo) {
  return {
    id: d.id,
    nome: d.nome,
    tipo: d.tipo,
    status: d.status,
    codigoConexao: d.codigo_conexao,
    conexaoAtivaId: d.conexao_ativa_id,
    topicoNtfy: d.tipo === "receptor" ? d.topico_ntfy : null,
    dataCriacao: d.criado_em,
    ultimaAtividade: d.ultima_atividade,
  };
}

function mapConexao(c: LinhaConexao) {
  return {
    id: c.id,
    dispositivoTransmissorId: c.dispositivo_transmissor_id,
    dispositivoReceptorId: c.dispositivo_receptor_id,
    codigoPareamentoUtilizado: c.codigo_pareamento_utilizado,
    dataPareamento: c.data_pareamento,
    status: c.status,
    ultimaAtividade: c.ultima_atividade,
    transmissorNome: c.transmissor_nome,
    receptorNome: c.receptor_nome,
  };
}

function mapChamada(c: LinhaChamada) {
  return {
    id: c.id,
    dispositivoTransmissorId: c.dispositivo_transmissor_id,
    dispositivoReceptorId: c.dispositivo_receptor_id,
    conexaoId: c.conexao_id,
    transmissorNome: c.transmissor_nome,
    receptorNome: c.receptor_nome,
    dataHora: c.data_hora,
    statusEnvio: c.status_envio,
    statusRecebimento: c.status_recebimento,
    statusReproducao: c.status_reproducao,
    motivoFalha: c.motivo_falha,
  };
}

function autenticar(req: IncomingMessage): LinhaDispositivo {
  const cabecalho = String(req.headers["authorization"] ?? "");
  const partes = cabecalho.split(" ");
  if (partes.length !== 2 || partes[0] !== "Bearer") {
    throw new HttpError(401, "Dispositivo não autenticado.");
  }
  const valor = partes[1];
  const separador = valor.indexOf(".");
  if (separador < 1) {
    throw new HttpError(401, "Credencial inválida.");
  }
  const id = valor.slice(0, separador);
  const token = valor.slice(separador + 1);
  const dispositivo = obterDispositivo(id);
  if (!dispositivo) {
    throw new HttpError(401, "Dispositivo não encontrado. Configure o aparelho novamente.");
  }
  const esperado = Buffer.from(dispositivo.token_hash, "hex");
  const recebido = Buffer.from(hashToken(token), "hex");
  if (esperado.length !== recebido.length || !timingSafeEqual(esperado, recebido)) {
    throw new HttpError(401, "Credencial inválida.");
  }
  return dispositivo;
}

async function lerCorpo(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const partes: Buffer[] = [];
    let total = 0;
    req.on("data", (parte: Buffer) => {
      total += parte.length;
      if (total > 64 * 1024) {
        reject(new HttpError(413, "Corpo da requisição muito grande."));
        req.destroy();
        return;
      }
      partes.push(parte);
    });
    req.on("end", () => {
      if (partes.length === 0) {
        resolve({});
        return;
      }
      try {
        const dados = JSON.parse(Buffer.concat(partes).toString("utf8"));
        if (dados === null || typeof dados !== "object" || Array.isArray(dados)) {
          reject(new HttpError(400, "JSON inválido."));
          return;
        }
        resolve(dados as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, "JSON inválido."));
      }
    });
    req.on("error", () => reject(new HttpError(400, "Falha ao ler a requisição.")));
  });
}

function responder(res: ServerResponse, status: number, corpo: unknown): void {
  const texto = JSON.stringify(corpo);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(texto),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  });
  res.end(texto);
}

// ---------------------------------------------------------------------------
// Stream de eventos por tópico (entrega direta ao receptor)
// ---------------------------------------------------------------------------

const ROTA_STREAM = /^\/(campainha_[a-f0-9]{32})\/json$/;
const ouvintesPorTopico = new Map<string, Set<ServerResponse>>();

function abrirStream(topico: string, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
  });
  res.flushHeaders?.();
  res.write("\n");

  let conjunto = ouvintesPorTopico.get(topico);
  if (!conjunto) {
    conjunto = new Set();
    ouvintesPorTopico.set(topico, conjunto);
  }
  conjunto.add(res);

  // Linhas em branco mantêm a conexão viva em proxies e evitam timeout do Render.
  const batimento = setInterval(() => {
    try {
      res.write("\n");
    } catch {
      // conexão já encerrada
    }
  }, 25000);

  const encerrar = () => {
    clearInterval(batimento);
    const atual = ouvintesPorTopico.get(topico);
    if (atual) {
      atual.delete(res);
      if (atual.size === 0) ouvintesPorTopico.delete(topico);
    }
  };
  req.on("close", encerrar);
  res.on("close", encerrar);
  res.on("error", encerrar);
}

function publicarNoTopico(topico: string, payload: Record<string, unknown>): number {
  const conjunto = ouvintesPorTopico.get(topico);
  if (!conjunto || conjunto.size === 0) return 0;
  const linha = `${JSON.stringify({
    id: randomUUID(),
    time: Math.floor(Date.now() / 1000),
    event: "message",
    topic: topico,
    message: JSON.stringify(payload),
  })}\n`;
  let entregues = 0;
  for (const destino of [...conjunto]) {
    try {
      destino.write(linha);
      entregues += 1;
    } catch {
      conjunto.delete(destino);
    }
  }
  return entregues;
}

// ---------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------

async function tratar(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const metodo = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://localhost");
  const rota = url.pathname.replace(/\/+$/, "") || "/";

  if (metodo === "OPTIONS") {
    responder(res, 204, {});
    return;
  }

  if (metodo === "GET" && (rota === "/" || rota === "/api/saude")) {
    responder(res, 200, {
      ok: true,
      servico: "campainha",
      versao: VERSAO,
      persistencia: armazenamentoRemotoAtivo() ? "upstash" : "local",
      hora: Date.now(),
    });
    return;
  }

  // ---------------------------------------------- stream do receptor
  const rotaStream = metodo === "GET" ? ROTA_STREAM.exec(rota) : null;
  if (rotaStream) {
    abrirStream(rotaStream[1], req, res);
    return;
  }

  // ---------------------------------------------------------------- registrar
  if (metodo === "POST" && rota === "/api/dispositivos/registrar") {
    const corpo = await lerCorpo(req);
    const papel = String(corpo.papel ?? "");
    const nomeBruto = typeof corpo.nome === "string" ? corpo.nome.trim().slice(0, 80) : "";
    if (!PAPEIS.has(papel)) {
      throw new HttpError(400, "Papel inválido. Use transmissor ou receptor.");
    }
    const nome = nomeBruto || (papel === "transmissor" ? "Transmissor" : "Receptor");
    const id = randomUUID();
    const token = gerarToken();
    const agora = Date.now();
    db.prepare(
      `INSERT INTO dispositivos
        (id, nome, tipo, token_hash, topico_ntfy, status, criado_em, ultima_atividade)
       VALUES (?, ?, ?, ?, ?, 'configurando', ?, ?)`
    ).run(id, nome, papel, hashToken(token), gerarTopico(), agora, agora);
    const dispositivo = obterDispositivo(id)!;
    responder(res, 201, {
      dispositivo: mapDispositivo(dispositivo),
      token,
    });
    return;
  }

  // ------------------------------------------------------------------- estado
  if (metodo === "GET" && rota === "/api/estado") {
    const dispositivo = autenticar(req);
    const conexao = dispositivo.conexao_ativa_id
      ? obterConexao(dispositivo.conexao_ativa_id)
      : undefined;
    responder(res, 200, {
      dispositivo: mapDispositivo(dispositivo),
      conexao: conexao ? mapConexao(conexao) : null,
      servidorHora: Date.now(),
    });
    return;
  }

  // ---------------------------------------------------------------- atividade
  if (metodo === "POST" && rota === "/api/dispositivos/atividade") {
    const dispositivo = autenticar(req);
    db.prepare("UPDATE dispositivos SET ultima_atividade = ? WHERE id = ?").run(
      Date.now(),
      dispositivo.id
    );
    responder(res, 200, { ok: true });
    return;
  }

  // ------------------------------------------------------- renovar credencial
  if (metodo === "POST" && rota === "/api/dispositivos/renovar-credencial") {
    const dispositivo = autenticar(req);
    const novoToken = gerarToken();
    db.prepare("UPDATE dispositivos SET token_hash = ? WHERE id = ?").run(
      hashToken(novoToken),
      dispositivo.id
    );
    responder(res, 200, { token: novoToken });
    return;
  }

  // ----------------------------------------------------- gerar código receptor
  if (metodo === "POST" && rota === "/api/pareamento/codigo") {
    const dispositivo = autenticar(req);
    if (dispositivo.tipo === "transmissor") {
      throw new HttpError(409, "Este aparelho está configurado como transmissor.");
    }
    if (dispositivo.conexao_ativa_id) {
      throw new HttpError(409, "Este aparelho já está pareado.");
    }
    const agora = Date.now();
    const expiraEm = agora + CODIGO_VALIDADE_MS;

    const resultado = emTransacao(() => {
      db.prepare(
        "DELETE FROM codigos_pareamento WHERE dispositivo_receptor_id = ? AND usado = 0"
      ).run(dispositivo.id);

      let codigo = "";
      let criado = false;
      for (let tentativa = 0; tentativa < 12 && !criado; tentativa++) {
        codigo = gerarCodigo();
        const existente = db
          .prepare("SELECT codigo FROM codigos_pareamento WHERE codigo = ?")
          .get(codigo);
        if (existente) continue;
        db.prepare(
          `INSERT INTO codigos_pareamento
            (codigo, dispositivo_receptor_id, criado_em, expira_em, usado)
           VALUES (?, ?, ?, ?, 0)`
        ).run(codigo, dispositivo.id, agora, expiraEm);
        criado = true;
      }
      if (!criado) {
        throw new HttpError(500, "Não foi possível gerar o código. Tente novamente.");
      }

      db.prepare(
        `UPDATE dispositivos
            SET tipo = 'receptor', codigo_conexao = ?, status = 'aguardando_pareamento',
                ultima_atividade = ?
          WHERE id = ?`
      ).run(codigo, agora, dispositivo.id);

      return { codigo, expiraEm };
    });

    responder(res, 200, resultado);
    return;
  }

  // ------------------------------------------------------- confirmar pareamento
  if (metodo === "POST" && rota === "/api/pareamento/confirmar") {
    const transmissor = autenticar(req);
    const corpo = await lerCorpo(req);
    const codigo = normalizarCodigo(corpo.codigo);
    if (codigo.length !== CODIGO_TAMANHO) {
      throw new HttpError(400, "Código inválido.");
    }
    if (transmissor.tipo === "receptor") {
      throw new HttpError(409, "Este aparelho está configurado como receptor.");
    }

    const resultado = emTransacao(() => {
      const atual = obterDispositivo(transmissor.id)!;

      // Reenvio da mesma solicitação (perda de rede): devolve o vínculo já criado.
      if (atual.conexao_ativa_id) {
        const existente = obterConexao(atual.conexao_ativa_id);
        if (existente && existente.status === "ativa" && existente.dispositivo_transmissor_id === atual.id) {
          return {
            jaPareado: true,
            conexaoId: existente.id,
            dispositivoReceptorId: existente.dispositivo_receptor_id,
            receptorNome: existente.receptor_nome ?? "Receptor",
            dataPareamento: existente.data_pareamento,
          };
        }
      }

      const agora = Date.now();
      const linhaCodigo = db
        .prepare("SELECT * FROM codigos_pareamento WHERE codigo = ?")
        .get(codigo) as
        | {
            codigo: string;
            dispositivo_receptor_id: string;
            expira_em: number;
            usado: number;
          }
        | undefined;

      if (!linhaCodigo || linhaCodigo.usado === 1 || linhaCodigo.expira_em < agora) {
        throw new HttpError(
          409,
          "Código inválido, expirado ou já utilizado. Gere um novo código no receptor."
        );
      }
      if (linhaCodigo.dispositivo_receptor_id === atual.id) {
        throw new HttpError(409, "Use o código em outro aparelho.");
      }
      const receptor = obterDispositivo(linhaCodigo.dispositivo_receptor_id);
      if (!receptor || receptor.tipo !== "receptor") {
        throw new HttpError(409, "Receptor não encontrado.");
      }
      if (receptor.conexao_ativa_id) {
        throw new HttpError(409, "Este receptor já está pareado.");
      }

      const conexaoId = randomUUID();
      const transmissorNome = atual.nome || "Transmissor";
      const receptorNome = receptor.nome || "Receptor";

      db.prepare(
        `INSERT INTO conexoes
          (id, dispositivo_transmissor_id, dispositivo_receptor_id,
           codigo_pareamento_utilizado, data_pareamento, status, ultima_atividade,
           transmissor_nome, receptor_nome)
         VALUES (?, ?, ?, ?, ?, 'ativa', ?, ?, ?)`
      ).run(conexaoId, atual.id, receptor.id, codigo, agora, agora, transmissorNome, receptorNome);

      db.prepare(
        "UPDATE codigos_pareamento SET usado = 1, usado_por = ?, usado_em = ? WHERE codigo = ?"
      ).run(atual.id, agora, codigo);

      db.prepare(
        `UPDATE dispositivos
            SET conexao_ativa_id = ?, status = 'pareado', codigo_conexao = ?, ultima_atividade = ?
          WHERE id = ?`
      ).run(conexaoId, codigo, agora, receptor.id);

      db.prepare(
        `UPDATE dispositivos
            SET tipo = 'transmissor', conexao_ativa_id = ?, status = 'pareado',
                codigo_conexao = ?, ultima_atividade = ?
          WHERE id = ?`
      ).run(conexaoId, codigo, agora, atual.id);

      return {
        jaPareado: false,
        conexaoId,
        dispositivoReceptorId: receptor.id,
        receptorNome,
        dataPareamento: agora,
      };
    });

    responder(res, 200, resultado);
    return;
  }

  // -------------------------------------------------------------- enviar chamada
  if (metodo === "POST" && rota === "/api/chamadas") {
    const transmissor = autenticar(req);
    const corpo = await lerCorpo(req);
    const chamadaId = corpo.chamadaId;
    if (
      typeof chamadaId !== "string" ||
      chamadaId.length < 8 ||
      chamadaId.length > 80 ||
      !/^[A-Za-z0-9_-]+$/.test(chamadaId)
    ) {
      throw new HttpError(400, "Identificador de chamada inválido.");
    }

    if (transmissor.tipo !== "transmissor" || !transmissor.conexao_ativa_id) {
      throw new HttpError(409, "Este aparelho não possui vínculo ativo.");
    }

    const preparo = emTransacao(() => {
      const existente = obterChamada(chamadaId);
      if (existente) {
        return {
          duplicada: true as const,
          receptorId: existente.dispositivo_receptor_id,
          dataHoraMs: existente.data_hora,
        };
      }

      const atual = obterDispositivo(transmissor.id)!;
      const conexao = obterConexao(atual.conexao_ativa_id!);
      const agora = Date.now();
      if (!conexao || conexao.status !== "ativa" || conexao.dispositivo_transmissor_id !== atual.id) {
        throw new HttpError(409, "Vínculo inativo.");
      }
      if (
        atual.ultima_chamada_em !== null &&
        agora - atual.ultima_chamada_em < INTERVALO_MINIMO_CHAMADAS_MS
      ) {
        throw new HttpError(429, "Aguarde um instante para chamar de novo.");
      }

      const receptor = obterDispositivo(conexao.dispositivo_receptor_id);
      if (!receptor) {
        throw new HttpError(409, "Dispositivo receptor não encontrado.");
      }

      db.prepare(
        `INSERT INTO chamadas
          (id, dispositivo_transmissor_id, dispositivo_receptor_id, conexao_id,
           transmissor_nome, receptor_nome, data_hora,
           status_envio, status_recebimento, status_reproducao, motivo_falha)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'enviada', 'pendente', 'pendente', NULL)`
      ).run(
        chamadaId,
        atual.id,
        receptor.id,
        conexao.id,
        atual.nome || conexao.transmissor_nome || "Transmissor",
        receptor.nome || conexao.receptor_nome || "Receptor",
        agora
      );
      db.prepare(
        "UPDATE dispositivos SET ultima_chamada_em = ?, ultima_atividade = ? WHERE id = ?"
      ).run(agora, agora, atual.id);
      db.prepare("UPDATE conexoes SET ultima_atividade = ? WHERE id = ?").run(agora, conexao.id);

      return {
        duplicada: false as const,
        receptorId: receptor.id,
        topico: receptor.topico_ntfy,
        transmissorNome: atual.nome || "Transmissor",
        conexaoId: conexao.id,
        dataHoraMs: agora,
      };
    });

    if (preparo.duplicada) {
      responder(res, 200, {
        ok: true,
        chamadaId,
        duplicada: true,
        dataHoraMs: preparo.dataHoraMs,
      });
      return;
    }

    const entregues = publicarNoTopico(preparo.topico, {
      tipo: "chamada",
      chamadaId,
      transmissorId: transmissor.id,
      transmissorNome: preparo.transmissorNome,
      dataHora: new Date(preparo.dataHoraMs).toISOString(),
      conexaoId: preparo.conexaoId,
    });
    if (entregues === 0) {
      console.log(`Chamada ${chamadaId} gravada, mas nenhum receptor conectado no momento.`);
    }

    responder(res, 200, {
      ok: true,
      chamadaId,
      duplicada: false,
      dataHoraMs: preparo.dataHoraMs,
      entregueAgora: entregues > 0,
    });
    return;
  }

  // --------------------------------------------------- status de uma chamada
  const rotaStatus = /^\/api\/chamadas\/([A-Za-z0-9_-]+)\/status$/.exec(rota);
  if (metodo === "POST" && rotaStatus) {
    const receptor = autenticar(req);
    const chamadaId = rotaStatus[1];
    const corpo = await lerCorpo(req);
    const chamada = obterChamada(chamadaId);
    if (!chamada) {
      throw new HttpError(404, "Chamada não encontrada.");
    }
    if (chamada.dispositivo_receptor_id !== receptor.id) {
      throw new HttpError(403, "Somente o receptor da chamada pode confirmar o status.");
    }

    let statusRecebimento = chamada.status_recebimento;
    let statusReproducao = chamada.status_reproducao;
    if (corpo.statusRecebimento !== undefined) {
      if (corpo.statusRecebimento !== "pendente" && corpo.statusRecebimento !== "entregue") {
        throw new HttpError(400, "statusRecebimento inválido.");
      }
      statusRecebimento = corpo.statusRecebimento;
    }
    if (corpo.statusReproducao !== undefined) {
      if (
        corpo.statusReproducao !== "pendente" &&
        corpo.statusReproducao !== "reproduzido" &&
        corpo.statusReproducao !== "falha"
      ) {
        throw new HttpError(400, "statusReproducao inválido.");
      }
      statusReproducao = corpo.statusReproducao;
    }
    // "entregue" e "reproduzido" não voltam para "pendente".
    if (chamada.status_recebimento === "entregue" && statusRecebimento === "pendente") {
      statusRecebimento = "entregue";
    }
    if (chamada.status_reproducao === "reproduzido" && statusReproducao === "pendente") {
      statusReproducao = "reproduzido";
    }

    db.prepare(
      "UPDATE chamadas SET status_recebimento = ?, status_reproducao = ? WHERE id = ?"
    ).run(statusRecebimento, statusReproducao, chamadaId);
    db.prepare("UPDATE dispositivos SET ultima_atividade = ? WHERE id = ?").run(
      Date.now(),
      receptor.id
    );
    responder(res, 200, {
      ok: true,
      chamada: mapChamada(obterChamada(chamadaId)!),
    });
    return;
  }

  // ------------------------------------------------------ histórico (listar/apagar)
  if (rota === "/api/chamadas" && (metodo === "GET" || metodo === "DELETE")) {
    const dispositivo = autenticar(req);
    if (dispositivo.tipo !== "receptor") {
      throw new HttpError(403, "Apenas o receptor possui histórico.");
    }
    if (metodo === "GET") {
      const linhas = db
        .prepare(
          `SELECT * FROM chamadas WHERE dispositivo_receptor_id = ?
           ORDER BY data_hora DESC LIMIT ?`
        )
        .all(dispositivo.id, LIMITE_HISTORICO) as unknown as LinhaChamada[];
      responder(res, 200, { chamadas: linhas.map(mapChamada) });
      return;
    }
    const resultado = db
      .prepare("DELETE FROM chamadas WHERE dispositivo_receptor_id = ?")
      .run(dispositivo.id);
    // A tabela "conexoes" não é alterada: o vínculo permanece.
    responder(res, 200, { removidas: Number(resultado.changes) });
    return;
  }

  // ---------------------------------------------------- manutenção administrativa
  if (metodo === "POST" && rota === "/api/admin/remover-vinculo") {
    if (!ADMIN_TOKEN || String(req.headers["x-admin-token"] ?? "") !== ADMIN_TOKEN) {
      throw new HttpError(403, "Apenas administradores.");
    }
    const corpo = await lerCorpo(req);
    const conexaoId = typeof corpo.conexaoId === "string" ? corpo.conexaoId : "";
    if (!conexaoId) {
      throw new HttpError(400, "Informe conexaoId.");
    }
    emTransacao(() => {
      const conexao = obterConexao(conexaoId);
      if (!conexao) {
        throw new HttpError(404, "Conexão não encontrada.");
      }
      const agora = Date.now();
      db.prepare("UPDATE conexoes SET status = 'removida', ultima_atividade = ? WHERE id = ?").run(
        agora,
        conexaoId
      );
      db.prepare(
        `UPDATE dispositivos
            SET conexao_ativa_id = NULL, status = 'configurando', ultima_atividade = ?
          WHERE id = ?`
      ).run(agora, conexao.dispositivo_transmissor_id);
      db.prepare(
        `UPDATE dispositivos
            SET conexao_ativa_id = NULL, status = 'configurando', ultima_atividade = ?
          WHERE id = ?`
      ).run(agora, conexao.dispositivo_receptor_id);
    });
    responder(res, 200, { ok: true });
    return;
  }

  throw new HttpError(404, "Rota não encontrada.");
}

const servidor = createServer((req, res) => {
  tratar(req, res).catch((erro: unknown) => {
    if (erro instanceof HttpError) {
      responder(res, erro.status, { erro: erro.message });
      return;
    }
    console.error("Erro interno:", erro);
    responder(res, 500, { erro: "Erro interno do servidor." });
  });
});

async function encerrar(): Promise<void> {
  try {
    await sincronizarBanco();
  } finally {
    process.exit(0);
  }
}

async function principal(): Promise<void> {
  try {
    const estado = await restaurarBancoRemoto();
    if (estado === "restaurado") console.log("Banco restaurado do Upstash.");
    if (estado === "desligado") console.log("Persistência remota desligada (banco só local).");
  } catch (erro) {
    console.error("Falha ao restaurar o banco do Upstash:", erro);
  }
  abrirBanco();
  servidor.listen(PORTA, "0.0.0.0", () => {
    console.log(`Servidor da Campainha ouvindo em http://0.0.0.0:${PORTA}`);
    console.log("Entrega de chamadas: stream direto no próprio servidor");
    if (armazenamentoRemotoAtivo()) console.log("Persistência: Upstash Redis (REST)");
  });
}

process.on("SIGTERM", () => void encerrar());
process.on("SIGINT", () => void encerrar());

void principal();
