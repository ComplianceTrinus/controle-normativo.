'use strict';
// Integração para assistentes de IA (consulta + registro de sugestão) (Claude e Microsoft Copilot) via MCP — Model Context Protocol.
// Endpoint: POST /mcp/<chave> (Claude) ou POST /mcp com "Authorization: Bearer <chave>" (Copilot Studio).
// A chave é gerada por um Admin em Configurações > Integrações; o sistema guarda só o hash (SHA-256).
const crypto = require('crypto');
const express = require('express');
const { q } = require('./db');
const { lerSistema, gravarSistema, registrarAuditoria, listarAreas } = require('./colecoes');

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

// ---- Perfil regulatório do grupo (editável em Configurações > Integrações) ----
const ID_PERFIL = 'perfil_regulatorio';
const PERFIL_PADRAO = [
  'Regime prudencial (primeiro filtro): todas as entidades estão no S4 e no conglomerado Tipo 3 (Res. BCB 199, 200, 265, 331 e 334). Não se aplicam regras exclusivas de Tipo 1 (ex.: Res. CMN 4.557, 4.945, 4.955, 4.958), de S1/S2 (LCR, NSFR, ICAAP, modelos internos) nem de S5 (PRS5, RWAS5).',
  'Entidades do grupo Trinus:',
  '- Trinus DTVM: regulada pelo BCB e pela CVM. Faz distribuição, custódia e agente fiduciário. Aderente aos Códigos ANBIMA de Ofertas Públicas, de Distribuição e de Negociação de Instrumentos Financeiros. Desde as Res. BCB 367 e 368/2024 está no escopo das Res. BCB 2, 5, 6, 7, 8, 9, 13, 15, 28, 33, 59, 65, 66, 85, 92, 93, 120, 146, 155, 168, 170 e 260; as Res. CMN 5.116 e 5.117 a excluíram de várias resoluções do CMN (4.595, 4.860, 4.893, 4.949, 4.968, 4.984 e outras).',
  '- Trinus SCD: sociedade de crédito direto (Res. CMN 5.050). Crédito, conta de pagamento, emissão de moeda eletrônica e Pix (sem Pix Automático e sem Pix Saque/Troco). Aderente à autorregulação de consignado da FEBRABAN e endossante de consignado CLT (Crédito do Trabalhador). Valem para ela as resoluções do CMN para instituições financeiras.',
  '- SCFI (sociedade de crédito, financiamento e investimento): capta por CDB (associada ao FGC) e emite LCI, CCB e CCI. Não capta poupança nem depósito à vista.',
  '- Gestoras de fundos de investimento: reguladas pela CVM (Res. CVM 175 e 21) e aderentes ao Código ANBIMA de Administração e Gestão de Recursos de Terceiros (certificações, REUNE). Atuam com FIDC.',
  '- Obrigações gerais de qualquer empresa (LGPD e ANPD, Receita Federal e demais normas tributárias, MTE e demais normas trabalhistas e previdenciárias, societárias, anticorrupção, consumidor) valem para todas as empresas do grupo: as reguladas (DTVM, SCD, SCFI, gestoras) e as não reguladas.',
  'Não atua com: poupança, depósito à vista, crédito rural, câmbio, consórcio, cooperativa, Open Finance, cartão de crédito, arrendamento mercantil, consignado INSS, repasses do BNDES, crédito ao setor público, investidores não residentes, ativos virtuais.',
].join('\n');
const COMO_CLASSIFICAR = 'Classifique em filtros, nesta ordem: '
  + '1) Regime prudencial: todas as entidades do grupo estão no S4 e no conglomerado Tipo 3. Norma exclusiva de outro segmento (S1, S2, S3, S5) ou de outro tipo (Tipo 1, Tipo 2) é Não aplicável. '
  + '2) Tipo de instituição: a norma alcança DTVM, SCD, SCFI ou gestora? Se for dirigida só a outro tipo de instituição, é Não aplicável. '
  + '3) Produto ou atividade: a entidade alcançada opera o produto ou a atividade tratada (perfil acima)? Se não opera, é Não aplicável. '
  + 'Normas gerais (LGPD/ANPD, trabalhistas, previdenciárias, tributárias, societárias, anticorrupção, consumidor) não passam pelos filtros 1 e 2: são obrigações de qualquer empresa e alcançam todas as empresas do grupo, reguladas e não reguladas. Classifique como Aplicável quando forem relevantes para o grupo (obrigação nova, mudança de prazo, de alíquota, de procedimento ou de sanção), dizendo quais empresas são alcançadas; avisos, atos internos do órgão e assuntos que não tocam o grupo são Não aplicável. '
  + '4) Precedentes: use para manter coerência com decisões anteriores; quando o precedente contrariar os filtros, aponte a divergência. '
  + 'Na justificativa, diga em qual filtro a norma parou ou qual entidade e atividade ela alcança.';
async function lerPerfil() {
  const e = (await lerSistema(ID_PERFIL)) || {};
  return { texto: e.texto || PERFIL_PADRAO, padrao: !e.texto, em: e.em || null, por: e.por || '' };
}
async function gravarPerfil(texto, usuario) {
  texto = String(texto || '').trim().slice(0, 8000);
  await gravarSistema(ID_PERFIL, texto ? { texto, em: new Date().toISOString(), por: usuario.nome || '' } : {});
  await registrarAuditoria({ acao: 'Alterou', tipo: 'Configuração', ref: 'Perfil regulatório do grupo', detalhe: texto ? texto.length + ' caracteres' : 'Restaurado o padrão' }, usuario.id);
  return lerPerfil();
}

// ---- Consultas ----
const SIGLA = { BACEN: 'BCB' };
const cite = n => `${n.tipo} ${SIGLA[n.orgao] || n.orgao} nº ${n.numero}`;
const temSug = n => !!n.sugestao_ia && n.sugestao_ia.includes('"aplicabilidade":"');
const situacaoNorma = n => (n.status || 'Nova') === 'Nova' && n.data_publicacao && n.data_publicacao < ACERVO_ATE ? 'Acervo'
  : ['Nova', 'Em análise'].includes(n.status || 'Nova') && temSug(n) ? 'Pré-análise' : (n.status || 'Nova');
const SQL_SIT = `CASE WHEN status = 'Nova' AND data_publicacao < '${ACERVO_ATE}' THEN 'Acervo'
  WHEN status IN ('Nova','Em análise') AND coalesce(sugestao_ia,'') LIKE '%"aplicabilidade":"%' THEN 'Pré-análise' ELSE status END`;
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
    observacao: 'Acervo = normas publicadas antes de 2025 que não foram analisadas; Pré-análise = já têm sugestão do agente aguardando o analista (as do Acervo com sugestão continuam contadas no Acervo).',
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

// ---- Apoio à classificação (triagem) ----
const MATRIZ_RISCO = {
  Baixa: ['Normativo de caráter orientativo', 'Ajustes simples e de baixa complexidade', 'Baixo impacto regulatório', 'Sem previsão de penalidades', 'Baixo esforço de implementação'],
  Média: ['Possibilidade de advertência do regulador', 'Necessidade de ajustes internos moderados', 'Vulnerabilidades em controles internos', 'Potencial aplicação de multa em caso de descumprimento', 'Prazo de adequação razoável'],
  Alta: ['Previsão de multas pecuniárias e/ou processos administrativos', 'Necessidade de ajustes estruturais, sistêmicos ou operacionais relevantes', 'Risco de restrições operacionais', 'Potencial impacto na continuidade do negócio', 'Possibilidade de sanções graves em cenários de não conformidade'],
};
const DECIDIDAS = `(aplicabilidade IN ('Aplicável','Não aplicável') OR status IN ('Aplicável','Não aplicável','Adequada'))`;
const TXT = `translate(lower(coalesce(ementa,'') || ' ' || coalesce(tema,'')), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc')`;

async function regrasTriagem() {
  const cfg = (await lerSistema('config')) || {};
  return Array.isArray(cfg.regrasTriagem) ? cfg.regrasTriagem : [];
}
function sugestaoRegras(n, regras) {
  const txt = semAcento((n.ementa || '') + ' ' + (n.tema || ''));
  let tema = '', risco = ''; const areas = [];
  const nivel = { Baixa: 1, Média: 2, Alta: 3 };
  for (const r of regras) {
    const ks = String(r.palavras || '').split(',').map(x => semAcento(x.trim())).filter(Boolean);
    if (!ks.some(k => txt.includes(k))) continue;
    if (!tema && r.tema) tema = r.tema;
    (r.areas || []).forEach(a => { if (!areas.some(x => semAcento(x) === semAcento(a))) areas.push(a); });
    if (r.risco && (!risco || nivel[r.risco] > nivel[risco])) risco = r.risco;
  }
  return tema || areas.length || risco ? { tema: tema || null, areas, risco: risco || null } : null;
}

async function contextoClassificacao() {
  const [perfil, areas, emp, stats, regras] = await Promise.all([
    lerPerfil(),
    listarAreas(),
    q(`SELECT DISTINCT empresa FROM obrigacoes WHERE excluido_em IS NULL AND coalesce(empresa,'') <> '' ORDER BY 1`),
    q(`SELECT orgao, tipo, count(*)::int AS decididas,
              count(*) FILTER (WHERE coalesce(aplicabilidade, CASE WHEN status = 'Não aplicável' THEN 'Não aplicável' ELSE 'Aplicável' END) = 'Aplicável')::int AS aplicaveis
         FROM normas WHERE excluido_em IS NULL AND ${DECIDIDAS}
        GROUP BY 1, 2 HAVING count(*) >= 3 ORDER BY 3 DESC LIMIT 40`),
    regrasTriagem(),
  ]);
  return {
    perfil_regulatorio: perfil.texto,
    como_classificar: COMO_CLASSIFICAR,
    empresas_nas_obrigacoes: emp.rows.map(r => r.empresa),
    areas_responsaveis: areas,
    opcoes: {
      aplicabilidade: ['Aplicável', 'Não aplicável'],
      risco: ['Baixa', 'Média', 'Alta'],
      situacao_apos_analise: ['Em análise', 'Aplicável (em adequação)', 'Adequada (já atendida)', 'Não aplicável'],
      envio_ao_regulador: ['Sim', 'Não'], atualizar_politica_interna: ['Sim', 'Não'],
    },
    matriz_de_risco: MATRIZ_RISCO,
    regra_da_matriz: 'Princípio do maior risco: se houver qualquer critério de um nível mais alto, a norma fica nesse nível.',
    regras_de_triagem: regras.map(r => ({ palavras: r.palavras, tema: r.tema || null, areas: r.areas || [], risco: r.risco || null })),
    historico_por_tipo: stats.rows.map(r => ({ norma: `${r.tipo} ${SIGLA[r.orgao] || r.orgao}`, decididas: r.decididas, aplicaveis: r.aplicaveis, percentual_aplicavel: Math.round(r.aplicaveis / r.decididas * 100) })),
  };
}

async function normasParaTriagem(a) {
  const w = [`excluido_em IS NULL`, a.incluir_acervo ? `status IN ('Nova','Em análise')`
    : `(status = 'Em análise' OR (status = 'Nova' AND (data_publicacao IS NULL OR data_publicacao >= '${ACERVO_ATE}')))`], p = [];
  if (!a.incluir_pre_analisadas) w.push(`coalesce(sugestao_ia,'') NOT LIKE '%"aplicabilidade":"%'`);
  if (a.orgao) { p.push(String(a.orgao) === 'BCB' ? 'BACEN' : String(a.orgao)); w.push(`upper(orgao) = upper($${p.length})`); }
  if (a.somente_novas) w.push(`status = 'Nova'`);
  const lim = limiteDe(a.limite, 15, 50);
  const [r, regras] = await Promise.all([
    q(`SELECT *, count(*) OVER()::int AS _total FROM normas WHERE ${w.join(' AND ')} ORDER BY data_publicacao DESC NULLS LAST LIMIT ${lim}`, p),
    regrasTriagem(),
  ]);
  const perfil = await lerPerfil();
  return {
    total_pendente: r.rows[0] ? r.rows[0]._total : 0,
    perfil_regulatorio: perfil.texto,
    como_classificar: COMO_CLASSIFICAR,
    observacao: 'Só vêm normas ainda sem sugestão: depois de registrar_sugestao, a norma vai para Pré-análise e sai desta lista.',
    normas: r.rows.map(n => ({ ...normaCurta(n), ementa: n.ementa, tema: n.tema || null, link: n.link || null, sugestao_pelas_regras: sugestaoRegras(n, regras) })),
  };
}

const PARADAS = new Set(('dispoe sobre altera alteracao resolucao resolucoes circular carta instrucao normativa conjunta deliberacao oficio '
  + 'para pela pelo pelas pelos como suas seus essa esse este esta demais outras outros providencias institui estabelece regulamenta '
  + 'aplicaveis aplicavel instituicoes instituicao financeiras financeira demais autorizadas funcionar banco central brasil conselho monetario '
  + 'nacional comissao valores mobiliarios redacao dada termos tratam trata acordo relativo relativa nova novo bem ainda entre quando').split(' '));
async function precedentes(a) {
  const palavras = [...new Set(semAcento(a.texto || '').split(/[^a-z0-9]+/).filter(x => x.length >= 4 && !PARADAS.has(x)))].slice(0, 10);
  if (!palavras.length && !a.orgao && !a.tipo) return { erro: 'Informe palavras-chave (texto), órgão ou tipo.' };
  const p = [], w = ['excluido_em IS NULL', DECIDIDAS];
  const score = palavras.map(x => { p.push('%' + x + '%'); return `(${TXT} LIKE $${p.length})::int`; });
  if (a.orgao) { p.push(String(a.orgao) === 'BCB' ? 'BACEN' : String(a.orgao)); w.push(`upper(orgao) = upper($${p.length})`); }
  if (a.tipo) { p.push('%' + semAcento(a.tipo) + '%'); w.push(`translate(lower(tipo), 'áàâãéêíóôõúüç', 'aaaaeeiooouuc') LIKE $${p.length}`); }
  if (a.excluir_id) { p.push(String(a.excluir_id)); w.push(`id <> $${p.length}`); }
  const sc = score.length ? score.join(' + ') : '0';
  const lim = limiteDe(a.limite, 8, 25);
  const r = await q(`SELECT *, (${sc}) AS _score FROM normas WHERE ${w.join(' AND ')} ${score.length ? `AND (${sc}) > 0` : ''}
                     ORDER BY _score DESC, data_publicacao DESC NULLS LAST LIMIT ${lim}`, p);
  return {
    palavras_usadas: palavras,
    precedentes: r.rows.map(n => ({
      id: n.id, norma: cite(n), publicacao: n.data_publicacao || null, ementa: corta(n.ementa, 300),
      aplicabilidade: n.aplicabilidade || (n.status === 'Não aplicável' ? 'Não aplicável' : 'Aplicável'),
      situacao: n.status, risco: n.criticidade || null, area: n.area || null, tema: n.tema || null,
      justificativa_observacoes: corta(n.observacoes, 500) || null, plano_de_acao: n.plano_acao || null,
      envio_ao_regulador: n.envio_regulador || null, atualizar_politica_interna: n.atualiza_politica || null,
      palavras_em_comum: Number(n._score) || 0,
    })),
  };
}

// ---- Registro da sugestão (única escrita da integração: não altera status nem análise) ----
const txt = (v, n) => String(v ?? '').trim().slice(0, n);
async function registrarSugestao(a) {
  if (!a.id) return { erro: 'Informe o id da norma (de obter_norma ou normas_para_triagem).' };
  const r = await q('SELECT id, tipo, orgao, numero FROM normas WHERE id = $1 AND excluido_em IS NULL', [String(a.id)]);
  if (!r.rows.length) return { erro: 'Norma não encontrada.' };
  const ap = ['Aplicável', 'Não aplicável'].includes(a.aplicabilidade) ? a.aplicabilidade : '';
  if (!ap) return { erro: 'aplicabilidade deve ser "Aplicável" ou "Não aplicável".' };
  const sn = v => (['Sim', 'Não'].includes(v) ? v : '');
  const sug = {
    em: new Date().toISOString(), fonte: txt(a.fonte, 60) || 'Agente Regulatório',
    resumo: txt(a.resumo, 1200), aplicabilidade: ap,
    risco: ['Baixa', 'Média', 'Alta'].includes(a.risco) ? a.risco : '', criterios: txt(a.criterios, 600),
    area: txt(a.area, 200), tema: txt(a.tema, 120),
    plano_acao: sn(a.plano_acao), acoes_sugeridas: txt(a.acoes_sugeridas, 1500), prazo_referencia: txt(a.prazo_referencia, 60),
    envio_regulador: sn(a.envio_regulador), atualizar_politica: sn(a.atualizar_politica),
    justificativa: txt(a.justificativa, 2000), precedentes: txt(a.precedentes, 1000),
    confianca: ['alta', 'média', 'baixa'].includes(String(a.confianca || '').toLowerCase()) ? String(a.confianca).toLowerCase() : '',
  };
  await q('UPDATE normas SET sugestao_ia = $2, atualizado_em = now() WHERE id = $1', [r.rows[0].id, JSON.stringify(sug)]);
  await registrarAuditoria({ acao: 'Sugeriu', tipo: 'Norma', ref: cite(r.rows[0]), detalhe: `${sug.fonte}: ${ap}${sug.risco ? ', risco ' + sug.risco : ''}` }, null);
  return { ok: true, norma: cite(r.rows[0]), mensagem: 'Sugestão registrada. A norma fica em Pré-análise (ou continua no Acervo, se for anterior a 2025) até o analista revisar e aplicar.' };
}

// ---- Ferramentas MCP ----
const SITUACOES = ['Nova', 'Pré-análise', 'Em análise', 'Aplicável', 'Não aplicável', 'Adequada', 'Revogada', 'Acervo'];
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
  {
    name: 'contexto_classificacao', title: 'Critérios de classificação da Trinus',
    description: 'Base para sugerir classificação: perfil regulatório do grupo (entidades, S4 e Tipo 3, produtos que opera e não opera, critério principal), áreas responsáveis, opções válidas, matriz de risco (critérios Baixa/Média/Alta), regras de triagem por palavra-chave e o histórico de quanto cada tipo de norma costuma ser aplicável. Consulte antes de sugerir uma classificação.',
    inputSchema: { type: 'object', properties: {} }, fn: contextoClassificacao,
  },
  {
    name: 'normas_para_triagem', title: 'Normas pendentes de análise',
    description: 'Normas novas (publicadas a partir de 2025) e em análise que ainda não têm sugestão, com ementa completa, a sugestão das regras de triagem e o perfil regulatório do grupo (use-o como critério principal). Para classificar todas, chame em lotes: analise e registre cada uma; a lista diminui até zerar (total_pendente).',
    inputSchema: {
      type: 'object',
      properties: {
        orgao: { type: 'string', description: 'BACEN, CMN, CVM, ANBIMA…' },
        somente_novas: { type: 'boolean', description: 'true = só as que ainda não começaram a ser analisadas' },
        incluir_acervo: { type: 'boolean', description: 'true = inclui as normas do Acervo (anteriores a 2025)' },
        incluir_pre_analisadas: { type: 'boolean', description: 'true = inclui as que já têm sugestão (Pré-análise)' },
        limite: { type: 'integer', description: 'Padrão 15, até 50' },
      },
    },
    fn: normasParaTriagem,
  },
  {
    name: 'precedentes', title: 'Decisões anteriores parecidas',
    description: 'Normas já analisadas pela Trinus com assunto parecido (palavras da ementa), com a aplicabilidade decidida, risco, área, justificativa e plano. Use para fundamentar a sugestão e manter coerência com decisões passadas.',
    inputSchema: {
      type: 'object',
      properties: {
        texto: { type: 'string', description: 'Palavras-chave ou a própria ementa da norma em análise' },
        orgao: { type: 'string' }, tipo: { type: 'string' },
        excluir_id: { type: 'string', description: 'id da norma em análise, para não voltar nela mesma' },
        limite: { type: 'integer', description: 'Padrão 8, até 25' },
      },
    },
    fn: precedentes,
  },
  {
    name: 'registrar_sugestao', title: 'Registrar sugestão na norma',
    description: 'Grava a sugestão de classificação na ficha da norma no Regulatório Trinus, para o Compliance revisar e aplicar. Não altera status, aplicabilidade nem a análise oficial. Use depois de analisar a norma.',
    inputSchema: {
      type: 'object',
      required: ['id', 'aplicabilidade'],
      properties: {
        id: { type: 'string', description: 'id da norma' },
        resumo: { type: 'string', description: 'O que a norma determina, em até 3 linhas' },
        aplicabilidade: { type: 'string', enum: ['Aplicável', 'Não aplicável'] },
        risco: { type: 'string', enum: ['Baixa', 'Média', 'Alta'] },
        criterios: { type: 'string', description: 'Critérios da matriz de risco que se encaixam' },
        area: { type: 'string', description: 'Área(s) responsável(is), separadas por vírgula, usando os nomes de contexto_classificacao' },
        tema: { type: 'string' },
        plano_acao: { type: 'string', enum: ['Sim', 'Não'] },
        acoes_sugeridas: { type: 'string' }, prazo_referencia: { type: 'string' },
        envio_regulador: { type: 'string', enum: ['Sim', 'Não'] },
        atualizar_politica: { type: 'string', enum: ['Sim', 'Não'] },
        justificativa: { type: 'string', description: 'Por que se aplica ou não às empresas da Trinus' },
        precedentes: { type: 'string', description: 'Normas parecidas consideradas e como foram decididas' },
        confianca: { type: 'string', enum: ['alta', 'média', 'baixa'] },
        fonte: { type: 'string', description: 'Ex.: Agente Regulatório (Copilot) ou Claude' },
      },
    },
    fn: registrarSugestao, escrita: true,
  },
];

const INSTRUCOES = 'Regulatório Trinus: controle normativo do Compliance da Trinus (normas de BACEN, CMN, CVM, ANBIMA e outros, '
  + 'análise de aplicabilidade, planos de ação e obrigações regulatórias). Só consulta; a única gravação é a sugestão (registrar_sugestao), que não altera a análise. Comece por resumo_regulatorio ou buscar_normas. '
  + 'Para sugerir classificação de uma norma: obter_norma, contexto_classificacao e precedentes; depois grave com registrar_sugestao. '
  + 'Classifique primeiro pelo perfil regulatório do grupo (que entidade a norma alcança: DTVM, SCD, SCFI ou gestoras; S4 e Tipo 3; produtos que opera e não opera); os precedentes servem de apoio. A decisão final é do Compliance, no sistema.';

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
      return ok({ tools: FERRAMENTAS.map(({ fn, escrita, ...t }) => ({ ...t, annotations: { title: t.title, ...LEITURA, ...(escrita ? { readOnlyHint: false, idempotentHint: true } : {}) } })) });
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
  return (req.get('x-api-key') || req.query.chave || '').toString().replace(/^Bearer\s+/i, '').trim();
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

module.exports = { router, gerarChave, revogarChave, situacao, tratarMensagem, lerPerfil, gravarPerfil };
