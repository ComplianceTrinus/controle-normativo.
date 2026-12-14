'use strict';
// Integração somente leitura para assistentes de IA (Claude e Microsoft Copilot) via MCP — Model Context Protocol.
// Endpoint: POST /mcp/<chave> (Claude) ou POST /mcp com "Authorization: Bearer <chave>" (Copilot Studio).
// A chave é gerada por um Admin em Configurações > Integrações; o sistema guarda só o hash (SHA-256).
const crypto = require('crypto');
const express = require('express');
const { q } = require('./db');
const { lerSistema, gravarSistema, registrarAuditoria } = require('./colecoes');

const ID_SISTEMA = 'integracao';
const ACERVO_ATE = '2025-01-01';
const VERSOES = ['2025-06-18', '2025-03-26', '2024-11-05'];

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const hojeSP = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const somar = (iso, d) => { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); };

// ---- Chave ----
let cache = { em: 0, dados: null };
async function estado() {
  if (Date.now() - cache.em < 60_000) return cache.dados;
  cache = { em: Date.now(), dados: (await lerSistema(ID_SISTEMA)) || null };
  return cache.dados;
}

async function chaveValida(chave) {
  const e = await estado();
  if (!e || !e.hash || !chave || !/^rt_[a-f0-9]{40}$/.test(chave)) return false;
  const a = Buffer.from(sha(chave)), b = Buffer.from(e.hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  if (!e.ultimoUso || Date.now() - Date.parse(e.ultimoUso) > 3600_000) {
    e.ultimoUso = new Date().toISOString();
    gravarSistema(ID_SISTEMA, e).catch(() => {});
  }
  return true;
}

async function gerarChave(usuario) {
  const chave = 'rt_' + crypto.randomBytes(20).toString('hex');
  const dados = { hash: sha(chave), final: chave.slice(-4), criadaEm: new Date().toISOString(), criadaPor: usuario.nome || '', ultimoUso: null };
  await gravarSistema(ID_SISTEMA, dados);
  cache = { em: Date.now(), dados };
  await registrarAuditoria({ acao: 'Gerou', tipo: 'Configuração', ref: 'Chave de integração (Claude e Copilot)', detalhe: 'Chave terminada em ' + dados.final }, usuario.id);
  return chave;
}

async function revogarChave(usuario) {
  await gravarSistema(ID_SISTEMA, {});
  cache = { em: Date.now(), dados: {} };
  await registrarAuditoria({ acao: 'Revogou', tipo: 'Configuração', ref: 'Chave de integração (Claude e Copilot)', detalhe: '' }, usuario.id);
}

async function situacao() {
  const e = (await lerSistema(ID_SISTEMA)) || {};
  return e.hash ? { ativa: true, final: e.final, criadaEm: e.criadaEm, criadaPor: e.criadaPor, ultimoUso: e.ultimoUso } : { ativa: false };
}

// ---- Consultas ----
const SIGLA = { BACEN: 'BCB' };
const cite = n => `${n.tipo} ${SIGLA[n.orgao] || n.orgao} nº ${n.numero}`;
const situacaoNorma = n => (n.status || 'Nova') === 'Nova' && n.data_publicacao && n.data_publicacao < ACERVO_ATE ? 'Acervo' : (n.status || 'Nova');
const SQL_SIT = `CASE WHEN status = 'Nova' AND data_publicacao < '${ACERVO_ATE}' THEN 'Acervo' ELSE status END`;
const limiteDe = (v, pad, max) => Math.max(1, Math.min(max, parseInt(v, 10) || pad));
const corta = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const semAcento = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function normaCurta(n) {
  return {
    id: n.id, norma: cite(n), orgao: n.orgao, publicacao: n.data_publicacao || null, ementa: corta(n.ementa, 400),
    situacao: situacaoNorma(n), aplicabilidade: n.aplicabilidade || null, risco: n.criticidade || null,
    area: n.area || null, responsavel: n.responsavel || null, prazo_adequacao: n.prazo_adequacao || null,
  };
}

async function resumo() {
  const hoje = hojeSP();
  const [st, ac, ob, rec] = await Promise.all([
    q(`SELECT ${SQL_SIT} AS s, count(*)::int AS n FROM normas WHERE excluido_em IS NULL GROUP BY 1`),
    q(`SELECT count(*) FILTER (WHERE status IN ('Aberta','Em andamento'))::int AS abertas,
              count(*) FILTER (WHERE status IN ('Aberta','Em andamento') AND prazo < $1)::int AS atrasadas
         FROM acoes WHERE excluido_em IS NULL`, [hoje]),
    q(`SELECT count(*) FILTER (WHERE NOT concluida AND proximo_vencimento < $1)::int AS vencidas,
              count(*) FILTER (WHERE NOT concluida AND proximo_vencimento BETWEEN $1 AND $2)::int AS proximos_30_dias
         FROM obrigacoes WHERE excluido_em IS NULL`, [hoje, somar(hoje, 30)]),
    q(`SELECT count(*)::int AS n FROM normas WHERE excluido_em IS NULL AND data_publicacao >= $1`, [somar(hoje, -7)]),
  ]);
  const normas = Object.fromEntries(st.rows.map(r => [r.s, r.n]));
  return {
    data: hoje,
    normas_por_situacao: normas,
    total_normas: st.rows.reduce((a, r) => a + r.n, 0),
    normas_publicadas_ultimos_7_dias: rec.rows[0].n,
    planos_de_acao: ac.rows[0],
    obrigacoes: ob.rows[0],
    observacao: 'Acervo = normas publicadas antes de 2025 que não foram analisadas; não contam como novas.',
  };
}

async function buscarNormas(a) {
  const w = ['excluido_em IS NULL'], p = [];
  const add = (sql, v) => { p.push(v); w.push(sql.replace('?', '$' + p.length)); };
  if (a.texto) {
    for (const t of String(a.texto).split(/\s+/).filter(Boolean).slice(0, 6)) {
      add(`translate(lower(coalesce(ementa,'') || ' ' || coalesce(tema,'') || ' ' || numero || ' ' || tipo || ' ' || coalesce(area,'')),
            'áàâãéêíóôõúüç', 'aaaaeeiooouuc') LIKE ?`, '%' + semAcento(t).replace(/[%_]/g, '') + '%');
    }
  }
  if (a.orgao) add('upper(orgao) = upper(?)', String(a.orgao) === 'BCB' ? 'BACEN' : String(a.orgao));
  if (a.situacao) add(`${SQL_SIT} = ?`, String(a.situacao));
  if (a.aplicabilidade) add('aplicabilidade = ?', String(a.aplicabilidade));
  if (a.risco) add('criticidade = ?', String(a.risco));
  if (a.area) add(`translate(lower(coalesce(area,'')), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') LIKE ?`, '%' + semAcento(a.area) + '%');
  if (a.publicada_desde) add('data_publicacao >= ?', String(a.publicada_desde));
  if (a.publicada_ate) add('data_publicacao <= ?', String(a.publicada_ate));
  const lim = limiteDe(a.limite, 20, 100);
  const r = await q(`SELECT *, count(*) OVER()::int AS _total FROM normas WHERE ${w.join(' AND ')}
                     ORDER BY data_publicacao DESC NULLS LAST LIMIT ${lim}`, p);
  return { total_encontrado: r.rows[0] ? r.rows[0]._total : 0, mostrando: r.rows.length, normas: r.rows.map(normaCurta) };
}

async function obterNorma(a) {
  let r;
  if (a.id) r = await q('SELECT * FROM normas WHERE id = $1 AND excluido_em IS NULL', [String(a.id)]);
  else if (a.numero) {
    const num = String(a.numero).replace(/\D/g, '');
    const p = [num], w = [`regexp_replace(numero, '\\D', '', 'g') = $1`, 'excluido_em IS NULL'];
    if (a.orgao) { p.push(String(a.orgao) === 'BCB' ? 'BACEN' : String(a.orgao)); w.push(`upper(orgao) = upper($${p.length})`); }
    if (a.tipo) { p.push('%' + semAcento(a.tipo) + '%'); w.push(`translate(lower(tipo), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') LIKE $${p.length}`); }
    r = await q(`SELECT * FROM normas WHERE ${w.join(' AND ')} ORDER BY data_publicacao DESC NULLS LAST LIMIT 5`, p);
  } else return { erro: 'Informe o id ou o número da norma.' };
  if (!r.rows.length) return { erro: 'Norma não encontrada.' };
  if (r.rows.length > 1) return { varias_encontradas: r.rows.map(normaCurta), dica: 'Informe também o órgão e o tipo, ou use o id.' };
  const n = r.rows[0];
  const [ac, ob] = await Promise.all([
    q(`SELECT descricao, responsavel, area, prazo, status, concluida_em FROM acoes WHERE norma_id = $1 AND excluido_em IS NULL ORDER BY prazo NULLS LAST`, [n.id]),
    q(`SELECT titulo, periodicidade, proximo_vencimento, prazo_interno, responsavel, concluida FROM obrigacoes WHERE norma_id = $1 AND excluido_em IS NULL`, [n.id]),
  ]);
  let hist = [];
  try { hist = JSON.parse(n.historico_analises || '[]'); } catch { hist = []; }
  return {
    ...normaCurta(n), ementa: n.ementa, tema: n.tema || null, vigencia: n.vigencia || null, link: n.link || null,
    plano_de_acao: n.plano_acao || null, plano_inicio: n.plano_inicio || null, plano_fim: n.prazo_acordado || null, plano_descricao: n.plano_descricao || null,
    risco_assumido_por: n.risco_responsavel || null, justificativa_do_risco: n.risco_justificativa || null,
    envio_ao_regulador: n.envio_regulador || null, atualizar_politica_interna: n.atualiza_politica || null,
    observacoes: n.observacoes || null, triada_em: n.triada_em || null, analisada_em: n.analisada_em || null,
    acoes: ac.rows, obrigacoes: ob.rows,
    analises_anteriores: (Array.isArray(hist) ? hist : []).slice(-5).map(h => ({ em: h.em, resultado: h.resultado, motivo: h.motivo, status_anterior: h.status })),
  };
}

async function listarPlanos(a) {
  const hoje = hojeSP(), w = ['a.excluido_em IS NULL'], p = [];
  const sit = a.situacao || 'abertas';
  if (sit === 'abertas') w.push(`a.status IN ('Aberta','Em andamento')`);
  else if (sit === 'atrasadas') { p.push(hoje); w.push(`a.status IN ('Aberta','Em andamento') AND a.prazo < $${p.length}`); }
  else if (sit === 'concluidas') w.push(`a.status = 'Concluída'`);
  if (a.area) { p.push('%' + semAcento(a.area) + '%'); w.push(`translate(lower(coalesce(a.area,'')), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') LIKE $${p.length}`); }
  if (a.responsavel) { p.push('%' + semAcento(a.responsavel) + '%'); w.push(`translate(lower(coalesce(a.responsavel,'')), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') LIKE $${p.length}`); }
  const lim = limiteDe(a.limite, 30, 200);
  const r = await q(`SELECT a.*, n.tipo, n.orgao, n.numero, count(*) OVER()::int AS _total
                       FROM acoes a LEFT JOIN normas n ON n.id = a.norma_id
                      WHERE ${w.join(' AND ')} ORDER BY a.prazo NULLS LAST LIMIT ${lim}`, p);
  return {
    total_encontrado: r.rows[0] ? r.rows[0]._total : 0,
    acoes: r.rows.map(x => ({
      acao: x.descricao, norma: x.numero ? cite(x) : null, norma_id: x.norma_id, responsavel: x.responsavel || null, area: x.area || null,
      prazo: x.prazo || null, status: x.status, atrasada: ['Aberta', 'Em andamento'].includes(x.status) && !!x.prazo && x.prazo < hoje,
      concluida_em: x.concluida_em || null,
    })),
  };
}

async function listarObrigacoes(a) {
  const hoje = hojeSP(), w = ['o.excluido_em IS NULL'], p = [];
  const sit = a.situacao || 'proximas';
  if (sit === 'vencidas') { p.push(hoje); w.push(`NOT o.concluida AND o.proximo_vencimento < $${p.length}`); }
  else if (sit === 'proximas') { p.push(hoje, somar(hoje, limiteDe(a.dias, 30, 365))); w.push(`NOT o.concluida AND o.proximo_vencimento BETWEEN $${p.length - 1} AND $${p.length}`); }
  if (a.area) { p.push('%' + semAcento(a.area) + '%'); w.push(`translate(lower(coalesce(o.area,'')), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') LIKE $${p.length}`); }
  const lim = limiteDe(a.limite, 30, 200);
  const r = await q(`SELECT o.*, n.tipo, n.orgao AS n_orgao, n.numero FROM obrigacoes o LEFT JOIN normas n ON n.id = o.norma_id
                      WHERE ${w.join(' AND ')} ORDER BY o.proximo_vencimento NULLS LAST LIMIT ${lim}`, p);
  return {
    obrigacoes: r.rows.map(o => ({
      obrigacao: o.titulo, empresa: o.empresa || null, orgao: o.orgao, periodicidade: o.periodicidade,
      prazo_legal: o.proximo_vencimento || null, prazo_interno: o.prazo_interno || null,
      responsavel: o.responsavel || null, area: o.area || null, aprovador: o.aprovador || null,
      norma: o.numero ? cite({ tipo: o.tipo, orgao: o.n_orgao, numero: o.numero }) : null,
      ultimo_envio: o.ultimo_envio || null, concluida: o.concluida,
      vencida: !o.concluida && !!o.proximo_vencimento && o.proximo_vencimento < hoje,
    })),
  };
}

// ---- Ferramentas MCP ----
const SITUACOES = ['Nova', 'Em análise', 'Aplicável', 'Não aplicável', 'Adequada', 'Revogada', 'Acervo'];
const LEITURA = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const FERRAMENTAS = [
  {
    name: 'resumo_regulatorio', title: 'Resumo do Regulatório Trinus',
    description: 'Panorama do controle normativo da Trinus: quantidade de normas por situação, normas publicadas nos últimos 7 dias, planos de ação abertos e atrasados e obrigações vencidas ou vencendo em 30 dias.',
    inputSchema: { type: 'object', properties: {} }, fn: resumo,
  },
  {
    name: 'buscar_normas', title: 'Buscar normas',
    description: 'Busca normas (BACEN, CMN, CVM, ANBIMA e outros) no Regulatório Trinus por texto da ementa/tema/número, órgão, situação, aplicabilidade, risco, área e período de publicação. Devolve as mais recentes primeiro.',
    inputSchema: {
      type: 'object',
      properties: {
        texto: { type: 'string', description: 'Palavras para procurar na ementa, tema, número ou área. Ex.: "PLD", "4.966", "câmbio"' },
        orgao: { type: 'string', description: 'BACEN, CMN, CVM, ANBIMA, B3, Receita Federal etc.' },
        situacao: { type: 'string', enum: SITUACOES, description: 'Acervo = anteriores a 2025 sem análise' },
        aplicabilidade: { type: 'string', enum: ['Aplicável', 'Não aplicável'] },
        risco: { type: 'string', enum: ['Baixa', 'Média', 'Alta'] },
        area: { type: 'string', description: 'Área responsável (parte do nome)' },
        publicada_desde: { type: 'string', description: 'AAAA-MM-DD' },
        publicada_ate: { type: 'string', description: 'AAAA-MM-DD' },
        limite: { type: 'integer', description: 'Máximo de normas (padrão 20, até 100)' },
      },
    },
    fn: buscarNormas,
  },
  {
    name: 'obter_norma', title: 'Detalhes de uma norma',
    description: 'Ficha completa de uma norma: ementa, situação, aplicabilidade, risco, área, plano de ação, ações, obrigações vinculadas, observações e análises anteriores. Informe o id (de buscar_normas) ou o número (com órgão e tipo, se houver mais de uma).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        numero: { type: 'string', description: 'Ex.: "4.966" ou "175"' },
        orgao: { type: 'string', description: 'BACEN, CMN, CVM…' },
        tipo: { type: 'string', description: 'Resolução, Circular, Instrução Normativa…' },
      },
    },
    fn: obterNorma,
  },
  {
    name: 'listar_planos_acao', title: 'Planos de ação',
    description: 'Ações dos planos de adequação às normas, com responsável, área, prazo e status. Use situacao "atrasadas" para as vencidas.',
    inputSchema: {
      type: 'object',
      properties: {
        situacao: { type: 'string', enum: ['abertas', 'atrasadas', 'concluidas', 'todas'], description: 'Padrão: abertas' },
        area: { type: 'string' }, responsavel: { type: 'string' },
        limite: { type: 'integer', description: 'Padrão 30, até 200' },
      },
    },
    fn: listarPlanos,
  },
  {
    name: 'listar_obrigacoes', title: 'Obrigações regulatórias',
    description: 'Obrigações periódicas com reguladores (envios, relatórios), com prazo legal, prazo interno, responsável e aprovador.',
    inputSchema: {
      type: 'object',
      properties: {
        situacao: { type: 'string', enum: ['proximas', 'vencidas', 'todas'], description: 'Padrão: proximas' },
        dias: { type: 'integer', description: 'Janela para "proximas" (padrão 30)' },
        area: { type: 'string' },
        limite: { type: 'integer', description: 'Padrão 30, até 200' },
      },
    },
    fn: listarObrigacoes,
  },
];

const INSTRUCOES = 'Regulatório Trinus: controle normativo do Compliance da Trinus (normas de BACEN, CMN, CVM, ANBIMA e outros, '
  + 'análise de aplicabilidade, planos de ação e obrigações regulatórias). Acesso somente leitura. Comece por resumo_regulatorio ou buscar_normas.';

async function tratarMensagem(m) {
  const id = m && m.id;
  const ok = result => ({ jsonrpc: '2.0', id, result });
  const erro = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return erro(-32600, 'Requisição inválida');
  if (id === undefined || id === null) return null; // notificação
  switch (m.method) {
    case 'initialize': {
      const pedida = m.params && m.params.protocolVersion;
      return ok({
        protocolVersion: VERSOES.includes(pedida) ? pedida : VERSOES[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'regulatorio-trinus', title: 'Regulatório Trinus', version: '1.0.0' },
        instructions: INSTRUCOES,
      });
    }
    case 'ping': return ok({});
    case 'tools/list':
      return ok({ tools: FERRAMENTAS.map(({ fn, ...t }) => ({ ...t, annotations: { title: t.title, ...LEITURA } })) });
    case 'tools/call': {
      const nome = m.params && m.params.name;
      const f = FERRAMENTAS.find(x => x.name === nome);
      if (!f) return erro(-32602, 'Ferramenta desconhecida: ' + nome);
      try {
        const r = await f.fn((m.params && m.params.arguments) || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(r) }], structuredContent: r, isError: !!r.erro });
      } catch (e) {
        console.error('[mcp]', nome, e);
        return ok({ content: [{ type: 'text', text: 'Não foi possível consultar o Regulatório Trinus agora.' }], isError: true });
      }
    }
    default: return erro(-32601, 'Método não suportado: ' + m.method);
  }
}

// Limite simples por instância: 120 chamadas por minuto
let janela = { em: 0, n: 0 };
const excedeu = () => { const t = Date.now(); if (t - janela.em > 60_000) janela = { em: t, n: 0 }; return ++janela.n > 120; };

function chaveDe(req) {
  if (req.params.chave) return req.params.chave;
  const a = req.get('authorization') || '';
  if (/^Bearer\s+/i.test(a)) return a.replace(/^Bearer\s+/i, '').trim();
  return (req.get('x-api-key') || '').trim();
}

const router = express.Router();
// Sem OAuth: a chave vai na URL ou no cabeçalho. Responde 404 para os clientes MCP não tentarem login.
router.get('/.well-known/*', (req, res) => res.status(404).json({ erro: 'Não encontrado.' }));
router.all(['/mcp', '/mcp/:chave'], express.json({ limit: '256kb' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!(await chaveValida(chaveDe(req)).catch(() => false))) {
    return res.status(401).set('WWW-Authenticate', 'Bearer').json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Chave de integração inválida ou revogada.' } });
  }
  if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').end();
  if (excedeu()) return res.status(429).json({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'Muitas chamadas. Tente em um minuto.' } });
  const corpo = req.body;
  if (Array.isArray(corpo)) {
    const out = (await Promise.all(corpo.map(tratarMensagem))).filter(Boolean);
    return out.length ? res.json(out) : res.status(202).end();
  }
  const r = await tratarMensagem(corpo);
  return r ? res.json(r) : res.status(202).end();
});

module.exports = { router, gerarChave, revogarChave, situacao, tratarMensagem };
