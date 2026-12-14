/**
 * Robô da planilha de agendamento <-> ISPhub (Google Apps Script).
 *
 * Roda 24/7 nos servidores do Google com a conta de quem edita a planilha.
 * Na hora em que algo é marcado no ISPhub (doPost, se publicado como app da
 * web) e, de segurança, a cada 5 min (função `rodar`):
 *   1. TEMPORÁRIO, até sair da planilha: pergunta ao ISPhub
 *      (GET /api/planilha/pendencias) o que foi marcado, remarcado ou desmarcado
 *      no ISPhub (painel, AtendAI, cliente, SGP, parceiro) e ainda não está na
 *      planilha, e escreve no .xlsx (`escreverNaPlanilha`);
 *   2. pega o .xlsx do Drive e envia para o ISPhub (POST /api/planilha/receber).
 * A escrita vem ANTES do envio: assim o ISPhub recebe a planilha já atualizada
 * e o robô de leitura não "desfaz" o que foi feito no ISPhub.
 * Não depende do Mac estar ligado.
 *
 * Link do projeto no Google Apps Script:
 * https://script.google.com/d/1WapXVTnhAlhKgL5NtZwzqXOJpwo9makhHH_cGJPwu7G9nxwrqRhLrIXq/edit
 *
 * Configurações (em Propriedades do script):
 *   FILE_ID     1S4xjdOFJb3xeb3SVgyCbvSO9DlF17huA
 *   ISPHUB_URL  https://api.isphub.net.br/api/planilha/receber
 *   TOKEN       opcional: sem ele o script usa a identidade Google da conta
 *               (o e-mail tem de estar em PLANILHA_SYNC_EMAILS no servidor)
 *
 *   ESCREVER_NA_PLANILHA  "nao" desliga só a escrita ISPhub -> planilha
 *
 * A conta do script precisa poder EDITAR o .xlsx (não só ver). O manifesto
 * (appsscript.json) fica em docs/planilha-appsscript.json: os escopos de Drive
 * com escrita e de Planilhas são necessários.
 *
 * Para ativar/atualizar:
 *   Selecione a função `instalar` e clique em Executar (vai pedir autorização
 *   nova: planilhas e Drive com escrita).
 *
 * Para remover a escrita de vez (quando a planilha sair de uso): apague o bloco
 * "ISPhub -> planilha" abaixo e, em `rodar`, a chamada a `escreverNaPlanilha`.
 */

const PROP = PropertiesService.getScriptProperties();

const CONFIG_PADRAO = {
  FILE_ID: '1S4xjdOFJb3xeb3SVgyCbvSO9DlF17huA',
  ISPHUB_URL: 'https://api.isphub.net.br/api/planilha/receber',
  // URL /exec do app da web (Implantar > Gerenciar implantações). ScriptApp.getService().getUrl()
  // devolve a URL /dev fora do app da web, que o ISPhub não aceita.
  WEBHOOK_URL: 'https://script.google.com/macros/s/AKfycbwVFDM4zJiMSyEnX9nrvcNxcWvnBSiG0vVo7vycbukbdTMESHGn3ioHb8nLrOqP88EGOw/exec',
};

function obterProp(chave) {
  return PROP.getProperty(chave) || CONFIG_PADRAO[chave];
}

function rodar() {
  // Uma rodada por vez: o aviso do ISPhub e o acionador podem chegar juntos.
  // Quem chegar com outra rodando deixa recado e a que está rodando repete.
  const trava = LockService.getScriptLock();
  if (!trava.tryLock(1000)) {
    PROP.setProperty('RODAR_DE_NOVO', '1');
    return;
  }
  try {
    for (let i = 0; i < 3; i++) {
      PROP.deleteProperty('RODAR_DE_NOVO');
      rodarUmaVez();
      if (!PROP.getProperty('RODAR_DE_NOVO')) break;
    }
  } finally {
    trava.releaseLock();
  }
}

function rodarUmaVez() {
  let forcarEnvio = false;
  try {
    forcarEnvio = escreverNaPlanilha();
  } catch (e) {
    // Falha na escrita não pode parar a leitura: tenta de novo na próxima rodada.
    console.error('Escrita ISPhub -> planilha falhou: ' + (e && e.stack ? e.stack : e));
  }
  enviar(forcarEnvio);
}

/**
 * Aviso na hora (TEMPORÁRIO): com o script publicado como "app da web"
 * (Implantar > Nova implantação > App da Web, executar como "Eu", acesso
 * "Qualquer pessoa"), o ISPhub chama esta URL assim que alguém marca, remarca
 * ou desmarca, e a planilha é atualizada em menos de 1 minuto. O ISPhub fica
 * sabendo a URL e o segredo pelos cabeçalhos que o script manda (`cabecalhos`).
 */
function doPost(e) {
  let corpo = {};
  try { corpo = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { /* corpo inválido */ }
  if (!corpo.segredo || corpo.segredo !== PROP.getProperty('WEBHOOK_SEGREDO')) {
    return ContentService.createTextOutput('{"ok":false}').setMimeType(ContentService.MimeType.JSON);
  }
  rodar();
  return ContentService.createTextOutput('{"ok":true}').setMimeType(ContentService.MimeType.JSON);
}

function segredoDoWebhook() {
  let s = PROP.getProperty('WEBHOOK_SEGREDO');
  if (!s) {
    s = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
    PROP.setProperty('WEBHOOK_SEGREDO', s);
  }
  return s;
}

/** Autenticação + (se publicado como app da web) onde o ISPhub deve avisar. */
function cabecalhos() {
  const h = { Authorization: autorizacao() };
  const url = obterProp('WEBHOOK_URL') || '';
  if (url && /\/exec$/.test(url)) {
    h['X-Planilha-Webhook'] = url;
    h['X-Planilha-Segredo'] = segredoDoWebhook();
  }
  return h;
}

/**
 * Chamada ao ISPhub com até 3 tentativas: o UrlFetch do Google às vezes falha
 * com "Erro de DNS" no domínio da API (visto em 13/12/2026) e passa na seguinte.
 */
function buscarIsphub(url, opcoes) {
  for (let i = 1; ; i++) {
    try {
      return UrlFetchApp.fetch(url, opcoes);
    } catch (e) {
      if (i >= 3) throw e;
      console.warn('ISPhub fora (tentativa ' + i + '): ' + e);
      Utilities.sleep(3000 * i);
    }
  }
}

/**
 * TOKEN nas Propriedades do script = usa o segredo; sem ele, a identidade Google
 * da conta (o e-mail tem de estar em PLANILHA_SYNC_EMAILS no servidor).
 */
function autorizacao() {
  const token = PROP.getProperty('TOKEN');
  return 'Bearer ' + (token || ScriptApp.getIdentityToken());
}

function enviar(forcar) {
  const fileId = obterProp('FILE_ID');
  const url = obterProp('ISPHUB_URL');

  const arquivo = DriveApp.getFileById(fileId);
  const versao = String(arquivo.getLastUpdated().getTime());

  if (!forcar && versao === PROP.getProperty('ULTIMA_VERSAO_OK')) {
    console.log('Planilha sem alteração desde o último envio.');
    return;
  }

  // Suporta tanto arquivo .xlsx cru do Drive quanto planilha convertida em Google Sheets
  let bytes;
  if (arquivo.getMimeType() === MimeType.GOOGLE_SHEETS) {
    const exportUrl = 'https://docs.google.com/spreadsheets/d/' + fileId + '/export?format=xlsx';
    const resExport = UrlFetchApp.fetch(exportUrl, {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true,
    });
    bytes = resExport.getBlob().getBytes();
  } else {
    bytes = arquivo.getBlob().getBytes();
  }

  const r = buscarIsphub(url, {
    method: 'post',
    contentType: 'application/octet-stream',
    payload: bytes,
    headers: cabecalhos(),
    muteHttpExceptions: true,
  });

  const statusCode = r.getResponseCode();
  const texto = r.getContentText();
  console.log('ISPhub status ' + statusCode + ': ' + texto.slice(0, 1500));

  if (statusCode === 200) {
    const corpo = JSON.parse(texto);
    if (!corpo.erro && !corpo.trava) {
      PROP.setProperty('ULTIMA_VERSAO_OK', versao);
      console.log('Sincronização concluída com sucesso!');
    } else {
      console.warn('ISPhub retornou aviso/erro:', texto);
    }
  } else {
    console.error('Falha no envio para o ISPhub (HTTP ' + statusCode + ')');
  }
}

function instalar() {
  desinstalar();
  // Acionador a cada 5 min: rede de segurança. O normal é o ISPhub avisar na hora (doPost).
  ScriptApp.newTrigger('rodar').timeBased().everyMinutes(5).create();
  console.log('Acionador de 5 em 5 minutos criado com sucesso.');
  rodar();
}

function desinstalar() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return ['enviar', 'rodar'].indexOf(t.getHandlerFunction()) >= 0; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  console.log('Acionadores anteriores removidos.');
}

// ---------------------------------------------------------------------------
// ISPhub -> planilha (TEMPORÁRIO, até a operação sair 100% da planilha)
// ---------------------------------------------------------------------------
//
// O .xlsx não é Google Planilhas nativo, então o Apps Script não edita ele
// direto. O caminho: copia convertendo para Google Planilhas, edita a cópia,
// exporta de volta para .xlsx e grava por cima do arquivo original (o Drive
// guarda as versões anteriores em "Gerenciar versões"). Só faz isso quando o
// ISPhub tem algo a escrever.
//
// Cada pendência é conferida de novo contra a própria planilha antes de
// escrever: se a linha já está como o ISPhub quer, não faz nada. Por isso
// rodar duas vezes nunca duplica linha.

const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files/';
const ABA = { instalacao: 'agendamentos - instalacao', reparo: 'agendamentos - reparo' };

/** Devolve true quando o ISPhub pediu a planilha (reiniciou e ainda não leu nenhuma). */
function escreverNaPlanilha() {
  if (String(PROP.getProperty('ESCREVER_NA_PLANILHA') || '').toLowerCase() === 'nao') return false;

  const url = obterProp('ISPHUB_URL').replace(/\/receber\/?$/, '/pendencias');
  const r = buscarIsphub(url, {
    headers: cabecalhos(),
    muteHttpExceptions: true,
  });
  if (r.getResponseCode() !== 200) {
    console.warn('Pendências do ISPhub: HTTP ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
    return false;
  }
  const corpo = JSON.parse(r.getContentText());
  if (corpo.precisaPlanilha) return true;
  if (!corpo.ligada || !corpo.itens || corpo.itens.length === 0) return false;

  editarPlanilha(function (planilha) { return aplicarPendencias(planilha, corpo.itens); }, 'Planilha atualizada pelo ISPhub');
  return false;
}

/**
 * Edita o .xlsx: `editar(planilha)` recebe a planilha aberta e devolve a lista
 * do que mudou (vazia = não grava nada).
 */
function editarPlanilha(editar, rotulo) {
  const fileId = obterProp('FILE_ID');
  const arquivo = DriveApp.getFileById(fileId);
  if (arquivo.getMimeType() === MimeType.GOOGLE_SHEETS) {
    // Se um dia virar Google Planilhas nativo, edita direto, sem converter.
    const feitos = editar(SpreadsheetApp.openById(fileId));
    if (feitos.length) console.log(rotulo + ': ' + feitos.join(', '));
    return;
  }

  const versaoAntes = arquivo.getLastUpdated().getTime();
  const auth = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };

  // 1. Cópia convertida para Google Planilhas.
  const copia = UrlFetchApp.fetch(DRIVE_API + fileId + '/copy?supportsAllDrives=true', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ name: 'ISPhub temp - ' + arquivo.getName(), mimeType: MimeType.GOOGLE_SHEETS }),
    headers: auth,
    muteHttpExceptions: true,
  });
  if (copia.getResponseCode() !== 200) throw new Error('não consegui converter o .xlsx: ' + copia.getContentText());
  const tempId = JSON.parse(copia.getContentText()).id;

  try {
    // 2. Edita.
    const feitos = editar(SpreadsheetApp.openById(tempId));
    if (feitos.length === 0) {
      console.log(rotulo + ': nada a mudar.');
      return;
    }
    SpreadsheetApp.flush();

    // 3. Exporta para .xlsx.
    const xlsx = UrlFetchApp.fetch(DRIVE_API + tempId + '/export?mimeType=' + encodeURIComponent(MIME_XLSX), {
      headers: auth,
      muteHttpExceptions: true,
    });
    if (xlsx.getResponseCode() !== 200) throw new Error('não consegui exportar: ' + xlsx.getContentText());

    // 4. Alguém mexeu na planilha enquanto isso? Então não sobrescreve: a
    //    próxima rodada tenta de novo, já com a edição da pessoa.
    if (DriveApp.getFileById(fileId).getLastUpdated().getTime() !== versaoAntes) {
      console.warn('Planilha mudou durante a escrita; fica para a próxima rodada.');
      return;
    }

    // 5. Grava por cima do original (mesmo arquivo, mesmo link).
    const up = UrlFetchApp.fetch(
      'https://www.googleapis.com/upload/drive/v3/files/' + fileId + '?uploadType=media&supportsAllDrives=true',
      { method: 'patch', contentType: MIME_XLSX, payload: xlsx.getContent(), headers: auth, muteHttpExceptions: true },
    );
    if (up.getResponseCode() !== 200) throw new Error('não consegui gravar o .xlsx: ' + up.getContentText());
    console.log(rotulo + ': ' + feitos.join(', '));
  } finally {
    UrlFetchApp.fetch(DRIVE_API + tempId + '?supportsAllDrives=true', {
      method: 'delete', headers: auth, muteHttpExceptions: true,
    });
  }
}

/**
 * Uma vez (13/12/2026): as 1as linhas escritas pelo ISPhub saíram com hora nas
 * datas (o "Alerta de Concentração" não as contava) e telefone como número.
 * Deixa data sem hora e telefone no formato da planilha.
 */
function corrigirLinhasDoISPhub() {
  editarPlanilha(function (planilha) {
    const tz = planilha.getSpreadsheetTimeZone();
    const feitos = [];
    [ABA.instalacao, ABA.reparo].forEach(function (nome) {
      const a = lerAba(planilha, nome);
      const valores = a.aba.getDataRange().getValues();
      a.linhas.forEach(function (l) {
        if (String(l.obs || '').indexOf('ISPhub') < 0) return;
        const linha = valores[l.linha - 1];
        [a.c.registro, a.c.dia].forEach(function (col) {
          const v = col >= 0 ? linha[col] : null;
          if (v instanceof Date && Utilities.formatDate(v, tz, 'HH:mm') !== '00:00') {
            a.aba.getRange(l.linha, col + 1).setValue(Utilities.parseDate(Utilities.formatDate(v, tz, 'yyyy-MM-dd'), tz, 'yyyy-MM-dd'));
            feitos.push('OS ' + l.os + ' data');
          }
        });
        if (a.c.telefone >= 0 && typeof linha[a.c.telefone] === 'number') {
          a.aba.getRange(l.linha, a.c.telefone + 1).setNumberFormat('@').setValue(telefoneBr(linha[a.c.telefone]));
          feitos.push('OS ' + l.os + ' telefone');
        }
      });
    });
    return feitos;
  }, 'Linhas do ISPhub corrigidas');
}

function normalizar(v) {
  return String(v == null ? '' : v)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[º°]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function osDaCelula(v) {
  const m = /^(?:os[-\s]*)?(\d{4,8})$/i.exec(String(v == null ? '' : v).trim());
  return m ? m[1] : null;
}

function linhaAtiva(status) {
  const s = normalizar(status);
  return s.indexOf('conclu') !== 0 && s.indexOf('cancel') !== 0;
}

function turnoDaCelula(v) {
  const s = normalizar(v);
  return s.indexOf('manha') === 0 ? 'manha' : s.indexOf('tarde') === 0 ? 'tarde' : null;
}

/** Lê uma aba "Agendamentos - ...": cabeçalho, colunas por nome e as linhas. */
function lerAba(planilha, nome) {
  const aba = planilha.getSheets().filter(function (s) { return normalizar(s.getName()) === nome; })[0];
  if (!aba) throw new Error('aba "' + nome + '" não encontrada');
  const valores = aba.getDataRange().getValues();
  const iCab = valores.findIndex(function (l) { return l.some(function (c) { return normalizar(c) === 'n os'; }); });
  if (iCab < 0) throw new Error('aba "' + nome + '": cabeçalho "Nº OS" não encontrado');
  const cab = valores[iCab].map(normalizar);
  const col = function (n) { return cab.indexOf(n); };
  const c = {
    os: col('n os'), registro: col('data do registro'), atendente: col('atendente'), cliente: col('cliente'),
    telefone: col('telefone'), bairro: col('bairro'), endereco: col('endereco'), dia: col('data agendada'),
    turno: col('turno'), ordem: col('ordem da rota'), status: col('status'), alerta: col('alerta de concentracao'),
    obs: col('observacoes'),
  };
  ['os', 'dia', 'turno', 'status'].forEach(function (k) {
    if (c[k] < 0) throw new Error('aba "' + nome + '": coluna obrigatória não encontrada (' + k + ')');
  });
  const tz = planilha.getSpreadsheetTimeZone();
  const diaDe = function (v) {
    return v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : null;
  };
  let ultima = iCab; // índice (0-based) da última linha com Nº OS
  const linhas = [];
  for (let i = iCab + 1; i < valores.length; i++) {
    const l = valores[i];
    if (String(l[c.os]).trim() !== '') ultima = i;
    const os = osDaCelula(l[c.os]);
    if (!os) continue;
    linhas.push({ linha: i + 1, os: os, dia: diaDe(l[c.dia]), turno: turnoDaCelula(l[c.turno]), status: l[c.status], obs: c.obs >= 0 ? l[c.obs] : '' });
  }
  return { aba: aba, c: c, linhas: linhas, ultima: ultima + 1 };
}

/** "84981235673" -> "(84) 98123-5673", como as atendentes escrevem. Outra coisa fica como veio. */
function telefoneBr(v) {
  const d = String(v == null ? '' : v).replace(/\D/g, '');
  if (d.length === 11) return '(' + d.slice(0, 2) + ') ' + d.slice(2, 7) + '-' + d.slice(7);
  if (d.length === 10) return '(' + d.slice(0, 2) + ') ' + d.slice(2, 6) + '-' + d.slice(6);
  return String(v == null ? '' : v);
}

const TURNO = { manha: 'Manhã', tarde: 'Tarde' };

/** Aplica as pendências na planilha aberta. Devolve o que de fato mudou. */
function aplicarPendencias(planilha, itens) {
  const abas = { instalacao: lerAba(planilha, ABA.instalacao), reparo: lerAba(planilha, ABA.reparo) };
  const feitos = [];
  // Meia-noite no fuso DA PLANILHA: com hora, o "Alerta de Concentração" (COUNTIFS) não conta a linha.
  const tz = planilha.getSpreadsheetTimeZone();
  const dataDe = function (iso) { return Utilities.parseDate(iso, tz, 'yyyy-MM-dd'); };

  // Linha ativa mais recente da OS em qualquer aba (a mesma regra do robô de leitura).
  const ativaDe = function (os) {
    let achada = null;
    ['instalacao', 'reparo'].forEach(function (k) {
      abas[k].linhas.forEach(function (l) {
        if (l.os === os && linhaAtiva(l.status)) achada = { a: abas[k], l: l };
      });
    });
    return achada;
  };
  const set = function (a, linha, col, valor) { if (col >= 0) a.aba.getRange(linha, col + 1).setValue(valor); };
  const anotar = function (a, l, texto) {
    if (a.c.obs < 0) return;
    const atual = String(l.obs || '').trim();
    set(a, l.linha, a.c.obs, atual ? atual + ' | ' + texto : texto);
  };

  itens.forEach(function (it) {
    const achada = ativaDe(it.os);
    const igual = achada && achada.l.dia === it.dia && achada.l.turno === it.turno;

    if (it.acao === 'desmarcar') {
      if (!igual) return;
      set(achada.a, achada.l.linha, achada.a.c.status, 'Cancelada');
      anotar(achada.a, achada.l, 'Desmarcado no ISPhub');
      achada.l.status = 'Cancelada';
      feitos.push('OS ' + it.os + ' desmarcada');
      return;
    }
    if (igual) return; // já está como o ISPhub quer

    if (achada) {
      // Remarcar: muda data/turno da linha ativa; a rota antiga deixa de valer.
      const a = achada.a, l = achada.l;
      set(a, l.linha, a.c.dia, dataDe(it.dia));
      set(a, l.linha, a.c.turno, TURNO[it.turno]);
      if (normalizar(l.status) === 'roteirizada') set(a, l.linha, a.c.status, 'Agendada');
      set(a, l.linha, a.c.ordem, '');
      anotar(a, l, it.observacao || 'Remarcado no ISPhub');
      l.dia = it.dia; l.turno = it.turno;
      feitos.push('OS ' + it.os + ' remarcada');
      return;
    }

    // Marcar: linha nova no fim da aba do tipo da OS.
    const a = abas[it.aba] || abas.reparo;
    const n = a.ultima + 1;
    set(a, n, a.c.os, Number(it.os));
    set(a, n, a.c.registro, dataDe(it.registro || it.dia));
    set(a, n, a.c.atendente, it.atendente || 'ISPhub');
    set(a, n, a.c.cliente, it.cliente || '');
    if (a.c.telefone >= 0) a.aba.getRange(n, a.c.telefone + 1).setNumberFormat('@');
    set(a, n, a.c.telefone, telefoneBr(it.telefone));
    set(a, n, a.c.bairro, it.bairro || '');
    set(a, n, a.c.endereco, it.endereco || '');
    set(a, n, a.c.dia, dataDe(it.dia));
    set(a, n, a.c.turno, TURNO[it.turno]);
    set(a, n, a.c.status, 'Agendada');
    set(a, n, a.c.obs, it.observacao || 'Marcado no ISPhub');
    // "Alerta de Concentração" é fórmula: copia a da linha de cima (as referências se ajustam).
    if (a.c.alerta >= 0 && n > 1 && a.aba.getRange(n - 1, a.c.alerta + 1).getFormula()) {
      a.aba.getRange(n - 1, a.c.alerta + 1).copyTo(a.aba.getRange(n, a.c.alerta + 1));
    }
    [a.c.registro, a.c.dia].forEach(function (col) {
      if (col >= 0) a.aba.getRange(n, col + 1).setNumberFormat('dd/mm/yyyy');
    });
    a.ultima = n;
    a.linhas.push({ linha: n, os: it.os, dia: it.dia, turno: it.turno, status: 'Agendada', obs: it.observacao });
    feitos.push('OS ' + it.os + ' marcada (' + it.aba + ')');
  });
  return feitos;
}
