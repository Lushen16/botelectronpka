"use strict";

window.PkaLootingUI = {
  create(e) {
    const o = window.PkaUI.create(e);
    const { n, button, section, row, input, toggle, tip } = o;

    let view = null;
    let picking = null;
    let lastLookKey = null;
    let editIndex = -1;
    let pickTimer = null;
    let draft = { name: "", corpseId: 0, ballId: 0, fallbackBallId: 0 };
    let readerPrefs = { showFloor: false, onlyNew: false };
    let groundState = { sessionKey: null, seq: null, center: null, radius: 0, tileIds: new Map(), recentNewKeys: new Set() };

    const g = () => e.getConfig().looting;
    const f = () => e.getSession();
    const entriesOf = () => (Array.isArray(g().captureEntries) ? g().captureEntries : []);
    const activeEntry = () => (editIndex < 0 ? draft : entriesOf()[editIndex] || draft);

    const k = {
      corpseId: "corpo",
      ballId: "ball principal",
      fallbackBallId: "ball reserva",
    };

    const nameOf = (item) =>
      item?.kind === "item"
        ? (entriesOf().find((rowEntry) => rowEntry.corpseId === item.id)?.name || "").trim()
        : "";

    const canNativePick = () => {
      const s = f();
      return Boolean(
        s?.online &&
        !s.stale &&
        s.ageMs <= 1000 &&
        s.telemetry?.nativeVerified &&
        s.telemetry.captureVersion === 1 &&
        s.telemetry.itemInspectorAvailable
      );
    };

    const canStartCapture = (session) => Boolean(
      session &&
      session.online &&
      !session.stale &&
      g().captureEnabled &&
      (session.telemetry?.itemsAvailable === true ||
        (session.telemetry?.captureVersion === 1 && session.telemetry?.itemInspectorAvailable === true))
    );

    function resolveBallPreview(ballId, session, lootingCfg) {
      const id = Number(ballId);
      const globalKey = typeof lootingCfg?.ballKey === "string" ? lootingCfg.ballKey.trim() : "";
      if (!Number.isInteger(id) || id <= 0) {
        if (globalKey) return { text: `Tecla global: ${globalKey.toUpperCase()}`, tone: "ok", short: globalKey.toUpperCase() };
        return { text: "Sem ID definido", tone: "muted", short: "" };
      }
      const hk = session?.telemetry?.clientHotkeys;
      const barItems = hk?.available === true && Array.isArray(hk.actionBarItems) ? hk.actionBarItems : [];
      if (barItems.length > 0) {
        const matches = barItems.filter((item) => item && Number(item.itemId) === id);
        if (matches.length > 0) {
          const keyed = matches.filter((m) => typeof m.key === "string" && m.key.trim() !== "");
          if (!keyed.length) {
            return {
              text: `Slot ${matches[0].slot} sem tecla`,
              tone: "warn",
              short: "sem tecla",
            };
          }
          const distinctKeys = [...new Set(keyed.map((m) => m.key.trim().toLowerCase()))];
          if (distinctKeys.length > 1) {
            return {
              text: `Ambíguo: slots ${keyed.map((m) => m.slot).join(", ")}`,
              tone: "warn",
              short: "ambíguo",
            };
          }
          const upper = distinctKeys[0].toUpperCase();
          return {
            text: `Tecla ${upper} (Slot ${keyed[0].slot})`,
            tone: "ok",
            short: upper,
          };
        }
        if (globalKey) {
          return {
            text: `Fora da barra · usa ${globalKey.toUpperCase()}`,
            tone: "ok",
            short: globalKey.toUpperCase(),
          };
        }
        return { text: "Fora da Action Bar", tone: "warn", short: "sem tecla" };
      }
      if (globalKey) return { text: `Tecla manual: ${globalKey.toUpperCase()}`, tone: "ok", short: globalKey.toUpperCase() };
      return { text: hk?.available ? "Fora da Action Bar" : "Action Bar não lida", tone: "muted", short: "" };
    }

    function updateGroundDiff(session) {
      const tel = session?.telemetry;
      if (
        !session?.online ||
        session.stale ||
        tel?.itemsAvailable !== true ||
        !tel.position ||
        !Number.isInteger(tel.position.x) ||
        !Number.isInteger(tel.position.y) ||
        !Number.isInteger(tel.position.z) ||
        !Number.isInteger(tel.seq)
      ) {
        return;
      }

      const pos = tel.position;
      const sessionKey = `${session.pid}:${tel.playerId ?? ""}:${pos.z}`;
      const configuredMax = Math.max(1, Number(g().maxCaptureDist) || 3);
      const radius = Number.isInteger(tel.itemsRadius)
        ? tel.itemsRadius
        : Math.max(2, Math.min(7, Math.floor(configuredMax)));

      if (groundState.sessionKey === sessionKey && groundState.seq === tel.seq) {
        return;
      }

      const nextTileIds = new Map();
      const nextNewKeys = new Set();
      const hasPrev = groundState.sessionKey === sessionKey && Number.isInteger(groundState.seq) && tel.seq > groundState.seq && groundState.center;

      for (const item of Array.isArray(tel.items) ? tel.items : []) {
        if (!item || !item.pos || item.pos.z !== pos.z) continue;
        const tk = `${item.pos.x},${item.pos.y},${item.pos.z}`;
        let setForTile = nextTileIds.get(tk);
        if (!setForTile) {
          setForTile = new Set();
          nextTileIds.set(tk, setForTile);
        }
        setForTile.add(item.id);
        if (hasPrev) {
          const inPrevWindow =
            Math.max(
              Math.abs(item.pos.x - groundState.center.x),
              Math.abs(item.pos.y - groundState.center.y)
            ) <= groundState.radius;
          if (inPrevWindow && !groundState.tileIds.get(tk)?.has(item.id)) {
            nextNewKeys.add(`${item.id}:${tk}`);
          }
        }
      }

      groundState = {
        sessionKey,
        seq: tel.seq,
        center: { x: pos.x, y: pos.y, z: pos.z },
        radius,
        tileIds: nextTileIds,
        recentNewKeys: nextNewKeys,
      };
    }

    function summarizeGroundItems(session) {
      const tel = session?.telemetry;
      if (!session || !session.online || tel?.itemsAvailable !== true || !tel.position) {
        return [];
      }
      const pos = tel.position;
      const entryByCorpse = new Map(entriesOf().map((rowEntry) => [rowEntry.corpseId, rowEntry]));
      const grouped = new Map();

      for (const item of Array.isArray(tel.items) ? tel.items : []) {
        if (!item || !item.pos || item.pos.z !== pos.z) continue;
        const stack = Number.isInteger(item.stack) ? item.stack : 0;
        if (!readerPrefs.showFloor && stack <= 0) continue;

        const dist = Math.max(Math.abs(item.pos.x - pos.x), Math.abs(item.pos.y - pos.y));
        const tk = `${item.pos.x},${item.pos.y},${item.pos.z}`;
        const isInstanceNew = groundState.recentNewKeys.has(`${item.id}:${tk}`);
        const prev = grouped.get(item.id);
        if (!prev) {
          grouped.set(item.id, {
            id: item.id,
            minDist: dist,
            nearestPos: { x: item.pos.x, y: item.pos.y, z: item.pos.z },
            topStack: stack,
            count: 1,
            isNew: isInstanceNew,
            configured: entryByCorpse.get(item.id) || null,
          });
        } else {
          prev.count += 1;
          if (isInstanceNew) prev.isNew = true;
          if (stack > prev.topStack) prev.topStack = stack;
          if (dist < prev.minDist || (dist === prev.minDist && stack > prev.topStack)) {
            prev.minDist = dist;
            prev.nearestPos = { x: item.pos.x, y: item.pos.y, z: item.pos.z };
          }
        }
      }

      let rows = [...grouped.values()];
      if (readerPrefs.onlyNew) {
        rows = rows.filter((item) => item.isNew);
      }
      rows.sort((a, b) =>
        Number(b.isNew) - Number(a.isNew) ||
        a.minDist - b.minDist ||
        b.topStack - a.topStack ||
        a.id - b.id
      );
      return rows;
    }

    function copyItemId(id) {
      const value = String(id);
      if (e.api?.copyText) {
        e.api.copyText(value)
          .then(() => e.log(`ID ${value} copiado.`))
          .catch((err) => e.log(err.message, "error"));
        return;
      }
      e.log(`ID ${value}.`);
    }

    function selectGroundCorpse(id) {
      const existing = entriesOf().findIndex((rowEntry) => rowEntry.corpseId === id);
      if (existing >= 0) {
        editIndex = existing;
      } else {
        editIndex = -1;
        draft.corpseId = id;
      }
      y();
    }

    function applyActionBarBall(fieldKey, itemId) {
      const targetEntry = activeEntry();
      targetEntry[fieldKey] = itemId;
      if (editIndex >= 0) e.changed();
      y();
    }

    function renderGroundPanel(session) {
      if (!view?.groundList || !view?.groundStatus) return;
      const set = window.PkaUI.set;
      const tel = session?.telemetry;
      const lootingCfg = g();
      const maxDist = Math.max(1, Number(lootingCfg.maxCaptureDist) || 3);

      let statusText = "Conecte uma sessão do jogo para ler corpos e itens no chão.";
      let statusTone = "muted";
      if (session && session.online) {
        if (session.stale) {
          statusText = "Amostra expirada — aguardando próxima leitura.";
          statusTone = "warn";
        } else if (tel?.itemsAvailable !== true) {
          statusText = "Leitura de chão indisponível nesta sessão.";
          statusTone = "warn";
        } else {
          const observedRadius = Number.isInteger(tel.itemsRadius)
            ? tel.itemsRadius
            : (groundState.radius || Math.max(2, Math.min(7, Math.floor(maxDist))));
          statusText = maxDist > observedRadius
            ? `Lendo chão · raio ${observedRadius} SQM (alcance configurado: ${maxDist}, teto do leitor: ${observedRadius})`
            : `Lendo chão · raio ${observedRadius} SQM`;
          statusTone = "ok";
        }
      }
      set(view.groundStatus, "textContent", statusText);
      view.groundStatus.className = `capture-reader-status is-${statusTone}`;

      const rows = session && !session.stale ? summarizeGroundItems(session) : [];
      const signature = JSON.stringify({
        statusTone,
        statusText,
        rows: rows.map((r) => [r.id, r.minDist, r.nearestPos.x, r.nearestPos.y, r.topStack, r.count, r.isNew, r.configured?.name || ""]),
      });
      if (view.groundSignature === signature) return;
      view.groundSignature = signature;

      if (!rows.length) {
        const emptyMsg = !session?.online
          ? "Sem sessão conectada."
          : session.stale
            ? "Aguardando atualização do cliente."
            : tel?.itemsAvailable !== true
              ? "Ative uma sessão compatível (chain) para ler os tiles ao redor."
              : readerPrefs.onlyNew
                ? "Nenhum item recém-observado nesta amostra."
                : "Nenhum item visível no raio atual (tente marcar “Mostrar piso (stack 0)”).";
        view.groundList.replaceChildren(n("p", "empty-list", emptyMsg));
        return;
      }

      const nodes = [];
      for (const item of rows) {
        const card = n("div", "capture-reader-row" + (item.isNew ? " is-new" : ""));
        const main = n("div", "capture-reader-main");
        const top = n("div", "capture-reader-top");
        top.append(n("span", "capture-reader-id", `#${item.id}`));
        if (item.isNew) top.append(n("span", "capture-badge is-new", "Novo"));
        if (item.configured) {
          const cfgLabel = (item.configured.name || "").trim();
          top.append(n("span", "capture-badge is-ok", cfgLabel ? `Config: ${cfgLabel}` : "Configurado"));
        }
        main.append(top);
        main.append(
          n(
            "div",
            "capture-reader-meta",
            `${item.minDist} SQM · (${item.nearestPos.x}, ${item.nearestPos.y}) · stack ${item.topStack}${item.count > 1 ? ` · ×${item.count}` : ""}`
          )
        );
        const actions = n("div", "capture-reader-actions");
        button(actions, "Usar corpo", () => selectGroundCorpse(item.id), "primary");
        button(actions, "Copiar", () => copyItemId(item.id));
        card.append(main, actions);
        nodes.push(card);
      }
      view.groundList.replaceChildren(...nodes);
    }

    function renderActionBarPanel(session) {
      if (!view?.barList || !view?.barStatus) return;
      const set = window.PkaUI.set;
      const hk = session?.telemetry?.clientHotkeys;
      const items = hk?.available === true && Array.isArray(hk.actionBarItems) ? hk.actionBarItems : [];
      const byId = hk?.actionBarByItemId && typeof hk.actionBarByItemId === "object" ? hk.actionBarByItemId : {};

      let statusText = "Action Bar não lida — entre no jogo ou confira config.otml.";
      let statusTone = "muted";
      if (hk?.available === true) {
        statusText = items.length
          ? `${items.length} ${items.length === 1 ? "item" : "itens"} na Action Bar (Perfil ${hk.profileIndex || 1})`
          : "Nenhum item com itemId encontrado em actionBarSettings do config.otml.";
        statusTone = items.length ? "ok" : "warn";
      }
      set(view.barStatus, "textContent", statusText);
      view.barStatus.className = `capture-reader-status is-${statusTone}`;

      const signature = JSON.stringify({ statusTone, statusText, items, byId });
      if (view.barSignature === signature) return;
      view.barSignature = signature;

      if (!items.length) {
        view.barList.replaceChildren(
          n("p", "empty-list", "Coloque suas Pokébolas na Action Bar do jogo e configure uma tecla nela.")
        );
        return;
      }

      const nodes = [];
      for (const item of items) {
        const dupSlots = Array.isArray(byId[String(item.itemId)]) ? byId[String(item.itemId)] : [item.slot];
        const isDup = dupSlots.length > 1;
        const rowEl = n("div", "capture-reader-row");
        const main = n("div", "capture-reader-main");
        const top = n("div", "capture-reader-top");
        top.append(n("span", "capture-badge", `Slot ${item.slot}`));
        top.append(n("span", "capture-reader-id", `#${item.itemId}`));
        if (item.hasKey && item.key) {
          top.append(n("span", "capture-badge is-ok", `Tecla ${String(item.key).toUpperCase()}`));
        } else {
          top.append(n("span", "capture-badge is-warn", "Sem tecla"));
        }
        if (isDup) {
          top.append(n("span", "capture-badge is-warn", `Slots ${dupSlots.join(", ")}`));
        }
        main.append(top);
        const metaParts = [];
        if (Number.isInteger(item.action)) metaParts.push(`action ${item.action}`);
        if (Number.isInteger(item.type)) metaParts.push(`type ${item.type}`);
        if (metaParts.length) {
          main.append(n("div", "capture-reader-meta", metaParts.join(" · ")));
        }
        const actions = n("div", "capture-reader-actions");
        button(actions, "Principal", () => applyActionBarBall("ballId", item.itemId), "primary");
        button(actions, "Reserva", () => applyActionBarBall("fallbackBallId", item.itemId));
        button(actions, "Copiar", () => copyItemId(item.itemId));
        rowEl.append(main, actions);
        nodes.push(rowEl);
      }
      view.barList.replaceChildren(...nodes);
    }

    function updateBallPreviews(session) {
      if (!view?.ballPreview) return;
      const entry = activeEntry();
      const cfg = g();
      const mainPrev = resolveBallPreview(entry.ballId, session, cfg);
      const fbPrev = entry.fallbackBallId
        ? resolveBallPreview(entry.fallbackBallId, session, cfg)
        : null;

      view.ballMainChip.className = `capture-ball-chip is-${mainPrev.tone}`;
      window.PkaUI.set(view.ballMainChip, "textContent", `Principal: ${mainPrev.text}`);
      if (fbPrev) {
        view.ballFallbackChip.hidden = false;
        view.ballFallbackChip.className = `capture-ball-chip is-${fbPrev.tone}`;
        window.PkaUI.set(view.ballFallbackChip, "textContent", `Reserva: ${fbPrev.text}`);
      } else {
        view.ballFallbackChip.hidden = true;
      }
    }

    function x() {
      if (!view) return;
      const session = f();
      const running = e.getRuntime().modules.includes("looting");
      const inspection = session?.telemetry?.inspection;
      const set = window.PkaUI.set;
      const cfg = g();

      updateGroundDiff(session);

      set(view.start, "textContent", running ? "Pausar captura" : "Iniciar captura");
      set(view.start, "disabled", !running && !canStartCapture(session));
      set(
        view.status,
        "textContent",
        running
          ? (e.getRuntime().phases?.looting || "Captura: aguardando corpos próximos")
          : session?.online && !session.stale && cfg.captureEnabled && !canStartCapture(session)
            ? "Leitura de chão indisponível para captura automática nesta sessão."
            : "Captura pausada · usa as opções da tela"
      );

      const lookIdStr = inspection ? String(inspection.id) : "—";
      const lookKind = inspection
        ? inspection.kind === "item"
          ? inspection.container
            ? "Item com espaço (container)"
            : "Item"
          : "Criatura"
        : "";
      set(view.lookId, "textContent", lookIdStr);
      const lookName = nameOf(inspection);
      const lookInfoText = picking
        ? `Agora dê Shift + clique no jogo para escolher ${k[picking.key]}…`
        : inspection
          ? `${lookName ? `${lookName} · ` : ""}${lookKind}${inspection.pos ? ` · ${inspection.pos.x}, ${inspection.pos.y}, ${inspection.pos.z}` : ""}`
          : canNativePick()
            ? "Dê Shift + clique (look) em um item no jogo: o ID aparece aqui e numa caixa na frente do jogo."
            : "Shift + clique disponível na sessão nativa; no modo chain use os leitores ao lado.";
      set(view.lookInfo, "textContent", lookInfoText);
      view.lookBox.classList.toggle("waiting", !!picking);
      set(view.cancel, "hidden", !picking);
      set(view.use, "disabled", !canNativePick() || inspection?.kind !== "item");
      set(view.copy, "disabled", !inspection);

      view.pickers = view.pickers.filter((btn) => btn.isConnected);
      for (const btn of view.pickers) {
        if (btn.classList.contains("ball-slot")) {
          set(btn, "disabled", false);
        } else {
          set(btn, "disabled", !canNativePick());
        }
      }

      for (const bodyRow of view.bodies) {
        const cname = (bodyRow.entry.name || "").trim();
        const cid = String(bodyRow.entry.corpseId);
        set(bodyRow.name, "textContent", cname);
        set(bodyRow.name, "hidden", !cname);
        set(bodyRow.id, "textContent", cid);
        set(bodyRow.button, "title", cname ? `${cname} · ID ${cid}` : `ID ${cid}`);
        for (const [slotKey, btn] of Object.entries(bodyRow.slots || {})) {
          const val = bodyRow.entry[slotKey];
          const prev = val ? resolveBallPreview(val, session, cfg) : null;
          const label = val ? (prev?.short ? `${val} · ${prev.short}` : String(val)) : "—";
          set(btn, "textContent", label);
          btn.classList.toggle("is-warn", prev?.tone === "warn");
        }
      }

      updateBallPreviews(session);
      renderGroundPanel(session);
      renderActionBarPanel(session);
    }

    function v(entryObj, fieldKey) {
      if (!canNativePick()) return;
      const session = f();
      picking = {
        entry: entryObj,
        key: fieldKey,
        pid: session.pid,
        revision: session.telemetry.inspection?.revision || 0,
        expires: Date.now() + 60000,
      };
      const cur = picking;
      clearTimeout(pickTimer);
      pickTimer = setTimeout(() => {
        if (picking === cur) {
          picking = null;
          e.log("Seleção de item cancelada.");
          x();
        }
      }, 60001);
      x();
      e.api.command(session.pid, "focus", 0).catch((err) => e.log(err.message, "error"));
    }

    function C(container) {
      view = {
        pickers: [],
        bodies: [],
        container,
        groundSignature: null,
        barSignature: null,
      };

      const workspace = n("div", "bot-workspace capture-workspace");
      const editorCol = n("div", "bot-editor");
      const asideCol = n("aside", "bot-aside");
      workspace.append(editorCol, asideCol);
      container.append(workspace);

      const mainSec = section(
        editorCol,
        "Captura",
        "Você define exatamente quais corpos (normal ou shiny) capturar e qual Pokébola lançar."
      );
      const topRow = row(mainSec);
      tip(
        toggle(topRow, "Ativar captura", g(), "captureEnabled", () => {
          e.changed();
          x();
        }),
        "Liga a captura neste perfil. Depois clique em Iniciar captura."
      );
      view.start = button(
        topRow,
        "Iniciar captura",
        () => e.run(!e.getRuntime().modules.includes("looting")),
        "primary"
      );
      view.start.title = "Começa a jogar balls nos corpos da lista que estiverem perto.";
      view.status = n("p", "hint");
      mainSec.append(view.status);

      const whenModel = {
        value: g().captureRandomMode
          ? "random"
          : g().captureAfterCombat
            ? "combat"
            : "continuous",
      };
      tip(
        o.select(
          row(mainSec),
          "Quando capturar",
          whenModel,
          "value",
          [
            ["continuous", "Continuamente"],
            ["combat", "Após o combate"],
            ["random", "Aleatório por combate"],
          ],
          () => {
            g().captureAfterCombat = whenModel.value === "combat";
            g().captureRandomMode = whenModel.value === "random";
            e.changed();
          }
        ),
        "Continuamente: joga ball durante a caça e repete nos corpos que continuam no chão. Após o combate: só lança quando não há monstros selvagens ativos no alcance. Aleatório: varia a escolha entre os corpos visíveis elegíveis."
      );

      const timingRow = row(mainSec);
      tip(
        input(timingRow, "Intervalo entre balls (ms)", g(), "captureDelay", { type: "number", min: 50 }),
        "Espera entre uma ball e a próxima, com mínimo de 50 ms."
      );
      tip(
        input(timingRow, "Alcance (SQM)", g(), "maxCaptureDist", { type: "number", min: 1, max: 30 }),
        "Distância máxima do corpo para tentar a captura, a partir do treinador."
      );
      tip(
        input(timingRow, "Slot da bola na barra (0 desliga)", g(), "ballSlot", { type: "number", min: 0, max: 20 }),
        "Slot da action bar quando não usar ID de Pokébola por corpo. Use 0 quando a bola estiver definida por ID ou tecla."
      );
      tip(
        input(timingRow, "Tecla da bola (opcional)", g(), "ballKey", { change: () => { e.changed(); x(); } }),
        "Tecla global de fallback quando o ID da Pokébola não estiver vinculado na Action Bar."
      );

      const entrySec = section(editorCol, editIndex < 0 ? "Adicionar corpo" : "Editar corpo");
      const entryObj = activeEntry();
      const nameInput = input(row(entrySec), "Nome do corpo (opcional)", entryObj, "name", {
        change: () => {
          if (editIndex >= 0) e.changed();
          x();
        },
      });
      nameInput.maxLength = 120;
      nameInput.placeholder = "Ex.: Pidgey ou Shiny Pidgey";
      tip(nameInput, "Digite um nome para identificar este corpo na lista. Ele fica salvo no perfil.");

      const pickerRow = row(entrySec);
      for (const [fieldKey, label] of [
        ["corpseId", "ID do corpo"],
        ["ballId", "Ball principal"],
        ["fallbackBallId", "Ball reserva"],
      ]) {
        const box = n("div", "capture-picker");
        pickerRow.append(box);
        const numInput = input(box, label, entryObj, fieldKey, {
          type: "number",
          min: 0,
          max: 65535,
          change: () => {
            if (editIndex >= 0) e.changed();
            updateBallPreviews(f());
          },
        });
        if (!entryObj[fieldKey]) numInput.value = "";
        const pickBtn = button(box, "Shift+Clique", () => v(entryObj, fieldKey));
        pickBtn.setAttribute("aria-label", `Selecionar ${k[fieldKey]} no jogo`);
        pickBtn.title = "No modo nativo, clique aqui e dê Shift + clique no item dentro do jogo.";
        view.pickers.push(pickBtn);
      }

      view.ballPreview = n("div", "capture-ball-preview");
      view.ballMainChip = n("span", "capture-ball-chip", "");
      view.ballFallbackChip = n("span", "capture-ball-chip", "");
      view.ballFallbackChip.hidden = true;
      view.ballPreview.append(view.ballMainChip, view.ballFallbackChip);
      entrySec.append(view.ballPreview);

      entrySec.append(
        n(
          "p",
          "hint",
          "Preencha os IDs manualmente ou clique em “Usar corpo” / “Principal” / “Reserva” nos leitores ao lado."
        )
      );

      const actionRow = row(entrySec);
      button(
        actionRow,
        editIndex < 0 ? "+ Adicionar corpo" : "Concluir edição",
        () => {
          if (!Number.isInteger(entryObj.corpseId) || entryObj.corpseId < 1 || entryObj.corpseId > 65535) {
            return e.log("Selecione ou informe um ID de corpo válido.", "error");
          }
          if (entriesOf().some((rowEntry) => rowEntry !== entryObj && rowEntry.corpseId === entryObj.corpseId)) {
            return e.log("Esse corpo já está configurado.", "error");
          }
          if (editIndex < 0) {
            if (entriesOf().length >= 2000) return;
            if (!Array.isArray(g().captureEntries)) g().captureEntries = [];
            g().captureEntries.push({ ...entryObj });
          }
          e.changed();
          editIndex = -1;
          draft = {
            name: "",
            corpseId: 0,
            ballId: entryObj.ballId,
            fallbackBallId: entryObj.fallbackBallId,
          };
          y();
        },
        "primary"
      );
      if (editIndex >= 0) {
        button(actionRow, "Novo corpo", () => {
          editIndex = -1;
          y();
        });
      }

      const lookSec = section(editorCol, "Look (sessão nativa)");
      view.lookBox = n("div", "look-box");
      view.lookBox.setAttribute("aria-live", "polite");
      lookSec.append(view.lookBox);
      const lookHead = n("div", "look-head");
      lookHead.append(n("span", "look-label", "ID do último look"));
      view.lookId = n("strong", "look-id", "—");
      lookHead.append(view.lookId);
      view.lookInfo = n("p", "look-info");
      view.lookBox.append(lookHead, view.lookInfo);
      const lookActions = n("div", "look-actions");
      view.lookBox.append(lookActions);
      view.copy = button(lookActions, "Copiar ID", () => {
        const insp = f()?.telemetry?.inspection;
        if (insp) copyItemId(insp.id);
      });
      view.copy.title = "Copia o número do ID.";
      view.use = button(lookActions, "Usar como corpo", () => {
        const insp = f()?.telemetry?.inspection;
        if (insp?.kind !== "item") return;
        selectGroundCorpse(insp.id);
      });
      view.use.title = "Coloca este ID no campo “ID do corpo”.";
      view.cancel = button(lookActions, "Cancelar seleção", () => {
        picking = null;
        x();
      });

      const listSec = section(asideCol, `Corpos configurados · ${entriesOf().length}`);
      const listHead = n("div", "capture-head");
      listHead.append(
        n("span", "", "Corpo"),
        n("span", "", "Principal"),
        n("span", "", "Reserva"),
        n("span")
      );
      listSec.append(listHead);
      if (!entriesOf().length) {
        listSec.append(n("p", "empty-list", "Nenhum corpo configurado. Use os leitores abaixo ou adicione manualmente."));
      }

      entriesOf().forEach((entryItem, idx) => {
        const line = n("div", "capture-line" + (idx === editIndex ? " selected" : ""));
        listSec.append(line);
        const bodyBtn = button(
          line,
          "",
          () => {
            editIndex = idx;
            y();
          },
          "capture-body"
        );
        const cname = n("span", "capture-name");
        const cid = n("span", "capture-id");
        bodyBtn.append(cname, cid);

        const slots = {};
        for (const slotKey of ["ballId", "fallbackBallId"]) {
          const slotBtn = button(
            line,
            entryItem[slotKey] ? String(entryItem[slotKey]) : "—",
            () => {
              if (canNativePick()) {
                v(entryItem, slotKey);
              } else {
                editIndex = idx;
                y();
              }
            },
            "ball-slot"
          );
          slotBtn.setAttribute("aria-label", `Selecionar ${k[slotKey]} do corpo ${entryItem.corpseId}`);
          view.pickers.push(slotBtn);
          slots[slotKey] = slotBtn;
        }
        view.bodies.push({ entry: entryItem, button: bodyBtn, name: cname, id: cid, slots });

        const removeBtn = button(line, "", () => {
          g().captureEntries.splice(idx, 1);
          editIndex = -1;
          picking = null;
          e.changed();
          y();
        });
        removeBtn.append(window.PkaUI.icon("close"));
        removeBtn.setAttribute("aria-label", `Excluir corpo ${entryItem.corpseId}`);
      });

      const groundSec = section(
        asideCol,
        "Corpos / Itens no chão",
        "Leitura passiva ao redor do treinador. Escolha você quais IDs (normal ou shiny) deseja capturar."
      );
      const groundBar = n("div", "capture-reader-bar");
      const groundControls = n("div", "capture-reader-controls");
      toggle(groundControls, "Mostrar piso (stack 0)", readerPrefs, "showFloor", () => x());
      toggle(groundControls, "Só novos", readerPrefs, "onlyNew", () => x());
      groundBar.append(groundControls);
      groundSec.append(groundBar);
      view.groundStatus = n("p", "capture-reader-status", "Aguardando leitura...");
      view.groundList = n("div", "capture-reader-list");
      groundSec.append(view.groundStatus, view.groundList);

      const barSec = section(
        asideCol,
        "Pokébolas / Itens da Action Bar",
        "IDs e teclas configurados na barra de ações do cliente."
      );
      view.barStatus = n("p", "capture-reader-status", "Aguardando leitura...");
      view.barList = n("div", "capture-reader-list");
      barSec.append(view.barStatus, view.barList);

      x();
    }

    function y() {
      if (!view) return;
      const el = view.container;
      el.replaceChildren();
      C(el);
    }

    return {
      render: C,
      refresh: x,
      update() {
        const session = f();
        const insp = session?.telemetry?.inspection;
        if (picking && (!canNativePick() || picking.pid !== session?.pid || Date.now() > picking.expires)) {
          picking = null;
          e.log("Seleção de item cancelada.");
        }
        if (insp && session.online && !session.stale && lastLookKey !== `${session.pid}:${insp.revision}`) {
          const initial = lastLookKey === null;
          lastLookKey = `${session.pid}:${insp.revision}`;
          if (!initial && view?.lookBox) {
            view.lookBox.classList.remove("fresh");
            void view.lookBox.offsetWidth;
            view.lookBox.classList.add("fresh");
          }
          const pickedChanged = !!picking && insp.revision !== picking.revision;
          let note = "";
          if (pickedChanged) {
            if (insp.kind !== "item") {
              note = "Isso é uma criatura. Dê Shift + clique em um item ou corpo.";
              e.log("Selecione um item ou corpo no jogo.", "error");
            } else {
              const { entry: targetEntry, key: fieldKey } = picking;
              if (fieldKey === "corpseId" && entriesOf().some((rowEntry) => rowEntry !== targetEntry && rowEntry.corpseId === insp.id)) {
                note = "Esse corpo já está na lista.";
                e.log("Esse corpo já está configurado.", "error");
              } else {
                targetEntry[fieldKey] = insp.id;
                picking = null;
                note = `Pronto: definido como ${k[fieldKey]} da captura.`;
                if (entriesOf().includes(targetEntry)) e.changed();
                y();
              }
            }
          }
          if (!initial && (pickedChanged || !view)) {
            const detailKind = insp.kind === "item"
              ? (insp.container ? "Item com espaço (container)" : "Item")
              : "Criatura";
            const posText = insp.pos ? ` · ${insp.pos.x}, ${insp.pos.y}, ${insp.pos.z}` : "";
            e.api?.showLook?.(
              {
                id: insp.id,
                title: nameOf(insp) || (insp.kind === "item" ? "ID do item" : "ID da criatura"),
                detail: detailKind + posText,
                note,
              },
              pickedChanged
            ).catch((err) => e.log(err.message, "error"));
          }
        }
        x();
      },
      hide() {
        clearTimeout(pickTimer);
        view = null;
        picking = null;
      },
      reset() {
        clearTimeout(pickTimer);
        picking = null;
        editIndex = -1;
        draft = { name: "", corpseId: 0, ballId: 0, fallbackBallId: 0 };
        groundState = { sessionKey: null, seq: null, center: null, radius: 0, tileIds: new Map(), recentNewKeys: new Set() };
      },
    };
  },
};
