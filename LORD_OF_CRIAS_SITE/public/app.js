'use strict';

/* LORD OF CRIAS: frontend sem framework, conectado à API Python/SQLite. */
const SKILLS = [
  ['Acrobacia','AGI'],['Adestramento','PRE'],['Artes','INT'],['Arcana','INT'],
  ['Atletismo','FOR'],['Atualidades','INT'],['Ciências','INT'],['Crime','INT'],
  ['Diplomacia','PRE'],['Enganação','PRE'],['Fortitude','VIG'],['Furtividade','AGI'],
  ['Iniciativa','AGI'],['Intimidação','PRE'],['Intuição','PRE'],['Investigação','INT'],
  ['Luta','FOR'],['Medicina','INT'],['Percepção','PRE'],['Pilotagem','AGI'],
  ['Pontaria','AGI'],['Profissão','INT'],['Reflexos','AGI'],['Religião','PRE'],
  ['Sobrevivência','INT'],['Tática','INT'],['Tecnologia','INT'],['Vontade','PRE']
];
const LEVELS = ['Não treinado', 'Treinado', 'Perito', 'Expert'];
const RARITIES = [
  ['Comum','comum'],['Incomum','incomum'],['Rara','rara'],['Épica','epica'],
  ['Lendária','lendaria'],['Heroica','heroica'],['Ancestral','ancestral'],
  ['Mitica','mitica'],['Primordial','primordial'],['Arcanus','arcanus'],['Eterna','eterna']
];
const raritySlug = value => RARITIES.find(([name]) => name === value)?.[1] || 'comum';
const rarityName = value => RARITIES.find(([name]) => name === value)?.[0] || 'Comum';
const safeImage = src => /^\/api\/personagens\/\d+\/imagens\/[0-9a-f]{32}$/.test(src || '') ? src : '';

let currentUser = null;
let authMode = 'login';
let bootstrapMaster = false;
let characters = [];
let currentId = null;
let state = null;
let currentPage = 'character';
let dirty = false;
let changes = 0;
let timer = null;
let pendingSave = Promise.resolve();
let toastTimer = null;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const title = (data) => (String(data?.identity?.name ?? '').trim().slice(0,80) || 'Personagem sem nome');

// Cada modo guarda apenas bônus e ataques temporários. A ficha normal nunca é sobrescrita.
const MODE_NUMERIC_FIELDS = [
  ['attributes.FOR','FOR',1], ['attributes.AGI','AGI',1], ['attributes.VIG','VIG',1],
  ['attributes.INT','INT',1], ['attributes.PRE','PRE',1],
  ['resources.defense','Defesa',1], ['resources.lifeMax','Vida máxima',1],
  ['resources.determinationMax','Determinação máxima',1],
  ['resources.movementMeters','Deslocamento (m)',0.5]
];
const BONUS_FIELDS = new Set(MODE_NUMERIC_FIELDS.map(([name]) => name));
function currentMode() {
  const tr = state?.transformations;
  return tr?.enabled ? tr.modes.find(mode => mode.id === tr.activeId) ?? null : null;
}
function activeBonus(path) {
  const m = currentMode();
  if (!m) return 0;
  if (path === 'resources.lifeCurrent') return num(m.bonuses['resources.lifeMax']);
  if (path === 'resources.determinationCurrent') return num(m.bonuses['resources.determinationMax']);
  return BONUS_FIELDS.has(path) ? num(m.bonuses[path]) : 0;
}
function effectiveValue(path) {
  const value = get(path);
  if (path === 'resources.resistances') {
    const extra = currentMode()?.resistancesExtra?.trim();
    return extra ? [value, extra].filter(Boolean).join('\n') : value;
  }
  const delta = activeBonus(path);
  if (!delta) return value;
  const total = num(value) + delta;
  // Vida e determinação não podem aparecer negativas.
  return path === 'resources.lifeCurrent' || path === 'resources.determinationCurrent'
    || path === 'resources.lifeMax' || path === 'resources.determinationMax' ? Math.max(0,total) : total;
}
function setEffective(path, value) {
  if (path === 'resources.resistances' && currentMode()) return;
  set(path, typeof value === 'number' ? value - activeBonus(path) : value);
}
function effectiveAttacks() {
  const m = currentMode();
  return !m ? state.attacks : m.attacksMode === 'add' ? [...state.attacks,...m.attacks] : m.attacks;
}
function renderEffectiveFields() {
  $$('[data-bind]').forEach(element => {
    const path = element.dataset.bind;
    element.value = effectiveValue(path) ?? '';
    if (path === 'resources.resistances') {
      element.readOnly = Boolean(currentMode());
      element.title = currentMode() ? 'Desative a transformação para alterar as resistências normais.' : '';
    }
  });
  $('#addNormalAttack').hidden = Boolean(currentMode());
  renderList('attacks');
  updateDerived();
}
function freshData() {
  return {
    schemaVersion: 2, identity: {name:'', className:'', race:'', level:1, portrait:''},
    attributes: {FOR:0, AGI:0, VIG:0, INT:0, PRE:0},
    resources: {defense:0, lifeMax:0, lifeCurrent:0, determinationMax:0,
      determinationCurrent:0, movementMeters:0, resistances:''},
    attacks: [], skills: Object.fromEntries(SKILLS.map(([skill]) => [skill,0])),
    inventory: [], gold:0, carryMax:0, objectives:'', abilities:[], spells:[],
    transformations: {enabled:false, activeId:null, modes:[]}
  };
}
function normalizeData(raw) {
  const base = freshData();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  for (const prop of ['identity','attributes','resources','skills']) {
    if (raw[prop] && typeof raw[prop] === 'object' && !Array.isArray(raw[prop]))
      base[prop] = {...base[prop], ...raw[prop]};
  }
  for (const prop of ['attacks','inventory','abilities','spells']) {
    if (Array.isArray(raw[prop])) base[prop] = raw[prop].filter(item => item && typeof item === 'object').slice(0,250);
  }
  for (const prop of ['gold','carryMax','objectives']) if (prop in raw) base[prop] = raw[prop];
  const rawTrans = raw.transformations;
  if (rawTrans && typeof rawTrans === 'object' && !Array.isArray(rawTrans)) {
    base.transformations.enabled = rawTrans.enabled === true;
    base.transformations.modes = Array.isArray(rawTrans.modes) ? rawTrans.modes.filter(m => m && typeof m === 'object' && typeof m.id === 'string').slice(0,30).map(m => ({
      id:m.id, name:String(m.name || '').slice(0,80),
      bonuses:Object.fromEntries(MODE_NUMERIC_FIELDS.map(([field]) => [field, num(m.bonuses?.[field])])),
      resistancesExtra:String(m.resistancesExtra || '').slice(0,2000),
      attacksMode:m.attacksMode === 'add' ? 'add' : 'replace',
      attacks:Array.isArray(m.attacks) ? m.attacks.slice(0,40).map(a => ({name:String(a?.name||'').slice(0,120),damage:String(a?.damage||'').slice(0,120)})) : []
    })) : [];
    base.transformations.activeId = base.transformations.enabled && base.transformations.modes.some(m => m.id === rawTrans.activeId) ? rawTrans.activeId : null;
  }
  // O retrato deve ser imagem local, nunca SVG ou URL arbitrária.
  if (!/^data:image\/(png|jpeg|webp);base64,/i.test(base.identity.portrait || '')) base.identity.portrait = '';
  return base;
}
function get(path) {
  return path.split('.').reduce((obj,key) => obj?.[key], state);
}
function set(path, value) {
  const parts = path.split('.');
  let parent = state;
  for (const key of parts.slice(0,-1)) parent = parent[key];
  parent[parts.at(-1)] = value;
}
async function request(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers: {'Content-Type':'application/json', ...(options.headers || {})}
    });
  } catch (e) {
    throw new Error('Não foi possível acessar o servidor. Confira se servidor.py está aberto.');
  }
  let content;
  try { content = await response.json(); } catch { throw new Error('Resposta inválida do servidor.'); }
  if (!response.ok) throw new Error(content.error || `Erro HTTP ${response.status}`);
  return content;
}
function status(message, error = false) {
  $('#saveStatus').textContent = message;
  $('#saveStatus').classList.toggle('is-error', error);
}
function toast(message, error = false) {
  clearTimeout(toastTimer);
  const element = $('#toast');
  element.textContent = message;
  element.classList.toggle('error', error);
  element.classList.add('active');
  toastTimer = setTimeout(() => element.classList.remove('active'), 3800);
}
function markDirty() {
  if (!state || currentId === null) return;
  dirty = true;
  changes += 1;
  status('Alterações pendentes');
  clearTimeout(timer);
  timer = setTimeout(() => { void flushSave(); }, 650);
}
function flushSave() {
  clearTimeout(timer);
  if (!dirty || !state || currentId === null) return pendingSave;
  dirty = false;
  const id = currentId;
  const snapshot = JSON.parse(JSON.stringify(state));
  const version = changes;
  status('Salvando...');
  pendingSave = pendingSave.catch(() => {}).then(async () => {
    const result = await request(`/api/personagens/${id}`, {method:'PUT', body:JSON.stringify({data:snapshot})});
    if (currentId === id && changes === version) {
      status('Salvo automaticamente');
      const existing = characters.find(c => c.id === id);
      if (existing) {existing.name = title(snapshot); existing.updatedAt = result.updatedAt;}
      updateSelectedName();
    }
  }).catch(e => {
    if (currentId === id) {
      dirty = true;
      status('Erro ao salvar', true);
      toast(e.message, true);
    }
    throw e;
  });
  return pendingSave;
}
async function persistBeforeSwitch() {
  try { await flushSave(); return true; }
  catch { toast('Sua ficha não foi salva. Corrija o problema antes de trocar.',true); return false; }
}
function renderSelector() {
  const select = $('#characterSelect');
  select.replaceChildren();
  characters.forEach(character => {
    const option = document.createElement('option');
    option.value = String(character.id);
    option.textContent = currentUser?.papel === 'mestre' ? `${character.name} — ${character.owner}` : character.name;
    select.appendChild(option);
  });
  if (currentId !== null) select.value = String(currentId);
}
function updateSelectedName() {
  const option = [...$('#characterSelect').options].find(opt => opt.value === String(currentId));
  if (option) {
    const c = characters.find(c => c.id === currentId);
    option.textContent = currentUser?.papel === 'mestre' && c ? `${title(state)} — ${c.owner}` : title(state);
  }
}
function updatePages() {
  $('#characterPage').hidden = currentPage !== 'character';
  $('#powersPage').hidden = currentPage !== 'powers';
  $('#transformationsPage').hidden = currentPage !== 'transformations';
  $$('.tab').forEach(btn => {
    const active = btn.dataset.tab === currentPage;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-current', active ? 'page' : 'false');
  });
}
function showData() {
  const available = Boolean(state);
  $('#emptyMessage').hidden = available;
  $('#characterPage').hidden = !available || currentPage !== 'character';
  $('#powersPage').hidden = !available || currentPage !== 'powers';
  $('#transformationsPage').hidden = !available || currentPage !== 'transformations';
  if (!available) return;
  renderEffectiveFields();
  renderSkills();
  renderList('attacks');
  renderList('inventory');
  renderList('abilities');
  renderList('spells');
  updateDerived();
  updatePortrait();
  renderTransformations();
  updatePages();
}
function updateDerived() {
  if (!state) return;
  const r = state.resources;
  $('#lifeSummary').textContent = `${num(effectiveValue('resources.lifeCurrent'))} / ${num(effectiveValue('resources.lifeMax'))}`;
  $('#detSummary').textContent = `${num(effectiveValue('resources.determinationCurrent'))} / ${num(effectiveValue('resources.determinationMax'))}`;
  const percent = (now, max) => Math.max(0,Math.min(100,max > 0 ? 100 * now / max : 0));
  $('#lifeBar').style.width = `${percent(num(effectiveValue('resources.lifeCurrent')),num(effectiveValue('resources.lifeMax')))}%`;
  $('#detBar').style.width = `${percent(num(effectiveValue('resources.determinationCurrent')),num(effectiveValue('resources.determinationMax')))}%`;
  $('#movementTiles').textContent = String(Math.round((num(effectiveValue('resources.movementMeters'))/1.5)*100)/100);
  const trained = SKILLS.filter(([name]) => num(state.skills[name]) > 0).length;
  $('#trainedCount').textContent = `${trained} ${trained === 1 ? 'treinada' : 'treinadas'}`;
  const weight = state.inventory.reduce((sum,item) => sum + num(item.weight) * num(item.quantity),0);
  $('#weightStatus').textContent = `Peso no inventário: ${Number(weight.toFixed(2))} / ${num(state.carryMax)}`;
  $('#portraitName').textContent = title(state).toLocaleUpperCase('pt-BR');
  const lvl = Math.max(1,Math.min(999,Math.floor(num(state.identity.level) || 1)));
  $('#levelHeading').textContent = `NÍVEL ${lvl}`;
  $('#powerLevelHeading').textContent = `NÍVEL ${lvl}`;
  $('#powersOwner').textContent = title(state).toLocaleUpperCase('pt-BR');
  $('#transformationLevelHeading').textContent = `NÍVEL ${lvl}`;
  $('#transformationOwner').textContent = title(state).toLocaleUpperCase('pt-BR');
  updateSelectedName();
}
function updatePortrait() {
  const data = state.identity.portrait;
  const valid = /^data:image\/(png|jpeg|webp);base64,/i.test(data || '');
  $('#portraitPlaceholder').hidden = valid;
  $('#portraitImage').hidden = !valid;
  if (valid) $('#portraitImage').src = data;
  else $('#portraitImage').removeAttribute('src');
}
function renderSkills() {
  const rows = SKILLS.map(([name,attr]) => {
    const value = Math.min(3,Math.max(0,num(state.skills[name])));
    return `<tr class="${value ? 'trained' : ''}"><td>${escapeHtml(name)}</td><td>${attr}</td><td><select data-skill="${escapeHtml(name)}" aria-label="Grau de ${escapeHtml(name)}">${LEVELS.map((lvl,n) => `<option value="${n}" ${value === n ? 'selected' : ''}>${lvl}</option>`).join('')}</select></td></tr>`;
  });
  $('#skillsBody').innerHTML = rows.join('');
}
function renderList(kind) {
  const items = kind === 'attacks' ? effectiveAttacks() : state[kind];
  if (kind === 'attacks') {
    const target = $('#attacksList');
    const transformed = Boolean(currentMode());
    target.innerHTML = (transformed ? '<p class="transformation-attack-note">✦ Ataques do modo ativo — desative para editar os ataques normais.</p>' : '') +
      (items.length ? items.map((item,i) =>
      `<div class="list-item-row ${transformed ? 'transformation-readonly-attack' : ''}"><input aria-label="Nome da arma ${i+1}" placeholder="Arma / ataque" value="${escapeHtml(item.name)}" ${transformed ? 'readonly' : `data-list="attacks" data-index="${i}" data-field="name"`} /><input aria-label="Dano da arma ${i+1}" placeholder="Dano (ex.: 1d8)" value="${escapeHtml(item.damage)}" ${transformed ? 'readonly' : `data-list="attacks" data-index="${i}" data-field="damage"`} />${transformed ? '' : `<button type="button" class="delete-row" data-remove="attacks" data-index="${i}" aria-label="Remover arma">×</button>`}</div>`
    ).join('') : '<div class="empty-list">Nenhuma arma registrada para este modo.</div>');
    return;
  }
  if (kind === 'inventory') {
    const target = $('#inventoryList');
    if (!items.length) {
      target.innerHTML = '<div class="empty-list">O inventário está vazio. Adicione um item para começar.</div>';
      return;
    }
    target.innerHTML = items.map((item,i) => {
      const rarity = rarityName(item.rarity);
      const slug = raritySlug(rarity);
      const image = safeImage(item.image);
      return `<article class="item-card rarity-border-${slug}">
        <div class="item-card-top">
          <button type="button" class="item-image-button" data-item-upload="${i}" title="Adicionar ou trocar imagem do item" aria-label="Adicionar imagem ao item ${i+1}">
            ${image ? `<img class="item-photo" alt="Imagem de ${escapeHtml(item.name || 'item')}" loading="lazy" src="${escapeHtml(image)}">` : '<span class="item-image-placeholder" aria-hidden="true">✦</span>'}
            <span class="photo-action">${image ? 'TROCAR' : '+ IMAGEM'}</span>
          </button>
          <div class="item-card-info">
            <label class="item-field-label">NOME DO ITEM
              <input maxlength="120" placeholder="Nome do item" value="${escapeHtml(item.name)}" data-list="inventory" data-index="${i}" data-field="name">
            </label>
            <span class="rarity-badge rarity-${slug}">✧ ${escapeHtml(rarity)}</span>
          </div>
          <button type="button" class="delete-row" data-remove="inventory" data-index="${i}" aria-label="Remover item">×</button>
        </div>
        <div class="item-card-controls">
          <label>RARIDADE
            <select data-list="inventory" data-index="${i}" data-field="rarity" aria-label="Raridade do item ${i+1}">${RARITIES.map(([name])=>`<option value="${escapeHtml(name)}" ${name === rarity ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}</select>
          </label>
          <label>QUANTIDADE
            <input type="number" min="0" step="1" value="${escapeHtml(item.quantity ?? 1)}" data-list="inventory" data-index="${i}" data-field="quantity">
          </label>
          <label>PESO / UNIDADE
            <input type="number" min="0" step="0.1" value="${escapeHtml(item.weight ?? 0)}" data-list="inventory" data-index="${i}" data-field="weight">
          </label>
        </div>
        <details class="item-details">
          <summary><span>Descrição e informações importantes</span><span class="disclosure-arrow" aria-hidden="true">⌄</span></summary>
          <div class="item-details-content">
            <label>DESCRIÇÃO
              <textarea rows="3" maxlength="5000" placeholder="Aparência, origem, propriedades e história do item..." data-list="inventory" data-index="${i}" data-field="description">${escapeHtml(item.description)}</textarea>
            </label>
            <label>IMPORTANTE / OBSERVAÇÕES
              <textarea rows="2" maxlength="3500" placeholder="Efeitos, regras, condições, lembretes..." data-list="inventory" data-index="${i}" data-field="important">${escapeHtml(item.important)}</textarea>
            </label>
            ${image ? `<button type="button" class="subtle-danger" data-item-image-remove="${i}">Remover imagem deste item</button>` : '<p class="image-help">Toque no quadro à esquerda do nome para adicionar uma imagem.</p>'}
          </div>
        </details>
      </article>`;
    }).join('');
    return;
  }
  const target = kind === 'abilities' ? $('#abilitiesList') : $('#spellsList');
  if (!items.length) {
    target.innerHTML = `<div class="power-empty"><span>✧</span>${kind === 'abilities' ? 'Nenhuma habilidade adicionada.' : 'Nenhuma magia anotada.'}<br>Use o botão acima para começar.</div>`;
    return;
  }
  target.innerHTML = items.map((item,i) => {
    const cost = item.cost ?? '';
    return `<article class="power-entry revamped-power">
      <div class="power-title"><span>✧ ${kind === 'abilities' ? 'HABILIDADE' : 'MAGIA'} ${String(i+1).padStart(2,'0')}</span><button type="button" class="delete-row" data-remove="${kind}" data-index="${i}" aria-label="Remover">×</button></div>
      <div class="power-essentials">
        <label class="power-name-label">NOME
          <input maxlength="120" placeholder="Nome ${kind === 'abilities' ? 'da habilidade' : 'da magia'}" value="${escapeHtml(item.name)}" data-list="${kind}" data-index="${i}" data-field="name">
        </label>
        <label class="determination-cost">CUSTO EM DETERMINAÇÃO
          <span class="pd-input"><input type="number" min="0" max="9999" step="1" placeholder="—" value="${escapeHtml(cost)}" data-list="${kind}" data-index="${i}" data-field="cost" aria-label="Custo em pontos de Determinação"><strong>PD</strong></span>
        </label>
      </div>
      <details class="power-disclosure">
        <summary><span>Descrição e observações</span><span class="disclosure-arrow" aria-hidden="true">⌄</span></summary>
        <div class="power-fields">
          <label>DESCRIÇÃO<textarea rows="5" maxlength="8000" placeholder="Efeitos, condições e duração..." data-list="${kind}" data-index="${i}" data-field="description">${escapeHtml(item.description)}</textarea></label>
          <label>OBSERVAÇÕES / OUTROS CUSTOS<input maxlength="160" placeholder="Ex.: 1 turno, componente especial..." value="${escapeHtml(item.notes)}" data-list="${kind}" data-index="${i}" data-field="notes"></label>
        </div>
      </details>
    </article>`;
  }).join('');
}

function renderTransformations() {
  const master = currentUser?.papel === 'mestre';
  const tr = state?.transformations;
  const visible = !!state && (master || (tr.enabled && tr.modes.length > 0));
  $('#transformationsTab').hidden = !visible;
  if (!visible && currentPage === 'transformations') currentPage = 'character';
  $('#transformationAdmin').hidden = !master;
  if (!state) return;
  $('#enableTransformations').checked = tr.enabled;
  const active = currentMode();
  $('#transformationActive').innerHTML = `<div class="section-tag">ESTADO ATUAL</div><div class="transformation-state">${active ? `✦ ${escapeHtml(active.name || 'Modo sem nome')}` : '◈ Forma normal'}</div><p class="detail-note">${active ? 'Transformação ativa: os números da ficha principal mostram os bônus deste modo.' : 'Nenhuma transformação ativa. Sua ficha está nos valores normais.'}</p>`;
  $('#transformationModes').innerHTML = !tr.enabled
    ? (master ? '<p class="transformation-empty">Libere a aba acima para que este jogador possa acessar seus modos.</p>' : '')
    : tr.modes.length ? tr.modes.map(m => {
      const selected = active?.id === m.id;
      const summary = MODE_NUMERIC_FIELDS.filter(([f]) => num(m.bonuses?.[f]) !== 0)
        .map(([f,label]) => `${escapeHtml(label)} ${num(m.bonuses[f])>0?'+':''}${num(m.bonuses[f])}`).join(' · ') || 'Sem bônus configurados';
      return `<article class="frame transformation-card ${selected ? 'is-active' : ''}">
        <div class="mode-label">${selected ? '✦ MODO ATIVO' : 'MODO DISPONÍVEL'}</div><h2>${escapeHtml(m.name || 'Modo sem nome')}</h2>
        <p>${summary}</p><p>${m.attacks.length} ${m.attacks.length === 1 ? 'ataque especial' : 'ataques especiais'}</p>
        <button type="button" data-transform-toggle="${escapeHtml(m.id)}" class="${selected ? 'small-action' : 'primary-btn'}">${selected ? 'Desativar transformação' : '✦ Ativar transformação'}</button>
      </article>`;
    }).join('') : '<p class="transformation-empty">O mestre ainda não cadastrou nenhum modo.</p>';
  if (master) renderTransformationConfigs();
}
function renderTransformationConfigs() {
  const modes = state.transformations.modes;
  $('#transformationConfigList').innerHTML = modes.length ? modes.map(m => `<section class="transformation-config" data-mode-card="${escapeHtml(m.id)}">
    <div class="transformation-config-top"><h3>✦ ${escapeHtml(m.name || 'Novo modo')}</h3><button class="subtle-danger" type="button" data-mode-remove="${escapeHtml(m.id)}">Excluir modo</button></div>
    <label>NOME DO MODO<input maxlength="80" value="${escapeHtml(m.name)}" data-mode-id="${escapeHtml(m.id)}" data-mode-field="name" placeholder="Ex.: Forma Desperta" /></label>
    <div class="subsection-heading">BÔNUS SOBRE A FICHA NORMAL <span>✧</span></div>
    <p class="detail-note">Digite 0 para manter o valor normal. Exemplo: Vida +50 transforma 100/100 em 150/150; dano sofrido continua contando quando o modo termina.</p>
    <div class="transformation-fields">${MODE_NUMERIC_FIELDS.map(([field,label,step])=> `<label>${escapeHtml(label)} (+/−)<input type="number" step="${step}" value="${num(m.bonuses?.[field])}" data-mode-id="${escapeHtml(m.id)}" data-mode-bonus="${field}" /></label>`).join('')}</div>
    <label>RESISTÊNCIAS EXTRAS<textarea rows="2" maxlength="2000" data-mode-id="${escapeHtml(m.id)}" data-mode-field="resistancesExtra" placeholder="Ex.: Imunidade a veneno">${escapeHtml(m.resistancesExtra)}</textarea></label>
    <div class="subsection-heading">ATAQUES DA TRANSFORMAÇÃO <span>✧</span></div>
    <label>COMO APLICAR OS ATAQUES<select data-mode-id="${escapeHtml(m.id)}" data-mode-field="attacksMode"><option value="replace" ${m.attacksMode==='replace'?'selected':''}>Substituir ataques normais</option><option value="add" ${m.attacksMode==='add'?'selected':''}>Adicionar aos ataques normais</option></select></label>
    <div class="mode-attacks">${m.attacks.map((a,i)=>`<div class="list-item-row"><input maxlength="120" placeholder="Nome do ataque" aria-label="Nome do ataque especial" value="${escapeHtml(a.name)}" data-mode-id="${escapeHtml(m.id)}" data-mode-attack="${i}" data-mode-attack-field="name" /><input maxlength="120" placeholder="Dano (ex.: 2d10+5)" aria-label="Dano do ataque especial" value="${escapeHtml(a.damage)}" data-mode-id="${escapeHtml(m.id)}" data-mode-attack="${i}" data-mode-attack-field="damage" /><button class="delete-row" type="button" data-mode-attack-remove="${i}" data-mode-id="${escapeHtml(m.id)}" aria-label="Remover ataque especial">×</button></div>`).join('')}</div>
    <button class="small-action" type="button" data-mode-attack-add="${escapeHtml(m.id)}">＋ Adicionar ataque especial</button>
  </section>`).join('') : '<div class="transformation-empty">Nenhuma transformação criada. Clique em “Novo modo”.</div>';
}
function findMode(id) {return state?.transformations.modes.find(m => m.id === id);}
function handleTransformationInput(event) {
  const el = event.target;
  if (!el.dataset.modeId) return false;
  if (currentUser?.papel !== 'mestre') return true;
  const m = findMode(el.dataset.modeId);
  if (!m) return true;
  if (el.dataset.modeBonus) m.bonuses[el.dataset.modeBonus] = num(el.value);
  else if (el.dataset.modeAttack !== undefined) {
    const attack = m.attacks[num(el.dataset.modeAttack)];
    if (attack) attack[el.dataset.modeAttackField] = el.value;
  } else if (el.dataset.modeField) m[el.dataset.modeField] = el.value;
  const cardHeading = el.closest('.transformation-config')?.querySelector('h3');
  if (el.dataset.modeField === 'name' && cardHeading) cardHeading.textContent = `✦ ${m.name || 'Novo modo'}`;
  // O resumo dos cards só precisa ser refeito após concluir a edição (change/blur).
  if (currentMode()?.id === m.id) {renderEffectiveFields();}
  markDirty();
  return true;
}
function handleTransformationClick(event) {
  const el = event.target.closest('[data-transform-toggle],[data-mode-remove],[data-mode-attack-add],[data-mode-attack-remove]');
  if (!el || !state) return false;
  if (el.dataset.transformToggle !== undefined) {
    if (!state.transformations.enabled) return true;
    const m = findMode(el.dataset.transformToggle);
    if (!m) return true;
    state.transformations.activeId = state.transformations.activeId === m.id ? null : m.id;
    renderTransformations();renderEffectiveFields();markDirty();
    toast(state.transformations.activeId ? `Transformação ${m.name} ativada!` : 'Você voltou à forma normal.');
    return true;
  }
  if (currentUser?.papel !== 'mestre') return true;
  const m = findMode(el.dataset.modeId || el.dataset.modeAttackAdd);
  if (!m) return true;
  if (el.dataset.modeRemove !== undefined) {
    if (!confirm(`Excluir a transformação ${m.name || 'sem nome'}?`)) return true;
    state.transformations.modes = state.transformations.modes.filter(mode => mode.id !== m.id);
    if (state.transformations.activeId === m.id) state.transformations.activeId = null;
  } else if (el.dataset.modeAttackAdd !== undefined) m.attacks.push({name:'',damage:''});
  else if (el.dataset.modeAttackRemove !== undefined) m.attacks.splice(num(el.dataset.modeAttackRemove),1);
  renderTransformations();renderEffectiveFields();markDirty();
  return true;
}
async function listFromServer() {
  const result = await request('/api/personagens');
  characters = result.characters;
}
async function chooseCharacter(id) {
  const result = await request(`/api/personagens/${id}`);
  currentId = result.id;
  state = normalizeData(result.data);
  dirty = false;
  renderSelector();
  showData();
  status('Ficha carregada');
}
async function createCharacter(raw = freshData()) {
  if (!await persistBeforeSwitch()) return;
  try {
    const result = await request('/api/personagens', {method:'POST',body:JSON.stringify({data:normalizeData(raw)})});
    await listFromServer();
    await chooseCharacter(result.id);
    currentPage = 'character';
    updatePages();
    toast('Personagem criado. Sua ficha já pode ser preenchida!');
  } catch(e) { toast(e.message,true); }
}
async function deleteCharacter() {
  if (currentId === null || !confirm(`Excluir definitivamente a ficha de "${title(state)}"?\n\nEssa ação não pode ser desfeita.`)) return;
  if (!await persistBeforeSwitch()) return;
  try {
    await request(`/api/personagens/${currentId}`, {method:'DELETE'});
    await listFromServer();
    if (characters.length) await chooseCharacter(characters[0].id);
    else {currentId=null;state=null;renderSelector();showData();}
    toast('Ficha excluída.');
  } catch(e) {toast(e.message,true);}
}
function downloadCharacter() {
  if (!state) return;
  const data = JSON.stringify({app:'LORD OF CRIAS RPG',schemaVersion:2,exportedAt:new Date().toISOString(),data:state},null,2);
  const blob = new Blob([data],{type:'application/json'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const safeName = title(state).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-zA-Z0-9-_]+/g,'_').slice(0,50);
  link.href = url;
  link.download = `Ficha_${safeName}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),2000);
  toast('Cópia da ficha exportada.');
}
async function importCharacter(file) {
  if (!file) return;
  if (file.size > 2_000_000) return toast('Arquivo muito grande. Limite de 2 MB.',true);
  try {
    const parsed = JSON.parse(await file.text());
    const input = parsed.data ?? parsed;
    if (!input || typeof input !== 'object' || !input.identity || !input.attributes)
      throw new Error('Arquivo não parece ser uma ficha LORD OF CRIAS.');
    // Imagens dos itens ficam nos arquivos do servidor, não dentro do JSON.
    // Não reutilizar links de outro personagem ao importar a ficha.
    if (Array.isArray(input.inventory)) input.inventory = input.inventory.map(item => ({...item, image:''}));
    await createCharacter(input);
  } catch (e) {toast(e.message || 'Falha ao importar.',true);}
  finally {$('#importFile').value='';}
}
function addRow(kind) {
  if (!state) return;
  if (kind === 'attacks' && currentMode()) return toast('Desative o modo antes de editar os ataques normais.',true);
  if (kind === 'attacks') state.attacks.push({name:'',damage:''});
  if (kind === 'inventory') state.inventory.push({name:'',quantity:1,weight:0,rarity:'Comum',description:'',important:'',image:''});
  if (kind === 'abilities' || kind === 'spells') state[kind].push({name:'',description:'',notes:'',cost:''});
  renderList(kind);
  updateDerived();
  markDirty();
  const inputs = $$(`#${kind}List [data-list]`);
  const lastRow = state[kind].length - 1;
  inputs.find(input => num(input.dataset.index) === lastRow)?.focus();
}
function adjustValue(expression) {
  const [path, amount] = expression.split(':');
  const value = Math.max(0,num(effectiveValue(path)) + num(amount));
  setEffective(path,value);
  $$('[data-bind]').filter(input => input.dataset.bind === path).forEach(input => input.value=value);
  updateDerived();markDirty();
}
function onInput(event) {
  if (!state) return;
  const field = event.target;
  if (field.dataset.bind) {
    const numeric = field.type === 'number';
    setEffective(field.dataset.bind,numeric ? num(field.value) : field.value);
    updateDerived();
    markDirty();
  } else if (field.dataset.list) {
    const item = state[field.dataset.list]?.[num(field.dataset.index)];
    if (!item) return;
    item[field.dataset.field] = field.type === 'number' ? num(field.value) : field.value;
    updateDerived();
    if (field.dataset.list === 'inventory' && field.dataset.field === 'rarity') {
      const card = field.closest('.item-card');
      const slug = raritySlug(field.value);
      const badge = card?.querySelector('.rarity-badge');
      if (badge) {badge.className = `rarity-badge rarity-${slug}`;badge.textContent = `✧ ${rarityName(field.value)}`;}
      if (card) card.className = `item-card rarity-border-${slug}`;
    }
    markDirty();
  } else if (field.dataset.skill) {
    state.skills[field.dataset.skill] = num(field.value);
    field.closest('tr')?.classList.toggle('trained',num(field.value)>0);
    updateDerived();
    markDirty();
  }
}
async function itemUploadImage(file, index) {
  if (!file || !state || currentId === null) return;
  if (!['image/png','image/jpeg','image/webp'].includes(file.type)) return toast('Use PNG, JPG ou WEBP.',true);
  if (file.size > 5 * 1024 * 1024) return toast('A imagem deve ter no máximo 5 MB.',true);
  const characterId = currentId;
  const item = state.inventory[index];
  if (!item) return;
  toast('Preparando a imagem do item...');
  try {
    const response = await fetch(`/api/personagens/${characterId}/imagens`, {
      method:'POST', headers:{'Content-Type':file.type}, body:file
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Falha ao enviar imagem.');
    // Evita aplicar um upload atrasado ao item ou personagem errado.
    if (currentId !== characterId || !state.inventory.includes(item)) {
      await request(result.image,{method:'DELETE',body:'{}'}).catch(()=>{});
      return;
    }
    const older = safeImage(item.image);
    item.image = result.image;
    renderList('inventory');
    markDirty();
    await flushSave();
    if (older && older !== result.image) await request(older,{method:'DELETE',body:'{}'}).catch(()=>{});
    toast('Imagem adicionada e salva no seu computador!');
  } catch (error) { toast(error.message || 'Falha no envio da imagem.',true); }
}
async function itemRemoveImage(index) {
  if (!state || currentId === null) return;
  const item = state.inventory[index];
  if (!item) return;
  const previous = safeImage(item.image);
  if (!previous) return;
  item.image = '';
  renderList('inventory');markDirty();
  try {
    await flushSave();
    await request(previous,{method:'DELETE',body:'{}'});
    toast('Imagem removida.');
  } catch(e) { toast('Erro ao remover imagem: '+e.message,true); }
}
async function removeInventoryEntry(index) {
  if (!state) return;
  const item = state.inventory[index];
  const previous = safeImage(item?.image);
  state.inventory.splice(index,1);
  renderList('inventory');updateDerived();markDirty();
  if (previous) {
    try {await flushSave();await request(previous,{method:'DELETE',body:'{}'});} 
    catch(e) {toast('Item removido, mas a limpeza da imagem falhou: '+e.message,true);}
  }
}
async function onImage(file) {
  if (!file) return;
  if (!['image/png','image/jpeg','image/webp'].includes(file.type)) return toast('Envie PNG, JPG ou WEBP.',true);
  if (file.size > 1_000_000) return toast('Retrato acima de 1 MB. Escolha uma imagem menor.',true);
  const reader = new FileReader();
  reader.onload = () => {
    if (!state) return;
    state.identity.portrait = String(reader.result);
    updatePortrait();markDirty();toast('Retrato atualizado.');
  };
  reader.onerror = () => toast('Não foi possível ler a imagem.',true);
  reader.readAsDataURL(file);
}
function rollD20() {
  const d20 = 1 + Math.floor(Math.random() * 20);
  toast(`🎲 Você rolou 1d20 e tirou ${d20}!${d20 === 20 ? ' Acerto máximo!' : d20 === 1 ? ' Resultado mínimo!' : ''}`);
}

function attachListeners() {
  document.addEventListener('input',event => {
    if (handleTransformationInput(event)) return;
    onInput(event);
  });
  document.addEventListener('change',event => {
    if (event.target.dataset.skill || (event.target.dataset.list && event.target.matches('select'))) onInput(event);
  });
  document.addEventListener('click',event => {
    const tab = event.target.closest('[data-tab]');
    if (tab) {currentPage=tab.dataset.tab;updatePages();window.scrollTo({top:0,behavior:'smooth'});return;}
    if (handleTransformationClick(event)) return;
    const upload = event.target.closest('[data-item-upload]');
    if (upload) {const picker=$('#itemImageFile');picker.dataset.index=upload.dataset.itemUpload;picker.click();return;}
    const removeImage = event.target.closest('[data-item-image-remove]');
    if (removeImage) {void itemRemoveImage(num(removeImage.dataset.itemImageRemove));return;}
    const plus = event.target.closest('[data-add]');
    if (plus) {addRow(plus.dataset.add);return;}
    const minus = event.target.closest('[data-remove]');
    if (minus && state) {
      if (minus.dataset.remove === 'inventory') {void removeInventoryEntry(num(minus.dataset.index));return;}
      if (minus.dataset.remove === 'attacks' && currentMode()) return;
      state[minus.dataset.remove].splice(num(minus.dataset.index),1);
      renderList(minus.dataset.remove);updateDerived();markDirty();return;
    }
    const adjust = event.target.closest('[data-adjust]');
    if (adjust) adjustValue(adjust.dataset.adjust);
  });
  $('#newCharacter').addEventListener('click',() => void createCharacter());
  $('#emptyNew').addEventListener('click',() => void createCharacter());
  $('#deleteCharacter').addEventListener('click',() => void deleteCharacter());
  $('#characterSelect').addEventListener('change',async event => {
    const nextId = num(event.target.value);
    if (nextId === currentId) return;
    if (!await persistBeforeSwitch()) {renderSelector();return;}
    try {await chooseCharacter(nextId);} catch(e) {toast(e.message,true);renderSelector();}
  });
  $('#exportCharacter').addEventListener('click',downloadCharacter);
  $('#importCharacter').addEventListener('click',() => $('#importFile').click());
  $('#importFile').addEventListener('change',event => void importCharacter(event.target.files?.[0]));
  $('#itemImageFile').addEventListener('change',event => {
    const index = num(event.target.dataset.index);
    void itemUploadImage(event.target.files?.[0], index);
    event.target.value = '';
  });
  $('#portraitFile').addEventListener('change',event => {
    void onImage(event.target.files?.[0]);event.target.value='';
  });
  $('#rollD20').addEventListener('click',rollD20);
  $('#enableTransformations').addEventListener('change',event => {
    if (currentUser?.papel !== 'mestre' || !state) return;
    state.transformations.enabled = event.target.checked;
    if (!event.target.checked) state.transformations.activeId = null;
    renderTransformations();renderEffectiveFields();markDirty();
  });
  $('#addTransformation').addEventListener('click',() => {
    if (currentUser?.papel !== 'mestre' || !state) return;
    const id = `mode_${Date.now()}_${Math.random().toString(36).slice(2,9)}`;
    state.transformations.modes.push({id,name:'Novo modo',bonuses:Object.fromEntries(MODE_NUMERIC_FIELDS.map(([field])=>[field,0])),resistancesExtra:'',attacksMode:'replace',attacks:[]});
    renderTransformations();markDirty();
  });
  window.addEventListener('beforeunload',event => {
    if (dirty) {event.preventDefault();event.returnValue='';}
  });
}
function updateAuthMode(mode) {
  authMode = mode;
  $('#authLoginMode').classList.toggle('active',mode === 'login');
  $('#authRegisterMode').classList.toggle('active',mode === 'register');
  const isRegister = mode === 'register';
  $('#inviteField').hidden = !isRegister || bootstrapMaster;
  $('#authInvite').required = isRegister && !bootstrapMaster;
  $('#authPassword').autocomplete = isRegister ? 'new-password' : 'current-password';
  $('#authSubmit').textContent = isRegister ? (bootstrapMaster ? 'Criar conta do mestre' : 'Criar minha conta') : 'Entrar';
  $('#authDescription').textContent = bootstrapMaster
    ? 'Crie a primeira conta neste PC: ela será a conta do mestre.'
    : isRegister ? 'Use o convite que o mestre compartilhou com você.'
      : 'Entre com seu usuário e sua senha para abrir suas fichas.';
  $('#authError').hidden = true;
}
function showAuth() {
  $('#authOverlay').hidden = false;
  $('#appShell').hidden = true;
  $('#authUsername').focus();
}
async function showApp(user) {
  currentUser = user;
  $('#authOverlay').hidden = true;
  $('#appShell').hidden = false;
  $('#currentUser').textContent = `${user.papel === 'mestre' ? '♛ MESTRE' : 'AVENTUREIRO'} · ${user.nome}`;
  $('#newInvite').hidden = user.papel !== 'mestre';
  await loadCharacters();
}
async function loadCharacters() {
  await listFromServer();
  if (!characters.length) {
    const result = await request('/api/personagens',{method:'POST',body:JSON.stringify({data:freshData()})});
    await listFromServer();
    await chooseCharacter(result.id);
  } else await chooseCharacter(characters[0].id);
}
async function submitAuth(event) {
  event.preventDefault();
  const submit = $('#authSubmit');
  submit.disabled = true;
  $('#authError').hidden = true;
  try {
    const body = {
      username: $('#authUsername').value.trim(),
      password: $('#authPassword').value,
      invite: $('#authInvite').value.trim()
    };
    const path = authMode === 'register' ? '/api/registrar' : '/api/entrar';
    const result = await request(path,{method:'POST',body:JSON.stringify(body)});
    $('#authPassword').value = '';
    await showApp(result.user);
  } catch(e) {
    $('#authError').textContent = e.message;
    $('#authError').hidden = false;
  } finally {submit.disabled = false;}
}
async function logout() {
  if (!await persistBeforeSwitch()) return;
  try {await request('/api/sair',{method:'POST',body:'{}'});} catch(e) {toast(e.message,true);return;}
  characters = []; currentId = null; state = null; currentUser = null; dirty = false;
  $('#authPassword').value='';
  updateAuthMode('login');
  showAuth();
}
async function generateInvite() {
  try {
    const result = await request('/api/convites',{method:'POST',body:'{}'});
    $('#inviteCodeOutput').value = result.invite;
    $('#inviteDialog').showModal();
  } catch(e) {toast(e.message,true);}
}
async function copyInvite() {
  try {
    await navigator.clipboard.writeText($('#inviteCodeOutput').value);
    $('#copyInvite').textContent = 'Copiado!';
  } catch(e) {
    $('#inviteCodeOutput').select();
    toast('Selecione e copie o código manualmente.');
  }
}
async function initialize() {
  attachListeners();
  $('#authForm').addEventListener('submit',event => void submitAuth(event));
  $('#authLoginMode').addEventListener('click',() => updateAuthMode('login'));
  $('#authRegisterMode').addEventListener('click',() => updateAuthMode('register'));
  $('#logoutButton').addEventListener('click',() => void logout());
  $('#newInvite').addEventListener('click',() => void generateInvite());
  $('#copyInvite').addEventListener('click',() => void copyInvite());
  $('#closeInvite').addEventListener('click',() => $('#inviteDialog').close());
  try {
    const config = await request('/api/config');
    bootstrapMaster = Boolean(config.criarMestre);
    updateAuthMode(bootstrapMaster ? 'register' : 'login');
    const session = await request('/api/conta');
    await showApp(session.user);
  } catch(e) {
    showAuth();
    if (e.message.includes('Não foi possível acessar') || e.message.includes('Resposta inválida')) {
      $('#authError').textContent = 'Servidor indisponível. No terminal, execute python servidor.py.';
      $('#authError').hidden = false;
    }
  }
}
document.addEventListener('DOMContentLoaded', () => {void initialize();});
