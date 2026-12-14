'use strict';
// Baixa automática: normas do Banco Central e do CMN que a Busca de normas marca como revogadas ou canceladas
// passam para o status "Revogada". A análise anterior fica guardada no histórico da norma.
const { q, tx } = require('../db');
const { registrarAuditoria } = require('../colecoes');
const { buscar } = require('./util');
const { mapear } = require('./bcb');

const POR_PAGINA = 500;
const PARALELO = 4;
const CONSULTA = 'ContentType:normativo AND contentSource:normativos AND (RevogadoOWSBOOL:1 OR CanceladoOWSBOOL:1)';

const urlPagina = inicio => 'https://www.bcb.gov.br/api/search/app/normativos/buscanormativos?querytext=' + encodeURIComponent(CONSULTA)
  + `&rowlimit=${POR_PAGINA}&startrow=${inicio}&sortlist=` + encodeURIComponent('Data1OWSDATE:descending');

const cite = n => `${n.tipo} ${n.orgao === 'BACEN' ? 'BCB' : n.orgao} nº ${n.numero}`;

async function pagina(inicio) {
  const j = await buscar(urlPagina(inicio), { tipo: 'json' });
  if (!j || !Array.isArray(j.Rows)) throw new Error('Resposta inesperada da API do Banco Central');
  return j;
}

// Lista completa de normas revogadas/canceladas no BCB, como chaves (órgão|tipo|número)
async function chavesRevogadas() {
  const primeira = await pagina(0);
  const total = primeira.TotalRows || 0;
  const chaves = new Set(mapear(primeira.Rows).map(n => n.chave));
  const inicios = [];
  for (let i = POR_PAGINA; i < total; i += POR_PAGINA) inicios.push(i);
  let lidas = primeira.Rows.length;
  while (inicios.length) {
    const lote = inicios.splice(0, PARALELO);
    const res = await Promise.all(lote.map(pagina));
    for (const j of res) { lidas += j.Rows.length; for (const n of mapear(j.Rows)) chaves.add(n.chave); }
  }
  return { chaves, total, lidas };
}

async function baixarRevogadas() {
  const { chaves, total, lidas } = await chavesRevogadas();
  if (!chaves.size) return { baixadas: [], total, lidas };
  const r = await q(`SELECT id, orgao, tipo, numero, chave, status, aplicabilidade, plano_acao, prazo_acordado, plano_descricao,
                            risco_responsavel, criticidade, observacoes, historico_analises
                       FROM normas
                      WHERE orgao IN ('BACEN','CMN') AND status <> 'Revogada' AND excluido_em IS NULL`);
  const alvo = r.rows.filter(n => chaves.has(n.chave));
  if (!alvo.length) return { baixadas: [], total, lidas };
  const agora = new Date().toISOString();
  await tx(async c => {
    for (const n of alvo) {
      let h = [];
      try { h = JSON.parse(n.historico_analises || '[]'); if (!Array.isArray(h)) h = []; } catch { h = []; }
      h.push({
        em: agora, por: '', motivo: 'Revogada na Busca de normas do Banco Central', resultado: 'Baixa automática',
        status: n.status || '', aplicabilidade: n.aplicabilidade || '', planoAcao: n.plano_acao || '',
        prazoAcordado: n.prazo_acordado || '',
        planoDescricao: n.plano_descricao || '', riscoResponsavel: n.risco_responsavel || '',
        criticidade: n.criticidade || '', observacoes: n.observacoes || '',
      });
      await c.query(`UPDATE normas SET status = 'Revogada', historico_analises = $2, atualizado_em = now(), atualizado_por = NULL WHERE id = $1`,
        [n.id, JSON.stringify(h.slice(-30))]);
    }
    const lista = alvo.map(cite);
    await registrarAuditoria({
      acao: 'Revogou', tipo: 'Norma',
      ref: `${alvo.length} ${alvo.length === 1 ? 'norma revogada' : 'normas revogadas'} no Banco Central`,
      detalhe: lista.slice(0, 30).join('; ') + (lista.length > 30 ? `; e mais ${lista.length - 30}` : ''),
    }, null, c);
  });
  return { baixadas: alvo.map(cite), total, lidas };
}

module.exports = { baixarRevogadas };
