const assert = require('node:assert/strict');
const { SettingsStore } = require('../settings.cjs');

async function runSmoke(window, store, showStatus) {
  assert.equal(window.isMenuBarVisible(), false);
  const evaluate = expression => window.webContents.executeJavaScript(expression);
  const waitFor = async expression => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await evaluate(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw Error('Smoke condition timed out: ' + expression);
  };
  const tabs = [];
  const tabCount = await evaluate('document.querySelectorAll("#tabs button").length');
  assert.equal(tabCount, 7);
  for (let index = 0; index < tabCount; index++) {
    tabs.push(await evaluate('(() => {const button=document.querySelectorAll("#tabs button")[' + index + '];button.click();return {name:button.textContent,fields:document.querySelectorAll("#settings input,#settings select,#settings textarea").length,text:document.querySelector("#settings").textContent.length};})()'));
  }
  assert.deepEqual(tabs.map(tab => tab.name), ['Combate', 'CaveBot', 'Healer', 'Captura', 'Alertas', 'Hoenn', 'Ferramentas']);
  assert(tabs.every(tab => tab.text > 0));
  const shell = await evaluate(`(() => {
    const toolbar = document.querySelector('#hunt-controls');
    const clickTab = key => document.querySelector('#tabs [data-tab="' + key + '"]').click();
    const hasCycle = () => toolbar.querySelector('.cycle-title')?.textContent === 'Ciclo';
    const svgTabs = [...document.querySelectorAll('#tabs button')].filter(button => {
      const href = button.querySelector('svg[aria-hidden="true"] use')?.getAttribute('href');
      return href && document.querySelector(href)?.tagName === 'symbol';
    }).length;
    clickTab('target');
    const combat = !toolbar.hidden && hasCycle() && !!toolbar.querySelector('#target-run');
    clickTab('walker');
    const walker = !toolbar.hidden && hasCycle() && !!toolbar.querySelector('.walker-start')
      && !!toolbar.querySelector('.walker-stop') && !document.getElementById('target-run');
    clickTab('tools');
    const state = document.getElementById('hunt-status');
    const barBounds = state.closest('.workspace-tools').getBoundingClientRect();
    const stateBounds = state.getBoundingClientRect();
    const header = document.querySelector('.window-bar');
    const tabs = document.getElementById('tabs');
    const overlay = navigator.windowControlsOverlay;
    const titlebar = overlay?.getTitlebarAreaRect();
    const statusBounds = document.getElementById('menu-status').getBoundingClientRect();
    return { svgTabs, combat, walker, hiddenOnTools: toolbar.hidden,
      branded: document.title.startsWith('LitBot') && document.querySelector('.brand').textContent.trim() === 'LitBot',
      uniformHeader: getComputedStyle(header).backgroundColor === getComputedStyle(tabs).backgroundColor,
      iconColors: new Set([...tabs.querySelectorAll('.icon')].map(icon => getComputedStyle(icon).color)).size,
      controlsOverlay: overlay?.visible === true && statusBounds.right < titlebar.right && window.innerWidth > titlebar.right,
      idleStatusCentered: state.dataset.state === 'idle' && state.textContent === 'Parado'
        && Math.abs(barBounds.left + barBounds.width / 2 - stateBounds.left - stateBounds.width / 2) < 2,
      generalControls: !document.querySelector('#pause-all, #performance-mode')
        && document.getElementById('reload-app').getBoundingClientRect().height >= 30 };
  })()`);
  assert.deepEqual(shell, {
    svgTabs: 7, combat: true, walker: true, hiddenOnTools: true, branded: true,
    uniformHeader: true, iconColors: 7, controlsOverlay: process.platform === 'win32',
    idleStatusCentered: true, generalControls: true,
  });
  await evaluate('document.getElementById("profile-name").value="Smoke Integration";document.getElementById("profile-create").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));true');
  await waitFor('document.getElementById("profile-current").textContent==="Smoke Integration"');
  await evaluate('document.querySelector("#tabs [data-tab=target]").click();true');
  assert.equal(await evaluate(`(() => {
    const field = document.querySelector('[data-setting-path="target.ignoredCreaturesText"]');
    const update = document.getElementById('reload-app');
    field.value = 'smoke-persistence';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    update.click();
    return update.disabled && update.textContent === 'Salvando…';
  })()`), true);
  await waitFor('document.getElementById("save-state").textContent==="Salvo" && !document.getElementById("reload-app").disabled');
  const reloaded = new SettingsStore(store.directory);
  await reloaded.load();
  assert.equal(reloaded.snapshot().activeProfile, 'Smoke Integration');
  assert.equal(reloaded.current().target.ignoredCreaturesText, 'smoke-persistence');
  await window.webContents.reload();
  await waitFor('document.getElementById("profile-current")?.textContent==="Smoke Integration" && !!window.pka');
  assert.equal(await evaluate('(async()=>{const state=await window.pka.bootstrap();return state.settings.profiles.find(profile=>profile.name==="Smoke Integration").config.target.ignoredCreaturesText;})()'), 'smoke-persistence');
  await evaluate('window.pka.select("Default").then(()=>true)');
  await waitFor('document.getElementById("profile-current").textContent==="Default"');
  await evaluate('window.pka.remove("Smoke Integration").then(()=>true)');
  await evaluate('document.querySelector("#tabs button").click();true');
  showStatus();
  return { tabs, shell, profileCreation: true, autosave: true, diskPersistence: true, rendererReload: true, profileSelectAndRemove: true };
}

module.exports = { runSmoke };
