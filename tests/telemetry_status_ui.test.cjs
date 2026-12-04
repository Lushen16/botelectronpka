'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { telemetryStatus, renderTelemetryStatus } = require('../reconstruction/app/ui/diagnostics.js');
const session = telemetry => ({ pid: 7, ageMs: 0, telemetry });

test('status preserves unknown values, zero sequence, blind and observed empty', () => {
  assert.equal(telemetryStatus(null).age, '—');
  assert.equal(telemetryStatus(null).mode, '—');
  const blind = telemetryStatus(session({ source:'chain',seq:0,creaturesAvailable:false,itemsAvailable:false }),
    {pid:7,telemetry:{intervalMs:5000}});
  assert.equal(blind.seq,'0');
  assert.equal(blind.interval,'5 s');
  assert.equal(blind.age,'0 ms');
  assert.equal(blind.creatures,'Blind · criaturas indisponíveis');
  assert.equal(blind.items,'Indisponíveis');
  const empty = telemetryStatus(session({ creaturesAvailable:true,creatures:[],itemsAvailable:true,items:[] }));
  assert.equal(empty.blind,false);
  assert.equal(empty.creatures,'Criaturas observadas');
  assert.equal(empty.items,'Observados');
});

test('status never borrows metadata or errors from a different selected session', () => {
  const state = telemetryStatus(session({}),{pid:8,telemetry:{mode:'chain',intervalMs:2000},error:'unsupported-build'});
  assert.equal(state.mode,'—');
  assert.equal(state.interval,'—');
  assert.equal(state.buildError,'');
});

test('missing PIDs never match runtime metadata implicitly', () => {
  const state = telemetryStatus({telemetry:{}},{telemetry:{mode:'chain',intervalMs:5000},error:'unsupported-build'});
  assert.equal(state.mode,'—');
  assert.equal(state.interval,'—');
  assert.equal(state.buildError,'');
});

test('null runtime and configuration leave diagnostics readable', () => {
  const state = telemetryStatus(session({seq:1}),null,null);
  assert.equal(state.seq,'1');
  assert.equal(state.interval,'—');
});

test('structured and coded build errors are displayed without exposing the raw message', () => {
  for (const problem of [{reason:'build-unsupported'}, {blocker:{code:'build-unsupported'}},
    {error:{code:'build-unsupported',message:'private/path'}}]) {
    const state = telemetryStatus({...session({}),...problem});
    assert.match(state.buildError,/Build não suportado/u);
    assert.doesNotMatch(state.buildError,/private/u);
  }
  const state = telemetryStatus(session({}),{pid:7,reason:'build-unsupported'});
  assert.match(state.buildError,/Build não suportado/u);
});

test('status displays sampled age without treating a future timestamp as fresh', () => {
  const state = telemetryStatus({ stale:true,telemetry:{sampledAtMs:1000} },{}, {}, 6500);
  assert.equal(state.age,'5,5 s · atrasada');
  assert.equal(telemetryStatus({telemetry:{sampledAtMs:7000}},{}, {},6500).age,'—');
  assert.equal(telemetryStatus(session({seq:NaN,intervalMs:-1})).interval,'—');
});

test('renderer removes obsolete blind badge and build error as snapshots change', () => {
  const ids = ['sample-mode','sample-interval','sample-seq','sample-age','sample-creatures','sample-items','sample-build-error'];
  const elements = new Map(ids.map(id => [id,{ textContent:'',hidden:true,classList:{toggle(name,value){this[name]=value;}} }]));
  const document = {getElementById:id=>elements.get(id)};
  renderTelemetryStatus(document,{ ...session({creaturesAvailable:false}),error:'unknown executable identity: digest' });
  assert.equal(elements.get('sample-creatures').classList.blind,true);
  assert.equal(elements.get('sample-build-error').hidden,false);
  assert.match(elements.get('sample-build-error').textContent,/Build não suportado/u);
  renderTelemetryStatus(document,session({source:'native',creaturesAvailable:true}));
  assert.equal(elements.get('sample-mode').textContent,'native');
  assert.equal(elements.get('sample-creatures').classList.blind,false);
  assert.equal(elements.get('sample-build-error').hidden,true);
  assert.equal(elements.get('sample-build-error').textContent,'');
});

test('main interface wires the status renderer and provides labels for every value', () => {
  const ui = path.join(__dirname,'../reconstruction/app/ui');
  const html = fs.readFileSync(path.join(ui,'index.html'),'utf8');
  const app = fs.readFileSync(path.join(ui,'app.js'),'utf8');
  assert.match(app,/PkaDiagnostics\.renderTelemetryStatus\(document,n,runtime,config\.telemetry\)/u);
  assert.match(html,/aria-labelledby="sample-status-title"/u);
  assert.match(html,/id="sample-creatures"[^>]*role="status"/u);
  assert.match(html,/<dt>Sequência<\/dt><dd id="sample-seq">/u);
  assert.match(html,/<dt>Idade da amostra<\/dt><dd id="sample-age">/u);
});

test('app.js handles chain live panel safely without roster array crash and adjusts 5s freshness limit', () => {
  const app = fs.readFileSync(path.join(__dirname, '../reconstruction/app/ui/app.js'), 'utf8');
  assert.match(app, /Array\.isArray\(t\?\.roster\)/u);
  assert.match(app, /"chain"===t\?\.mode\|\|"chain"===t\?\.source\|\|"chain"===n\?\.source\?Math\.max\(2e3,\(Number\(t\?\.intervalMs\)\|\|5e3\)\+1500\):1e3/u);
  assert.match(app, /Pokémon: sem leitura \(Blind\)/u);
  assert.match(app, /runtime\?\.pokemonFollow/u);
  assert.match(app, /filter\(\(\[,t\]\)=>"string"==typeof t&&t\.trim\(\)\)/u);
  assert.match(app, /notice\.textContent === "Não foi possível concluir\. Tente novamente\." \? message : notice\.textContent/u);
});

test('walker.js renders live ownPokemon follow status and minimap marker without crashes', async () => {
  const vm = require('node:vm');
  const uiDir = path.join(__dirname, '../reconstruction/app/ui');
  const drawCalls = [];
  const makeCtx = () => ({
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '', font: '', textAlign: '', textBaseline: '', imageSmoothingEnabled: true,
    fillRect() {}, clearRect() {}, drawImage() {}, putImageData() {},
    createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    save() {}, restore() {},
    setLineDash(v) { drawCalls.push(['setLineDash', v]); },
    beginPath() {}, moveTo() {}, lineTo() {}, arc(x, y) { drawCalls.push(['arc', x, y]); },
    stroke() {}, fill() {}, strokeRect() {}, strokeText() {},
    fillText(txt) { drawCalls.push(['fillText', txt]); },
  });
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '', textContent: '', value: '', hidden: false, disabled: false,
      title: '', tabIndex: 0, width: 160, height: 160, clientWidth: 160, clientHeight: 160,
      scrollTop: 0, children: [], dataset: {}, style: { setProperty() {} }, isConnected: true, checked: false,
      draggable: false,
      classList: {
        _set: new Set(),
        toggle(k, f) { const on = f === undefined ? !this._set.has(k) : !!f; on ? this._set.add(k) : this._set.delete(k); return on; },
        add(k) { this._set.add(k); },
        remove(...ks) { ks.forEach(k => this._set.delete(k)); },
        contains(k) { return this._set.has(k); },
      },
      attributes: new Map(),
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k); },
      addEventListener() {},
      append(...nodes) { for (const n of nodes) if (n && typeof n === 'object') { this.children.push(n); n.parentNode = this; } },
      replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
      querySelector(sel) {
        const match = (node) => {
          if (!node || typeof node !== 'object') return false;
          if (sel.startsWith('.')) return String(node.className || '').split(/\s+/u).includes(sel.slice(1));
          return String(node.tagName || '').toLowerCase() === sel.toLowerCase();
        };
        for (const c of this.children) {
          if (match(c)) return c;
          const nested = c.querySelector?.(sel);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll() { return []; },
      getContext() { return makeCtx(); },
      getBoundingClientRect() { return { left: 0, top: 0, width: 160, height: 160 }; },
      focus() {}, setPointerCapture() {},
    };
    return el;
  };
  const fakeWindow = {
    addEventListener() {},
    confirm: () => true,
    PkaMessages: require(path.join(uiDir, 'messages.js')),
    PkaSchema: require(path.join(uiDir, 'schema.js')),
    PkaDiagnostics: require(path.join(uiDir, 'diagnostics.js')),
    PkaWalker: require(path.join(uiDir, 'walker-model.js')),
    PkaGuildDailyUI: { create: () => ({ render() {}, refresh() {}, hide() {}, reset() {} }) },
  };
  const ctx = {
    window: fakeWindow,
    globalThis: null,
    document: {
      hidden: false,
      createElement: (tag) => makeEl(tag),
      createElementNS: (_namespace, tag) => makeEl(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: t }),
    },
    ImageData: class { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    performance: { now: () => 1000 },
  };
  ctx.globalThis = ctx;
  fakeWindow.document = ctx.document;
  vm.createContext(ctx);
  for (const name of ['ui.js', 'walker.js']) {
    vm.runInContext(fs.readFileSync(path.join(uiDir, name), 'utf8'), ctx, { filename: name });
  }
  const cfg = fakeWindow.PkaSchema.createConfig();
  cfg.target.luring.enabled = true;
  const logs = [];
  let currentSession = {
    online: true, stale: false, ageMs: 100,
    telemetry: {
      nativeVerified: true, pulseVersion: 3,
      position: { x: 100, y: 100, z: 7 },
      ownPokemon: { name: 'Raichu', healthPercent: 95, pos: { x: 105, y: 100, z: 7 } },
      creaturesAvailable: true,
    },
  };
  let currentRuntime = {
    modules: ['walker'],
    phase: 'Andando',
    pokemonFollow: { mode: 'distance', status: 'holding', distance: 5, holdWalker: true, pos: { x: 105, y: 100, z: 7 } },
  };
  const walkerTab = fakeWindow.PkaWalkerUI.create({
    node: (tag, cls, txt) => {
      const el = makeEl(tag);
      if (cls) el.className = cls;
      if (txt !== undefined) el.textContent = String(txt);
      return el;
    },
    getConfig: () => cfg,
    getSession: () => currentSession,
    getRuntime: () => currentRuntime,
    changed() {},
    viewChanged() {},
    log(msg, isErr) { if (isErr) logs.push(msg); },
    run() {},
    api: {
      walkerProfiles: async () => [],
      mapInfo: async () => ({ custom: false, filename: 'default.otmm', mtime: 1, first: { x: 100, y: 100, z: 7 } }),
      mapRegion: async (r) => ({
        x: 90, y: 90, z: 7, width: 32, height: 32, mtime: 1,
        pixels: new Uint8Array(32 * 32 * 4),
        flags: new Uint8Array(32 * 32),
      }),
    },
  });
  const container = makeEl('div');
  walkerTab.render(container);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const findByClass = (root, cls) => {
    if (!root || typeof root !== 'object') return null;
    if (String(root.className || '').split(/\s+/u).includes(cls)) return root;
    for (const c of root.children || []) {
      const hit = findByClass(c, cls);
      if (hit) return hit;
    }
    return null;
  };
  const lureHelp = findByClass(container, 'walker-lure-help');
  assert.ok(lureHelp);
  assert.deepEqual(logs, [], 'renderização e mapa não podem registrar erros');
  assert.match(lureHelp.textContent, /Ao vivo \(aguardando Pokémon: 5 SQM\)/u);
  assert.ok(drawCalls.some(c => c[0] === 'fillText' && c[1] === 'P'), 'deve desenhar marcador P do Pokémon no minimapa');
  assert.ok(drawCalls.some(c => c[0] === 'setLineDash' && c[1][0] === 3 && c[1][1] === 3), 'deve desenhar linha tracejada entre treinador e Pokémon');

  currentSession = {
    ...currentSession,
    telemetry: { ...currentSession.telemetry, ownPokemon: null, creaturesAvailable: false },
  };
  currentRuntime = { ...currentRuntime, pokemonFollow: null };
  walkerTab.refresh();
  assert.match(lureHelp.textContent, /Modo chain \(Blind\)/u);

  const canvas = findByClass(container, 'walker-map-canvas');
  assert.ok(canvas);

  const msgs = fakeWindow.PkaMessages;
  const uiCases = [
    [{ modules: ['walker'], phases: { walker: 'Walker · WP 1/4 · walk' } }, 'Andar'],
    [{ modules: ['walker'], phases: { walker: 'Lure de Acompanhamento: aguardando Pokémon' } }, 'Lurar'],
    [{ modules: ['walker', 'target'], phases: { walker: 'Walker: aguardando combate do Target · WP 1', target: 'Combo em andamento' } }, 'Combo'],
    [{ modules: ['walker', 'target'], phases: { walker: 'Walker: aguardando revive · WP 1', target: 'Target: Revive em andamento' } }, 'Revive'],
    [{ modules: ['walker', 'target'], phases: { walker: 'Walker: aguardando revive · WP 1', target: 'Target: retomando após revive' } }, 'Revive'],
    [{ modules: ['walker', 'target'], phases: { walker: 'Walker: aguardando combate do Target · WP 1', target: 'Posicionando Pokémon no Best Tile' } }, 'Lurar'],
    [{ modules: ['walker', 'target', 'healer'], phases: { walker: 'Walker: aguardando cura · WP 1', target: 'Target: aguardando alvos', healer: 'Healer: curando Pokémon' } }, 'Curar'],
  ];
  for (const [rtState, expectedStep] of uiCases) {
    for (const v of Object.values(rtState.phases)) assert.equal(msgs.message(v), v);
    assert.equal(fakeWindow.PkaUI.status(rtState).step, expectedStep);
  }
});
