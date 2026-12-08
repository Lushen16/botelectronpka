'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createConfig } = require('../readable/shared/schema.js');
const walker = require('../reconstruction/app/ui/walker-model.js');
const { createPathPlanner } = require('../reconstruction/pathfinder.cjs');

const pos = (x, y = 102) => ({ x, y, z: 7 });
const fonte = fs.readFileSync(require.resolve('../reconstruction/app/ui/walker.js'), 'utf8');

function painel() {
  const logs = [], desenho = [];
  const ctx = {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    fillText: (text, x, y) => desenho.push({ text, x, y }),
    arc: (x, y) => desenho.push({ arc: true, x, y }),
    stroke() { desenho.push({ contorno: this.strokeStyle }); },
  };
  for (const nome of ['fillRect', 'drawImage', 'setLineDash', 'beginPath', 'moveTo', 'lineTo',
    'strokeRect', 'strokeText', 'fill', 'putImageData']) ctx[nome] = () => {};
  function node(tag, className = '', textContent = '') {
    const filhos = [], acoes = new Map(), atributos = new Map();
    const classes = new Set(className.split(' '));
    return { tag, className, textContent, filhos, atributos, scrollTop: 0, isConnected: true,
      clientWidth: 160, clientHeight: 160, width: 160, height: 160, style: { setProperty() {} },
      classList: {
        add(nome) { classes.add(nome); }, remove(nome) { classes.delete(nome); },
        toggle(nome, add) { if (add) classes.add(nome); else classes.delete(nome); },
        contains(nome) { return classes.has(nome); },
      },
      setAttribute(nome, valor) { atributos.set(nome, String(valor)); },
      querySelector(nome) { return filhos.find(filho => filho.tag === nome); },
      querySelectorAll() { return []; },
      append(...nodes) { filhos.push(...nodes); },
      replaceChildren() { filhos.length = 0; },
      addEventListener(nome, fn) { acoes.set(nome, fn); },
      emit(nome, event = {}) { return acoes.get(nome)?.(event); },
      focus() {}, setPointerCapture() {}, getContext: () => ctx,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 160, height: 160 }),
    };
  }
  const flags = ({ x, y }) => x === 104 ? 3 : x >= 100 && x < 120 && y >= 100 && y < 120 ? 1 : 5;
  const map = { tile: p => ({ flags: flags(p), seen: true, walkable: walker.canStand(flags(p)) }) };
  const planner = createPathPlanner({ getMap: () => map });
  const config = createConfig();
  config.walker.waypoints = [102, 106].map(x => ({ action: 'walk', pos: pos(x), param: '' }));
  let atual = pos(104);
  const raiz = node('main');
  const window = {
    PkaWalker: { ...walker, viewport: () => ({ x: 100, y: 100, z: 7, width: 20, height: 20 }) },
    PkaUI: {
      set: (elem, nome, valor) => { elem[nome] = valor; },
      attribute: (elem, nome, valor) => elem.setAttribute(nome, valor),
      cycleElement: () => node('div'), drawCycle() {}, icon: () => node('svg'),
    },
    PkaGuildDailyUI: { create: () => ({ refresh() {}, render() {} }) },
  };
  vm.runInNewContext(fonte, { window, document: {
    createElement: node, createTextNode: text => node('#text', '', text),
  }, ImageData: class {},
    ResizeObserver: class { observe() {} disconnect() {} } });
  window.PkaWalkerUI.create({
    node, getConfig: () => config, getRuntime: () => ({ paused: true, modules: [] }),
    getSession: () => ({ online: true, stale: false, telemetry: {
      source: 'chain', nativeVerified: true, position: atual,
    } }),
    changed() {}, log(texto) { logs.push(texto); },
    api: {
      async mapInfo() { return { filename: 'teste.otmm', first: atual }; },
      async mapRegion(req) {
        if (req.routeCheck) {
          const { points = [], legs = [] } = req.routeCheck;
          return { flags: points.map(flags), connections: legs.map(([a, b]) => planner.connectivity(a, b)) };
        }
        return { ...req, pixels: new Uint8ClampedArray(1600),
          flags: Uint8Array.from({ length: 400 }, (_, i) => flags({ x: 100 + i % 20, y: 100 + Math.floor(i / 20) })) };
      },
    },
  }).render(raiz);
  const localizar = (criterio, elemento = raiz) => criterio(elemento) ? elemento
    : elemento.filhos.map(filho => localizar(criterio, filho)).find(Boolean);
  const canvas = localizar(elem => elem.className === 'walker-map-canvas');
  const pointer = x => ({ button: 0, pointerId: 1, clientX: (x - 100 + 0.5) * 8, clientY: 20 });
  return { config, logs, desenho, localizar, canvas, pointer, mudarPos: x => { atual = pos(x); } };
}

test('minimapa barra inclusão Stair em parede e mantém o marcador na última posição válida durante o arraste', async () => {
  const ui = painel();
  await new Promise(setImmediate);
  assert.equal(ui.localizar(elem => elem.className === 'minimap-route-warning').hidden, false);
  assert.ok(ui.desenho.some(item => item.contorno === '#f87171'));
  const stair = ui.localizar(elem => elem.atributos.get('aria-label') === 'Adicionar Stair pelo mapa');
  stair.emit('click');
  ui.canvas.emit('pointermove', ui.pointer(104));
  assert.ok(ui.desenho.some(item => item.text === '×' && item.x === 36));
  ui.canvas.emit('pointerdown', ui.pointer(104));
  ui.canvas.emit('pointerup', ui.pointer(104));
  assert.equal(ui.config.walker.waypoints.length, 2);
  stair.emit('click');
  ui.canvas.emit('pointerdown', ui.pointer(102));
  ui.canvas.emit('pointermove', ui.pointer(103));
  ui.desenho.length = 0;
  ui.canvas.emit('pointermove', ui.pointer(104));
  assert.ok(ui.desenho.some(item => item.arc && item.x === 28));
  assert.ok(!ui.desenho.some(item => item.arc && item.x === 36));
  ui.canvas.emit('pointerup', ui.pointer(104));
  assert.deepEqual(ui.config.walker.waypoints[0].pos, pos(102));
});

test('Minha posição rejeita tile bloqueada e aceita a passagem aberta', async () => {
  const ui = painel();
  await new Promise(setImmediate);
  ui.canvas.emit('pointerdown', ui.pointer(102));
  ui.canvas.emit('pointerup', ui.pointer(102));
  const botao = ui.localizar(elem => elem.textContent === 'Minha posição');
  await botao.emit('click');
  assert.deepEqual(ui.config.walker.waypoints[0].pos, pos(102));
  assert.match(ui.logs.at(-1), /bloqueado/iu);
  ui.mudarPos(103);
  await botao.emit('click');
  assert.deepEqual(ui.config.walker.waypoints[0].pos, pos(103));
});

test('opções da rota mantêm seta contínua integrada sem botão extra na interface', async () => {
  const ui = painel();
  await new Promise(setImmediate);
  const botao = ui.localizar(elem => typeof elem.textContent === 'string' && elem.textContent.includes('Seta contínua'));
  assert.equal(botao, undefined);
});

test('minimapa segue posição projetada em tempo real e recarrega quando o OTMM muda no disco', async () => {
  const regions = [];
  let tempo = 0;
  let mtime = 100;
  let runtime = { paused: false, modules: ['walker'], walker: { projectedPosition: pos(103) } };
  const atual = pos(103);
  const config = createConfig();
  config.walker.waypoints = [102, 110].map(x => ({ action: 'walk', pos: pos(x), param: '' }));
  const node = (tag, className = '', textContent = '') => {
    const filhos = [], acoes = new Map(), atributos = new Map();
    const classes = new Set(className.split(' '));
    return { tag, className, textContent, filhos, atributos, scrollTop: 0, isConnected: true,
      clientWidth: 160, clientHeight: 160, width: 160, height: 160, style: { setProperty() {} },
      classList: {
        add(nome) { classes.add(nome); }, remove(nome) { classes.delete(nome); },
        toggle(nome, add) { if (add) classes.add(nome); else classes.delete(nome); },
        contains(nome) { return classes.has(nome); },
      },
      setAttribute(nome, valor) { atributos.set(nome, String(valor)); },
      querySelector(nome) { return filhos.find(filho => filho.tag === nome); },
      querySelectorAll() { return []; },
      append(...nodes) { filhos.push(...nodes); },
      replaceChildren() { filhos.length = 0; },
      addEventListener(nome, fn) { acoes.set(nome, fn); },
      emit(nome, event = {}) { return acoes.get(nome)?.(event); },
      focus() {}, setPointerCapture() {},
      getContext: () => new Proxy({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }) }, {
        get(target, prop) { return prop in target ? target[prop] : () => {}; },
      }),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 160, height: 160 }),
    };
  };
  const raiz = node('main');
  const window = {
    PkaWalker: { ...walker, viewport: center => ({ x: center.x - 10, y: center.y - 10, z: center.z, width: 20, height: 20 }) },
    PkaUI: { set: (elem, nome, valor) => { elem[nome] = valor; }, attribute: (elem, nome, valor) => elem.setAttribute(nome, valor),
      icon: () => node('svg'),
      cycleElement: () => node('div'), drawCycle() {} },
    PkaGuildDailyUI: { create: () => ({ refresh() {}, render() {} }) },
  };
  vm.runInNewContext(fonte, { window, performance: { now: () => tempo },
    document: { createElement: node, createTextNode: text => node('#text', '', text) },
    ImageData: class {}, ResizeObserver: class { observe() {} disconnect() {} } });
  const ui = window.PkaWalkerUI.create({
    node, getConfig: () => config, getRuntime: () => runtime,
    getSession: () => ({ online: true, stale: false, telemetry: { source: 'chain', nativeVerified: true, position: atual } }),
    changed() {}, log() {},
    api: {
      async mapInfo() { return { filename: 'minimap854.otmm', first: atual, mtime }; },
      async mapRegion(req) {
        if (req.routeCheck) return { flags: req.routeCheck.points.map(() => 1), connections: [] };
        regions.push({ x: req.x, y: req.y, mtime });
        return { ...req, mtime, pixels: new Uint8ClampedArray(1600), flags: new Uint8ClampedArray(400).fill(1) };
      },
    },
  });
  ui.render(raiz);
  await new Promise(setImmediate);
  const coords = (function achar(elem) {
    return elem.className === 'minimap-coords' ? elem : elem.filhos.map(achar).find(Boolean);
  })(raiz);
  assert.equal(regions.length, 1);

  tempo = 500;
  runtime = { paused: false, modules: ['walker'], walker: { projectedPosition: pos(107) } };
  ui.update();
  await new Promise(setImmediate);
  assert.equal(coords.textContent, '107, 102, 7');
  assert.equal(regions.at(-1).x, 97);

  mtime = 200;
  tempo = 3000;
  ui.update();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(regions.at(-1).mtime, 200);
});

test('aviso de trecho bloqueado fica sobreposto em minimap-body e não some no meio da checagem ao clicar no mapa', async () => {
  const ui = painel();
  await new Promise(setImmediate);
  const body = ui.localizar(elem => elem.className === 'minimap-body');
  const warning = ui.localizar(elem => elem.className === 'minimap-route-warning');
  assert.ok(body.filhos.includes(warning), 'routeWarning deve ficar dentro de minimap-body para não causar reflow');
  assert.equal(warning.hidden, false);

  const walkBtn = ui.localizar(elem => elem.atributos.get('aria-label') === 'Adicionar Walk pelo mapa');
  walkBtn.emit('click');
  ui.canvas.emit('pointermove', ui.pointer(106));
  ui.canvas.emit('pointerdown', ui.pointer(106));
  ui.canvas.emit('pointerup', ui.pointer(106));
  assert.equal(warning.hidden, false);
  await new Promise(setImmediate);
  assert.equal(warning.hidden, false);
});
