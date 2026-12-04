!function(e){"use strict";const t=e=>String(e??"").trim().toLowerCase();function n(e){const n=new Set,r=[];for(const o of[...(Array.isArray(e)?e:[])].filter(e=>e&&Number.isInteger(e.slot)&&e.slot>=1&&e.slot<=6).sort((e,t)=>e.slot-t.slot)){const e=String(o.name??"").trim(),i=t(e);e&&!n.has(i)&&(n.add(i),r.push(e))}return r}
function activeEntry(telemetry) {
  if (!telemetry || telemetry.isSwitching || telemetry.switchPending) return null;
  const roster = Array.isArray(telemetry.roster) ? telemetry.roster : [];
  const active = roster.find(entry => entry && entry.slot === telemetry.activeSlot && t(entry.name));
  const own = telemetry.ownPokemon;
  if (active && (!t(telemetry.pokemonName) || t(active.name) === t(telemetry.pokemonName))) {
    return t(own?.name) === t(active.name) ? { ...active, healthPercent: own.healthPercent ?? active.healthPercent } : active;
  }
  return t(own?.name) ? own : null;
}
function nameAvailable(telemetry, name) {
  const wanted = t(name);
  if (!wanted) return false;
  const roster = Array.isArray(telemetry?.roster) ? telemetry.roster : [];
  const matches = roster.filter(entry => t(entry?.name) === wanted);
  return matches.length === 1 || (!roster.length && t(activeEntry(telemetry)?.name) === wanted);
}
function detectedNames(session) {
  if (!sessionReady(session)) return [];
  const telemetry = session.telemetry;
  const roster = Array.isArray(telemetry.roster) ? telemetry.roster : [];
  const names = n(roster);
  for (const entry of [...roster.filter(entry => entry?.slot == null), activeEntry(telemetry)]) {
    const name = String(entry?.name ?? '').trim();
    if (name && !names.some(value => t(value) === t(name))) names.push(name);
  }
  return names;
}
function sessionReady(session) {
  const telemetry = session?.telemetry;
  const maxAge = telemetry?.mode === "chain" ? Math.max(2000, (Number(telemetry.intervalMs) || 5000) + 1500) : 1000;
  return !!session?.online && !session.stale && !session.error && !session.authExpired && session.runtimeReady !== false
    && session.ageMs <= maxAge && telemetry?.nativeVerified === true && telemetry.pulseVersion === 3;
}
function r(config, session, runtime, { paused = false } = {}) {
  const telemetry = session?.telemetry;
  const healer = config.healer;
  const running = runtime.modules.includes("healer");
  if (paused || (runtime.paused && runtime.modules.length > 0) || !sessionReady(session)) return null;
  if (telemetry.automationVersion !== 1 && telemetry.mode !== "chain") return null;
  if (runtime.modules.length && runtime.pid !== session.pid) return null;
  if (!running && healer.healHpPercent <= 0) return null;
  const needReturn = t(healer.returnPokemonName);
  const keySwap = t(healer.healPokemonHotkey) && t(healer.returnPokemonHotkey) && t(config.target?.autoRevive?.hotkey);
  if (healer.healHpPercent > 0 && (!t(healer.healPokemonName)
      || (needReturn && telemetry.mode === 'chain' && !keySwap)
      || (!keySwap && (!nameAvailable(telemetry, healer.healPokemonName)
        || (needReturn && !nameAvailable(telemetry, healer.returnPokemonName)))))) return null;
  return { pid: session.pid, signature: JSON.stringify([session.pid, healer, config.tools, config.target?.autoRevive]) };
}
function cycleNames(names, current, step) {
  if (!names.length) return null;
  let index = names.findIndex(name => t(name) === t(current));
  if (index < 0) index = step > 0 ? -1 : 0;
  return names[(index + step + names.length) % names.length];
}
const o={activeEntry,nameAvailable,sessionReady,detectedNames,pokebarNames:n,cycleNames,
cycleName:(roster,current,step)=>cycleNames(n(roster),current,step),autoPlan:r,createAutomatic:function({start:e,onError:t=()=>{},now:n=Date.now}){let o=!1,i=!1,l="",s=0;return{get paused(){return o},get pending(){return i},pause(){o=!0},resume(){o=!1,l=""},defer(e=350){s=n()+e},async sync(u,a,d){if(i||n()<s)return;const c=r(u,a,d,{paused:o});if(c){if(l!==c.signature){l=c.signature,i=!0;try{await e(c.pid,structuredClone(u))}catch(e){o||t(e)}finally{i=!1}}}else o||a?.online&&!a.stale||(l="")}}}};"undefined"!=typeof module&&module.exports?module.exports=o:e.PkaHealerModel=o}("undefined"!=typeof window?window:globalThis);
