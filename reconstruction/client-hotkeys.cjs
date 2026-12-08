'use strict';

/**
 * CLIENT HOTKEYS — leitura SEGURA das hotkeys do cliente (PokeAlliance).
 *
 * Fonte: `%APPDATA%/PokeAlliance/PokeAllianceV3/config.otml` (teclas da Pokebar/
 * action bar) e `settings/profiles.json` (indice do perfil por personagem).
 *
 * O parser de OTML aqui e' por INDENTACAO e nao usa dependencias externas. Tudo
 * e' so' leitura: nunca escreve no cliente, nunca abre o processo do jogo.
 *
 * Uso:
 *   const hk = loadClientHotkeys({ playerName });
 *   resolvePokebarHotkeyForPokemon(roster, 'Steelix', hk.pokebar)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/* Tecla final valida: 1 letra/digito ou F1-F12. */
const KEY_TOKEN = /^(?:[a-z0-9]|f(?:[1-9]|1[0-2]))$/u;
const MODIFIER_ORDER = ['ctrl', 'alt', 'shift'];
/* Spec de teclado valido: ate' 2 modificadores (ctrl/alt/shift) + tecla, na
 * ORDEM canonica ctrl < alt < shift. Alinhado a `walker_input.py::press_hotkey`
 * (max 3 partes). Rejeita 3 modificadores e modificadores duplicados. */
const KEY_SPEC = /^(?:(?:ctrl|alt|shift)\+)?(?:(?:ctrl|alt|shift)\+)?(?:[a-z0-9]|f(?:[1-9]|1[0-2]))$/iu;

/** Canonicaliza a ordem dos modificadores (ctrl < alt < shift) e minusculiza.
 *  Retorna null se invalido (3+ modificadores, duplicado, sem tecla final,
 *  mouse, etc.). `'Alt+Ctrl+1'` -> `'ctrl+alt+1'`. */
function canonicalizeHotkeySpec(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if (/^mouse/iu.test(text)) return null;
  const parts = text.split('+').map(p => p.trim().toLowerCase()).filter(Boolean);
  if (!parts.length || parts.length > 3) return null; // ate' 2 mods + tecla
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (!KEY_TOKEN.test(key)) return null; // tecla final invalida
  // Modificadores devem ser de MODIFIER_ORDER, sem duplicatas.
  const seen = new Set();
  for (const mod of mods) {
    if (!MODIFIER_ORDER.includes(mod) || seen.has(mod)) return null;
    seen.add(mod);
  }
  mods.sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
  return [...mods, key].join('+');
}

function normalizeKeySpec(raw) {
  return canonicalizeHotkeySpec(raw);
}

function defaultClientDataDir(env = process.env) {
  const appdata = env.APPDATA && String(env.APPDATA).trim()
    ? String(env.APPDATA).trim()
    : path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appdata, 'PokeAlliance', 'PokeAllianceV3');
}

function parseJsonSafe(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function normalizeName(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** Le `settings/profiles.json` (`{"CharName": 1, ...}`) e devolve o indice do
 *  perfil do personagem (case-insensitive, trimmed). Sem match -> 1. */
function resolveProfileIndex(profilesJsonText, playerName) {
  const data = typeof profilesJsonText === 'string' ? parseJsonSafe(profilesJsonText) : profilesJsonText;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 1;
  const wanted = normalizeName(playerName);
  if (!wanted) return 1;
  for (const [key, value] of Object.entries(data)) {
    if (normalizeName(key) === wanted) {
      const index = Number(value);
      if (Number.isInteger(index) && index > 0) return index;
    }
  }
  return 1;
}

/* ---------------------------------------------------------------------------
 * Parser OTML por indentacao.
 *
 * OTML e' uma arvore `chave: valor`. Vamos montar um mapa de caminho
 * (`a/b/c`) -> valor/texto, respeitando a indentacao (espacos). Blocos terminam
 * com `:`; valores sao o resto da linha.
 * ------------------------------------------------------------------------- */
function parseOtmlFlat(otmlText) {
  const lines = String(otmlText ?? '').replace(/\r\n?/gu, '\n').split('\n');
  const stack = []; // { indent, key }
  const flat = new Map();
  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/u.test(rawLine)) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const content = rawLine.trim();
    const match = content.match(/^([^:]+):(.*)$/u);
    if (!match) continue;
    const key = match[1].trim();
    const value = match[2].trim();
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const fullPath = [...stack.map(entry => entry.key), key].join('/');
    if (value === '') {
      stack.push({ indent, key });
    } else {
      flat.set(fullPath, value);
    }
  }
  return flat;
}

/* Le a tecla de uma acao. Suporta a estrutura REAL do OTML
 * (`<base>/keys/<chatDisabled|chatEnabled>/<field>/key`) e a forma plana
 * (`<base>/<field>` / `<base>/<branch>/<field>`). Tenta sempre `chatDisabled`
 * inteiro antes de fazer fallback para `chatEnabled` quando todas as chaves
 * de `chatDisabled` estiverem vazias. */
function firstValidKey(flat, base, normalize = normalizeKeySpec) {
  const fields = ['primaryKey', 'secondaryKey', 'tertiaryKey'];
  const branches = ['chatDisabled', 'chatEnabled'];
  // 1. Forma real (nested `<base>/keys/<branch>/<field>/key`).
  for (const branch of branches) {
    for (const field of fields) {
      const key = normalize(flat.get(`${base}/keys/${branch}/${field}/key`));
      if (key) return key;
    }
  }
  // 2. Forma plana com branch (`<base>/<branch>/<field>`).
  for (const branch of branches) {
    for (const field of fields) {
      const key = normalize(flat.get(`${base}/${branch}/${field}`));
      if (key) return key;
    }
  }
  // 3. Forma plana simples (`<base>/<field>`).
  for (const field of fields) {
    const key = normalize(flat.get(`${base}/${field}`));
    if (key) return key;
  }
  // 4. Forma ultra-plana (`<base>: <tecla>` diretamente) — usada em fixtures.
  return normalize(flat.get(base));
}

/** Extrai o resumo da Pokebar/action bar do `config.otml`. */
function parseOtmlPokebarHotkeys(otmlText, profileIndex = 1) {
  const flat = parseOtmlFlat(otmlText);
  const profilesRoot = 'hotkeysConfigSettings';
  const wanted = Number.isInteger(profileIndex) && profileIndex > 0 ? profileIndex : 1;
  let effectiveIndex = wanted;
  let profileBase = `${profilesRoot}/hotkeyProfile_${wanted}`;
  if (![...flat.keys()].some(k => k.startsWith(profileBase + '/')) && wanted !== 1) {
    profileBase = `${profilesRoot}/hotkeyProfile_1`;
    /* Fallback: o indice EFETIVO lido e' 1, nao o pedido. */
    effectiveIndex = 1;
  }

  const result = {
    available: true,
    profileIndex: effectiveIndex,
    pokebar: {},
    pokebarCycle: null,
    moveHotkeys: {},
    actionBar: {},
    actionBarItems: [],
    actionBarByItemId: {},
    autoCombo: null,
    order: null,
    revive: null,
    defensiveMode: firstValidKey(flat, `${profileBase}/pokemonProfile/DEFENSIVE_MODE`, raw => {
      const key = raw?.trim().toLowerCase();
      return /^mousex[12]$/u.test(key) ? key : normalizeKeySpec(raw);
    }),
  };

  // Pokebar: POKEBAR_1..6 e POKEBAR_CYCLE.
  for (let n = 1; n <= 6; n += 1) {
    const key = firstValidKey(flat, `${profileBase}/pokebarProfile/POKEBAR_${n}`);
    if (key) result.pokebar[n] = key;
  }
  result.pokebarCycle = firstValidKey(flat, `${profileBase}/pokebarProfile/POKEBAR_CYCLE`);

  for (let n = 1; n <= 12; n += 1) {
    const key = firstValidKey(flat, `${profileBase}/pokemonProfile/ACTION_${n}`);
    if (key) result.moveHotkeys[n] = key;
  }

  // Action bar: AUTOCOMBO, ORDER e ACTION_BAR_1..20.
  const actionProfile = `${profileBase}/actionProfile`;
  result.autoCombo = firstValidKey(flat, `${actionProfile}/ACTION_BAR_AUTOCOMBO`);
  result.order = firstValidKey(flat, `${actionProfile}/ACTION_BAR_ORDER`);
  for (let n = 1; n <= 20; n += 1) {
    const key = firstValidKey(flat, `${actionProfile}/ACTION_BAR_${n}`);
    if (key) result.actionBar[n] = key;
  }

  // Cruzamento completo da Action Bar: ACTION_BAR_1..20 (itemId, action, type <-> slot <-> tecla).
  const toOptInt = (raw) => {
    if (raw === undefined || raw === null) return null;
    const text = String(raw).trim();
    if (!/^-?\d+$/u.test(text)) return null;
    const num = Number(text);
    return Number.isSafeInteger(num) ? num : null;
  };
  for (let n = 1; n <= 20; n += 1) {
    const base = `actionBarSettings/ACTION_BAR_${n}`;
    const itemId = toOptInt(flat.get(`${base}/itemId`));
    if (itemId !== null && itemId > 0) {
      const key = result.actionBar[n] || null;
      const action = toOptInt(flat.get(`${base}/action`));
      const type = toOptInt(flat.get(`${base}/type`));
      result.actionBarItems.push({
        slot: n,
        itemId,
        key,
        hasKey: Boolean(key),
        action,
        type,
      });
      const idKey = String(itemId);
      if (!result.actionBarByItemId[idKey]) result.actionBarByItemId[idKey] = [];
      result.actionBarByItemId[idKey].push(n);
    }
    if (itemId === 3156 && result.actionBar[n] && !result.revive) {
      result.revive = { slot: n, key: result.actionBar[n] };
    }
  }
  return result;
}

const emptyResult = (reason) => ({
  available: false,
  reason,
  profileIndex: 1,
  pokebar: {},
  pokebarCycle: null,
  moveHotkeys: {},
  actionBar: {},
  actionBarItems: [],
  actionBarByItemId: {},
  autoCombo: null,
  order: null,
  revive: null,
});

/* Cache por (configPath, profilesPath, configMtimeMs, profilesMtimeMs, playerName). */
const cache = new Map();

function loadClientHotkeys({ dataDir, playerName, env = process.env } = {}) {
  try {
    const dir = dataDir && String(dataDir).trim() ? String(dataDir).trim() : defaultClientDataDir(env);
    const configPath = path.join(dir, 'config.otml');
    const profilesPath = path.join(dir, 'settings', 'profiles.json');
    let configStat;
    let profilesStat;
    try { configStat = fs.statSync(configPath); } catch { return emptyResult('config.otml ausente'); }
    const configMtimeMs = configStat.mtimeMs;
    let profilesMtimeMs = 0;
    let profileIndex = 1;
    try {
      profilesStat = fs.statSync(profilesPath);
      profilesMtimeMs = profilesStat.mtimeMs;
      const profilesText = fs.readFileSync(profilesPath, 'utf8');
      profileIndex = resolveProfileIndex(profilesText, playerName);
    } catch { profilesMtimeMs = 0; profileIndex = 1; }

    const cacheKey = [configPath, profilesPath, configMtimeMs, profilesMtimeMs, normalizeName(playerName)].join('|');
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const otmlText = fs.readFileSync(configPath, 'utf8');
    const parsed = parseOtmlPokebarHotkeys(otmlText, profileIndex);
    // Cache com limite simples para nao crescer sem teto.
    if (cache.size > 8) cache.clear();
    cache.set(cacheKey, parsed);
    return parsed;
  } catch (error) {
    return emptyResult(error && error.message ? error.message : 'leitura falhou');
  }
}

/** Resolve a tecla da Pokebar para um Pokemon a partir do roster (slot unico). */
function resolvePokebarHotkeyForPokemon(roster, pokemonName, pokebarHotkeys) {
  const wanted = normalizeName(pokemonName);
  if (!wanted) return { key: null, slot: null, ambiguous: false };
  const matches = (Array.isArray(roster) ? roster : [])
    .filter(entry => entry && Number.isInteger(entry.slot) && entry.slot >= 1 && entry.slot <= 6
      && normalizeName(entry.name) === wanted);
  if (matches.length === 0) return { key: null, slot: null, ambiguous: false };
  if (matches.length > 1) return { key: null, slot: null, ambiguous: true };
  const slot = matches[0].slot;
  const key = pokebarHotkeys
    ? (pokebarHotkeys[String(slot)] ?? pokebarHotkeys[slot] ?? null)
    : null;
  return { key: key ?? null, slot, ambiguous: false };
}

/** Resolve a hotkey fisica da Action Bar para um itemId (ex.: Pokebola).
 *  Rejeita slots sem tecla e itemIds espalhados em multiplos slots com teclas distintas. */
function resolveActionBarHotkeyForItem(hotkeys, itemId, options = {}) {
  const parsedId = Number(itemId);
  const id = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : null;
  if (!id) {
    return { ok: false, reason: 'invalid-item', itemId: null, key: null, slot: null, slots: [], keys: [] };
  }
  if (!hotkeys || hotkeys.available !== true || !Array.isArray(hotkeys.actionBarItems)) {
    return { ok: false, reason: 'unavailable', itemId: id, key: null, slot: null, slots: [], keys: [] };
  }
  const matches = hotkeys.actionBarItems.filter(row => row && Number(row.itemId) === id);
  if (!matches.length) {
    return { ok: false, reason: 'item-not-on-bar', itemId: id, key: null, slot: null, slots: [], keys: [] };
  }
  const rowKey = (row) => {
    if (typeof row.key === 'string' && row.key.trim()) return row.key.trim();
    const mapped = hotkeys.actionBar?.[row.slot] ?? hotkeys.actionBar?.[String(row.slot)];
    return normalizeKeySpec(mapped) || null;
  };
  const allSlots = matches.map(m => m.slot);
  if (Number.isInteger(options.preferredSlot)) {
    const preferred = matches.find(m => m.slot === options.preferredSlot);
    if (preferred) {
      const pKey = rowKey(preferred);
      if (pKey) {
        return {
          ok: true,
          itemId: id,
          key: pKey,
          slot: preferred.slot,
          action: preferred.action ?? null,
          type: preferred.type ?? null,
          slots: allSlots,
          keys: [pKey],
        };
      }
      return {
        ok: false,
        reason: 'slot-without-key',
        itemId: id,
        key: null,
        slot: preferred.slot,
        slots: allSlots,
        keys: [],
      };
    }
  }
  const keyed = matches
    .map(m => ({ ...m, _resolvedKey: rowKey(m) }))
    .filter(m => m._resolvedKey !== null);
  if (!keyed.length) {
    return {
      ok: false,
      reason: 'slot-without-key',
      itemId: id,
      key: null,
      slot: matches[0].slot,
      slots: allSlots,
      keys: [],
    };
  }
  const distinctKeys = [...new Set(keyed.map(m => m._resolvedKey))];
  if (distinctKeys.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous-item-slots',
      itemId: id,
      key: null,
      slot: null,
      slots: keyed.map(m => m.slot),
      keys: distinctKeys,
    };
  }
  return {
    ok: true,
    itemId: id,
    key: distinctKeys[0],
    slot: keyed[0].slot,
    action: keyed[0].action ?? null,
    type: keyed[0].type ?? null,
    slots: allSlots,
    keys: distinctKeys,
  };
}

module.exports = {
  defaultClientDataDir,
  resolveProfileIndex,
  parseOtmlFlat,
  parseOtmlPokebarHotkeys,
  loadClientHotkeys,
  resolvePokebarHotkeyForPokemon,
  resolveActionBarHotkeyForItem,
  normalizeKeySpec,
  canonicalizeHotkeySpec,
  KEY_SPEC,
};
