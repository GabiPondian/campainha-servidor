/**
 * Teste de ponta a ponta do servidor + ntfy (sem celulares).
 * Uso: node scripts/teste-fim-a-fim.js http://127.0.0.1:3010
 */
const BASE = (process.argv[2] || "http://127.0.0.1:3010").replace(/\/+$/, "");
const NTFY = (process.env.NTFY_BASE || "https://ntfy.sh").replace(/\/+$/, "");

let falhas = 0;
function verificar(condicao, mensagem) {
  if (condicao) {
    console.log("OK  -", mensagem);
  } else {
    falhas++;
    console.log("FALHA -", mensagem);
  }
}

async function req(metodo, caminho, corpo, credencial) {
  const headers = { "Content-Type": "application/json" };
  if (credencial) headers.Authorization = `Bearer ${credencial.id}.${credencial.token}`;
  const resp = await fetch(`${BASE}${caminho}`, {
    method: metodo,
    headers,
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  let dados = null;
  try {
    dados = await resp.json();
  } catch {
    dados = null;
  }
  return { status: resp.status, dados };
}

function credencialDe(registro) {
  return { id: registro.dispositivo.id, token: registro.token };
}

async function assinarNtfy(topico, aoReceber) {
  const controlador = new AbortController();
  const r = await fetch(`${NTFY}/${encodeURIComponent(topico)}/json`, {
    signal: controlador.signal,
    headers: { Accept: "application/x-ndjson" },
  });
  (async () => {
    const leitor = r.body.getReader();
    const decodificador = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        buffer += decodificador.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const linha = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!linha.startsWith("{")) continue;
          try {
            const evento = JSON.parse(linha);
            if (evento.event === "message") aoReceber(evento);
          } catch {
            // ignora linhas inválidas
          }
        }
      }
    } catch {
      // conexão encerrada pelo AbortController
    }
  })();
  return () => controlador.abort();
}

(async () => {
  const saude = await req("GET", "/api/saude");
  verificar(saude.status === 200 && saude.dados.ok === true, "GET /api/saude responde ok");

  const rec = (await req("POST", "/api/dispositivos/registrar", { papel: "receptor", nome: "Receptor Teste" })).dados;
  const tra = (await req("POST", "/api/dispositivos/registrar", { papel: "transmissor", nome: "Transmissor Teste" })).dados;
  const credRec = credencialDe(rec);
  const credTra = credencialDe(tra);
  verificar(Boolean(rec.dispositivo.topicoNtfy && tra.dispositivo.id), "Dois dispositivos registrados (com tópico ntfy secreto)");

  // Assina o tópico do receptor antes da chamada
  const recebidas = [];
  const cancelarAssinatura = await assinarNtfy(rec.dispositivo.topicoNtfy, (evento) => recebidas.push(evento));
  await new Promise((r) => setTimeout(r, 1200));

  // Pareamento
  const cod = await req("POST", "/api/pareamento/codigo", undefined, credRec);
  verificar(cod.status === 200 && /^[A-Z0-9]{6}$/.test(cod.dados.codigo), `Receptor gerou código ${cod.dados?.codigo}`);

  const par = await req("POST", "/api/pareamento/confirmar", { codigo: cod.dados.codigo }, credTra);
  verificar(par.status === 200 && par.dados.conexaoId && !par.dados.jaPareado, "Transmissor pareou com o código");

  const par2 = await req("POST", "/api/pareamento/confirmar", { codigo: cod.dados.codigo }, credTra);
  verificar(par2.status === 200 && par2.dados.jaPareado === true && par2.dados.conexaoId === par.dados.conexaoId, "Reenvio do pareamento devolve o mesmo vínculo (idempotente)");

  const rec2 = (await req("POST", "/api/dispositivos/registrar", { papel: "receptor", nome: "Outro receptor" })).dados;
  const reuso = await req("POST", "/api/pareamento/confirmar", { codigo: cod.dados.codigo }, credencialDe(rec2));
  verificar(reuso.status === 409, "Código já usado é recusado para outro aparelho");

  const estadoRec = await req("GET", "/api/estado", undefined, credRec);
  verificar(estadoRec.dados?.conexao?.status === "ativa", "Estado do receptor mostra vínculo ativo");
  const estadoTra = await req("GET", "/api/estado", undefined, credTra);
  verificar(estadoTra.dados?.conexao?.id === par.dados.conexaoId, "Estado do transmissor mostra o mesmo vínculo");

  // Chamada
  const chamadaId = `teste-${Date.now()}`;
  const env = await req("POST", "/api/chamadas", { chamadaId }, credTra);
  verificar(env.status === 200 && env.dados.ok === true && env.dados.duplicada === false, "Chamada enviada pelo transmissor");

  const dup = await req("POST", "/api/chamadas", { chamadaId }, credTra);
  verificar(dup.status === 200 && dup.dados.duplicada === true, "Mesmo chamadaId não duplica a chamada");

  // Espera o push chegar pelo ntfy
  const limite = Date.now() + 20000;
  while (recebidas.length === 0 && Date.now() < limite) {
    await new Promise((r) => setTimeout(r, 300));
  }
  cancelarAssinatura();
  const evento = recebidas.find((e) => {
    try {
      return JSON.parse(e.message).chamadaId === chamadaId;
    } catch {
      return false;
    }
  });
  verificar(Boolean(evento), "Push da chamada chegou pelo ntfy.sh no tópico do receptor");
  if (evento) {
    const payload = JSON.parse(evento.message);
    verificar(payload.tipo === "chamada" && payload.transmissorNome === "Transmissor Teste", "Conteúdo do push tem tipo e nome do transmissor");
  }

  const historico = await req("GET", "/api/chamadas", undefined, credRec);
  verificar(
    historico.status === 200 &&
      historico.dados.chamadas[0]?.id === chamadaId &&
      historico.dados.chamadas[0]?.statusEnvio === "enviada" &&
      historico.dados.chamadas[0]?.statusRecebimento === "pendente",
    "Histórico do receptor tem a chamada com status inicial correto"
  );

  const ack = await req(
    "POST",
    `/api/chamadas/${chamadaId}/status`,
    { statusRecebimento: "entregue", statusReproducao: "reproduzido" },
    credRec
  );
  verificar(ack.status === 200 && ack.dados.chamada.statusReproducao === "reproduzido", "Receptor confirmou entrega e alerta reproduzido");

  const ackErrado = await req(
    "POST",
    `/api/chamadas/${chamadaId}/status`,
    { statusRecebimento: "entregue" },
    credTra
  );
  verificar(ackErrado.status === 403, "Transmissor não pode confirmar status da chamada");

  const rapida = await req("POST", "/api/chamadas", { chamadaId: `teste-rapida-${Date.now()}` }, credTra);
  verificar(rapida.status === 429, "Segunda chamada em menos de 2,5 s é recusada");

  const limpeza = await req("DELETE", "/api/chamadas", undefined, credRec);
  verificar(limpeza.status === 200 && limpeza.dados.removidas >= 1, "Histórico foi limpo");
  const aposLimpar = await req("GET", "/api/estado", undefined, credRec);
  verificar(aposLimpar.dados?.conexao?.status === "ativa", "Limpar histórico manteve o vínculo ativo");
  const histVazio = await req("GET", "/api/chamadas", undefined, credRec);
  verificar(histVazio.dados?.chamadas.length === 0, "Histórico ficou vazio");

  console.log(falhas === 0 ? "\nTODOS OS TESTES PASSARAM" : `\n${falhas} TESTE(S) FALHARAM`);
  process.exit(falhas === 0 ? 0 : 1);
})().catch((erro) => {
  console.error("Erro no teste:", erro);
  process.exit(1);
});
