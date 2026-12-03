'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const schema = require('../reconstruction/app/ui/schema.js');
const messages = require('../reconstruction/app/ui/messages.js');
const { validateConfig } = require('../reconstruction/settings.cjs');

const ROOT = path.resolve(__dirname, '..');

test('app.js defaults to Combate, omits Scripts tab, and renames Targeting/Walker to Combate/CaveBot', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'reconstruction/app/ui/app.js'), 'utf8');
  assert.match(appSrc, /selectedTab="target"/u);
  assert.match(appSrc, /tabs\.filter\(e=>"scripts"!==e\.key\)/u);
  assert.match(appSrc, /"target"===e\?"Combate":"walker"===e\?"CaveBot":"alerts"===e\?"Alertas"/u);
});

test('schema.js preserves scripts key so saved profiles still validate', () => {
  assert.ok(schema.tabs.some(tab => tab.key === 'scripts'));
  const cfg = schema.createConfig();
  cfg.scripts.entries.push({ name: 'Saved Macro', interval: 250, code: 'return 1' });
  const validated = validateConfig(cfg);
  assert.equal(validated.scripts.entries.length, 1);
});

test('messages.js maps new Combate/CaveBot labels and still resolves legacy Targeting/Walker paths', () => {
  assert.equal(messages.fieldInfo('target.monsters').location, 'Combate > Criaturas configuradas');
  assert.match(messages.fieldMessage('target.monsters', 'campo inválido.'), /^Confira Combate > Criaturas configuradas:/u);
  assert.equal(messages.fieldInfo('walker.waypoints').location, 'CaveBot > Waypoints');

  assert.equal(messages.details('Confira Combate > Combo > Hotkey AutoCombo: faltando.').tab, 'target');
  assert.equal(messages.details('Confira Targeting > Revive automático > Hotkey Revive: faltando.').tab, 'target');
  assert.equal(messages.details('Confira CaveBot > Waypoints: inválido.').tab, 'walker');
  assert.equal(messages.details('Confira Walker > Waypoints: inválido.').tab, 'walker');
});

test('style.css implements blood-red and pitch-black palette, rounded bars/cards, and a strictly square minimap', () => {
  const css = fs.readFileSync(path.join(ROOT, 'reconstruction/app/ui/style.css'), 'utf8');

  assert.match(css, /--bg:\s*#0a0a0d/u);
  assert.match(css, /--bg-bar:\s*#060608/u);
  assert.match(css, /--accent:\s*#c81024/u);
  assert.match(css, /--accent-bright:\s*#e6192e/u);
  assert.match(css, /#tabs button\s*\{[^}]*border-radius:\s*999px/u);
  assert.match(css, /\.workspace-tools\s*\{[^}]*border-radius:\s*999px/u);
  assert.match(css, /\.bot-editor,\s*\.bot-aside,\s*\.target-editor,\s*\.target-roster,\s*\.walker-sidebar,\s*\.hoenn-teams\s*\{[^}]*border-radius:\s*12px/u);
  assert.match(css, /\.walker-map\s*\{[^}]*border-radius:\s*0/u);
  assert.match(css, /\.minimap-body\s*\{[^}]*border-radius:\s*0/u);
  assert.match(css, /\.walker-map-canvas\s*\{[^}]*border-radius:\s*0/u);
});
