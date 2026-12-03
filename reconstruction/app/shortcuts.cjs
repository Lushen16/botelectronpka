'use strict';

const ACCELERATOR_MAP = Object.freeze({
  ctrl: 'Control',
  control: 'Control',
  alt: 'Alt',
  shift: 'Shift',
  cmd: 'Super',
  meta: 'Super',
  win: 'Super',
  super: 'Super',
  cmdorctrl: 'CommandOrControl',
  commandorcontrol: 'CommandOrControl',
  altgr: 'AltGr',
  ins: 'Insert',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  del: 'Delete',
  delete: 'Delete',
  pgup: 'PageUp',
  pageup: 'PageUp',
  pgdn: 'PageDown',
  pagedown: 'PageDown',
  esc: 'Escape',
  escape: 'Escape',
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  enter: 'Return',
  return: 'Return',
  backspace: 'Backspace',
  bs: 'Backspace',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  equal: '=',
  equals: '=',
  minus: '-',
  plus: 'Plus',
  numadd: 'numadd',
  numpadadd: 'numadd',
  numsub: 'numsub',
  numpadsubtract: 'numsub',
  nummult: 'nummult',
  numpadmultiply: 'nummult',
  numdiv: 'numdiv',
  numpaddivide: 'numdiv',
  numdec: 'numdec',
  numpaddecimal: 'numdec',
});

function splitAccelerator(text) {
  if (text === '+') return ['Plus'];
  const parts = [];
  let i = 0;
  while (i < text.length) {
    const plus = text.indexOf('+', i);
    if (plus < 0) {
      parts.push(text.slice(i));
      break;
    }
    if (plus === i) {
      parts.push('Plus');
      i += 1;
      if (text[i] === '+') i += 1;
      continue;
    }
    parts.push(text.slice(i, plus));
    i = plus + 1;
    if (i === text.length) break;
  }
  return parts.map(part => part.trim()).filter(Boolean);
}

/**
 * Normalizes a hotkey string into an Electron `globalShortcut` accelerator.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeAccelerator(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '+') return 'Plus';
  if (trimmed === '=' || trimmed === '-') return trimmed;
  const parts = splitAccelerator(trimmed);
  if (!parts.length) return '';
  return parts.map(token => {
    const lower = token.toLowerCase();
    if (Object.hasOwn(ACCELERATOR_MAP, lower)) return ACCELERATOR_MAP[lower];
    const fnMatch = /^f([1-9]|1\d|2[0-4])$/i.exec(token);
    if (fnMatch) return 'F' + fnMatch[1];
    const numMatch = /^(?:numpad|num)([0-9])$/i.exec(token);
    if (numMatch) return 'num' + numMatch[1];
    if (/^[a-z]$/i.test(token)) return token.toUpperCase();
    return token;
  }).join('+');
}

/**
 * Coordinates Electron global shortcut registration with re-entrant pause protection.
 * @param {{ globalShortcut: { register: Function, unregisterAll: Function }, onMenu?: Function, onPause?: Function }} deps
 */
function createShortcutManager({ globalShortcut, onMenu, onPause }) {
  let pauseBusy = false;

  function register(tools = {}) {
    globalShortcut.unregisterAll();
    const menuKey = normalizeAccelerator(tools?.menuHotkey);
    const pauseKey = normalizeAccelerator(tools?.pauseHotkey);
    const result = {
      registered: false,
      menu: false,
      pause: false,
      menuKey,
      pauseKey,
    };

    // Register Pause before Menu so Pause wins if both accidentally share a key.
    if (pauseKey) {
      try {
        result.pause = Boolean(globalShortcut.register(pauseKey, () => {
          if (pauseBusy) return;
          pauseBusy = true;
          Promise.resolve()
            .then(() => onPause?.())
            .catch(() => {})
            .finally(() => { pauseBusy = false; });
        }));
      } catch {
        result.pause = false;
      }
    }

    if (menuKey && menuKey.toLowerCase() !== pauseKey.toLowerCase()) {
      try {
        result.menu = Boolean(globalShortcut.register(menuKey, () => {
          onMenu?.();
        }));
      } catch {
        result.menu = false;
      }
    }

    result.registered = Boolean(result.menu || result.pause);
    return result;
  }

  return { register };
}

module.exports = { normalizeAccelerator, createShortcutManager };
