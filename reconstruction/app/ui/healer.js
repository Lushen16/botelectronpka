'use strict';

window.PkaHealerUI = {
  create(editor) {
    const { n, button, section, row, input, tip } = window.PkaUI.create(editor);
    const model = window.PkaHealerModel;
    const config = () => editor.getConfig().healer;
    let view = null;

    function choose(field, value) {
      if (!value) return;
      config()[field] = value;
      view.names[field].value = value;
      editor.changed();
      refresh();
    }

    function refresh() {
      if (!view) return;
      const session = editor.getSession();
      const ready = model.sessionReady(session);
      const names = model.detectedNames(session);
      const healer = config();
      const runtime = editor.getRuntime();
      const automationOn = runtime.modules.includes('healer');
      const paused = editor.isAutoPaused?.() || (runtime.paused && runtime.modules.length > 0);
      const reviveKey = editor.getConfig().target?.autoRevive?.hotkey;
      const needsKeys = ready && session.telemetry?.mode === 'chain' && healer.returnPokemonName?.trim()
        && !(healer.healPokemonHotkey?.trim() && healer.returnPokemonHotkey?.trim() && reviveKey?.trim());
      let state = ['wait', 'Aguardando o jogo', 'Entre no personagem para o Healer ligar.'];
      if (healer.healHpPercent <= 0) state = ['off', 'Desligado', 'Defina o HP para ativar a cura.'];
      else if (!healer.healPokemonName?.trim()) state = ['setup', 'Falta configurar', 'Escolha ou digite o Pokémon de cura.'];
      else if (needsKeys) state = ['setup', 'Falta configurar', 'Preencha as duas teclas de troca e a tecla de Revive.'];
      else if (paused) state = ['paused', 'Pausado', 'O Healer volta junto com o bot quando você continuar.'];
      else if (automationOn) state = ['on', 'Ligado', runtime.phases?.healer || 'Aguardando a necessidade de cura.'];

      const set = window.PkaUI.set;
      set(view.badge.dataset, 'state', state[0]);
      set(view.badge, 'textContent', state[1]);
      set(view.status, 'textContent', state[2]);
      set(view.hint, 'textContent', names.length
        ? 'Escolha na lista ou percorra os Pokémon detectados com as setas.'
        : 'Você pode digitar os nomes enquanto a lista estiver vazia.');

      for (const [field, picker] of Object.entries(view.pickers)) {
        const selected = String(healer[field] ?? '').trim();
        const matching = names.find(name => name.toLowerCase() === selected.toLowerCase()) || '';
        const signature = JSON.stringify(names);
        if (picker.signature !== signature) {
          const placeholder = n('option', '', 'Pokémon detectados');
          placeholder.value = '';
          const options = names.map(name => {
            const option = n('option', '', name);
            option.value = name;
            return option;
          });
          picker.list.replaceChildren(placeholder, ...options);
          picker.signature = signature;
        }
        set(picker.list, 'value', matching);
        set(picker.list, 'disabled', names.length === 0);
        for (const arrow of picker.arrows) set(arrow, 'disabled', names.length === 0);
      }

      const hp = session?.telemetry?.healthPercent ?? session?.healthPercent;
      set(view.hp, 'textContent', ready && Number.isFinite(hp) ? `${hp}%` : '—');
      set(view.hpBar, 'value', ready && Number.isFinite(hp) ? hp : 0);
      const pokemon = ready ? model.activeEntry(session.telemetry) : null;
      set(view.active, 'textContent', pokemon
        ? pokemon.name + (Number.isFinite(pokemon.healthPercent) ? ` · ${pokemon.healthPercent}%` : '')
        : 'Aguardando Pokémon');
    }

    function render(container) {
      view = { names: {}, pickers: {} };
      const workspace = n('div', 'bot-workspace healer-workspace');
      const panel = n('section', 'bot-editor');
      const statusPanel = n('aside', 'bot-aside healer-status');
      workspace.append(panel, statusPanel);
      container.append(workspace);

      const fields = section(panel, 'Healer', 'Cura segura do treinador');
      const healing = row(fields);
      const healer = config();
      for (const [key, label, min, max, fallback] of [
        ['healHpPercent', 'Curar abaixo de (HP%)', 0, 100, 0],
        ['healMoveSlot', 'Skill de cura (m)', 1, 100, 1],
        ['healResetSlot', 'Slot de reset', 0, 50, 1],
        ['healResolveMs', 'Espera da skill de cura (ms)', 1000, 15000, 3000],
      ]) {
        const control = input(healing, label, healer, key, {
          type: 'number', min, max, change: () => { editor.changed(); refresh(); },
        });
        const element = control.matches('input') ? control : control.querySelector('input');
        if (element && healer[key] == null) element.value = String(fallback);
      }

      for (const [field, label, hotkey] of [
        ['healPokemonName', 'Pokémon de cura', 'healPokemonHotkey'],
        ['returnPokemonName', 'Pokémon de caça', 'returnPokemonHotkey'],
      ]) {
        const picker = n('div', 'healer-picker');
        const id = 'healer-' + field;
        const caption = n('label', '', label);
        caption.htmlFor = id;
        const controls = n('div', 'healer-picker-controls');
        const name = n('input');
        name.type = 'text';
        name.id = id;
        name.value = String(healer[field] ?? '');
        name.addEventListener('input', () => { healer[field] = name.value; editor.changed(); refresh(); });
        controls.append(name);
        view.names[field] = name;

        const list = n('select');
        list.setAttribute('aria-label', label + ' detectado');
        list.addEventListener('change', () => choose(field, list.value));
        const arrows = [];
        for (const [step, icon, action] of [[-1, 'arrow-w', 'anterior'], [1, 'arrow-e', 'próximo']]) {
          const arrow = button(controls, '', () => choose(field, model.cycleNames(model.detectedNames(editor.getSession()), name.value, step)), 'healer-cycle');
          arrow.append(window.PkaUI.icon('arrow', icon));
          arrow.setAttribute('aria-label', label + ' ' + action);
          arrows.push(arrow);
        }
        view.pickers[field] = { list, arrows, signature: null };
        picker.append(caption, controls, list);
        fields.append(picker);
        const switchField = input(row(fields), 'Tecla de troca · ' + label, healer, hotkey, { change: () => { editor.changed(); refresh(); } });
        const element = switchField.matches('input') ? switchField : switchField.querySelector('input');
        if (element && healer[hotkey] == null) element.value = '';
        tip(switchField, 'No modo chain, use a tecla da action bar que invoca este Pokémon.');
      }
      view.hint = n('p', 'hint');
      fields.append(view.hint);

      const pause = section(panel, 'Pausa');
      const pauseRow = row(pause);
      pauseRow.classList.add('healer-pause');
      tip(input(pauseRow, 'Tecla de pausa', editor.getConfig().tools, 'pauseHotkey'), 'Pausa ou retoma todos os módulos.');

      const state = section(statusPanel, 'Estado da cura');
      view.badge = n('strong', 'healer-badge', '—');
      view.status = n('p', 'healer-state-text');
      state.append(view.badge, view.status);
      const hp = section(statusPanel, 'Seu HP');
      view.hp = n('strong', 'healer-hp', '—');
      view.hpBar = n('progress');
      view.hpBar.max = 100;
      view.hpBar.setAttribute('aria-label', 'HP do jogador');
      hp.append(view.hp, view.hpBar);
      const pokemon = section(statusPanel, 'Pokémon em uso');
      view.active = n('p', 'healer-active');
      pokemon.append(view.active);
      refresh();
    }

    return { render, refresh, hide() { view = null; } };
  },
};
