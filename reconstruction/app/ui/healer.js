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
      /* Teclas efetivas: manual OU auto-resolvida da Pokebar (clientHotkeys). */
      const healKeyEff = model.effectiveSwapKey?.(session, healer.healPokemonName, healer.healPokemonHotkey) || '';
      const declaredHunter = String(healer.returnPokemonName ?? '').trim();
      const autoHunter = !declaredHunter;
      const activeName = String(model.activeEntry(session?.telemetry)?.name ?? '').trim();
      const hunterName = declaredHunter || activeName;
      const twoDistinct = Boolean(hunterName) && hunterName.toLowerCase() !== String(healer.healPokemonName ?? '').trim().toLowerCase();
      const huntKeyEff = twoDistinct
        ? (model.effectiveSwapKey?.(session, hunterName, healer.returnPokemonHotkey) || '') : '';
      const keysOk = Boolean(reviveKey) && Boolean(healKeyEff)
        && (!twoDistinct || (Boolean(huntKeyEff) && healKeyEff.toLowerCase() !== huntKeyEff.toLowerCase()));
      const needsKeys = ready && session.telemetry?.mode === 'chain'
        && Boolean(healer.healPokemonName?.trim()) && twoDistinct && !keysOk;
      let state = ['wait', 'Aguardando o jogo', 'Entre no personagem para o Healer ligar.'];
      if (healer.healHpPercent <= 0) state = ['off', 'Desligado', 'Defina o HP para ativar a cura.'];
      else if (!healer.healPokemonName?.trim()) state = ['setup', 'Falta configurar', 'Escolha ou digite o Pokémon de cura.'];
      else if (needsKeys) state = ['setup', 'Falta configurar', 'Preencha as teclas de troca (ou use a Pokebar automática) e a tecla de Revive.'];
      else if (paused) state = ['paused', 'Pausado', 'O Healer volta junto com o bot quando você continuar.'];
      else if (automationOn) state = ['on', 'Ligado', runtime.phases?.healer || 'Aguardando a necessidade de cura.'];

      const set = window.PkaUI.set;
      set(view.badge.dataset, 'state', state[0]);
      set(view.badge, 'textContent', state[1]);
      set(view.status, 'textContent', state[2]);
      set(view.hint, 'textContent', names.length
        ? 'Escolha na lista ou percorra os Pokémon detectados com as setas.'
        : 'Você pode digitar os nomes enquanto a lista estiver vazia.');

      /* Roster por slot (para [slot] Nome e resolução da Pokebar). */
      const roster = Array.isArray(session?.telemetry?.roster) ? session.telemetry.roster : [];
      const slotOf = (name) => {
        const wanted = String(name ?? '').trim().toLowerCase();
        const matches = roster.filter(entry => entry && Number.isInteger(entry.slot)
          && entry.slot >= 1 && entry.slot <= 6 && String(entry.name ?? '').trim().toLowerCase() === wanted);
        return matches.length === 1 ? matches[0].slot : null;
      };
      for (const [field, picker] of Object.entries(view.pickers)) {
        const selected = String(healer[field] ?? '').trim();
        const matching = names.find(name => name.toLowerCase() === selected.toLowerCase()) || '';
        const signature = JSON.stringify(names.map(name => [slotOf(name), name]));
        if (picker.signature !== signature) {
          const placeholder = n('option', '', 'Pokémon detectados');
          placeholder.value = '';
          const options = names.map(name => {
            const slot = slotOf(name);
            const option = n('option', '', slot ? `[${slot}] ${name}` : name);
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

      /* Placeholders dinamicos: hunter vazio = Pokemon ativo; teclas = Pokebar. */
      if (view.names.returnPokemonName) {
        set(view.names.returnPokemonName, 'placeholder', 'Vazio = Pokémon ativo na hunt');
      }
      const phForTarget = (targetName) => {
        const resolved = model.resolvedPokebarKey?.(session, targetName);
        return resolved ? `Automático · Slot ${resolved.slot} (tecla ${resolved.key})` : 'Vazio = tecla da Pokebar';
      };
      if (view.hotkeyInputs.healPokemonHotkey) {
        set(view.hotkeyInputs.healPokemonHotkey, 'placeholder', phForTarget(healer.healPokemonName));
      }
      if (view.hotkeyInputs.returnPokemonHotkey) {
        set(view.hotkeyInputs.returnPokemonHotkey, 'placeholder',
          phForTarget(declaredHunter ? healer.returnPokemonName : activeName));
      }

      /* Status compacto da Pokebar: mapeamento detectado. */
      if (view.pokebar) {
        const pokebar = session?.telemetry?.clientHotkeys?.pokebar || {};
        const slotted = roster.filter(entry => entry && Number.isInteger(entry.slot)
          && entry.slot >= 1 && entry.slot <= 6);
        let text;
        if (!session?.telemetry?.clientHotkeys?.available && !slotted.length) text = 'Aguardando dados';
        else if (slotted.length && Object.keys(pokebar).length) {
          text = slotted
            .sort((a, b) => a.slot - b.slot)
            .map(entry => {
              const hp = Number.isFinite(entry.healthPercent)
                ? (entry.healthPercent === 0 ? ' 0% KO' : ` ${entry.healthPercent}%`)
                : '';
              return `[${entry.slot} ${entry.name}${hp}]`;
            }).join(' · ')
            + ' (teclas: ' + Object.entries(pokebar).map(([s, k]) => `${s}:${k}`).join(' ') + ')';
        } else if (Object.keys(pokebar).length) {
          text = 'Teclas da Pokebar: ' + Object.entries(pokebar).map(([s, k]) => `${s}:${k}`).join(' · ');
        } else text = 'Aguardando dados';
        set(view.pokebar, 'textContent', text);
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
      view = { names: {}, pickers: {}, hotkeyInputs: {}, pokebar: null };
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
        if (element) view.hotkeyInputs[hotkey] = element;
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
      const pokebar = section(statusPanel, 'Pokebar');
      view.pokebar = n('p', 'healer-pokebar', 'Aguardando dados');
      pokebar.append(view.pokebar);
      refresh();
    }

    return { render, refresh, hide() { view = null; } };
  },
};
