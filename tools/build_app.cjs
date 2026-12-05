const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readAsar } = require('./prepare.cjs');
const { planAsset } = require('./app-assets.cjs');
const root = path.resolve(__dirname, '..');
const app = path.join(root, 'reconstruction/app');
const bytes = fs.readFileSync(path.resolve(root, '../Shiba_Bots_App/dll/resources/app.asar'));
const digest = crypto.createHash('sha256').update(bytes).digest('hex');
if (digest !== '0cc1cf89ee210714c150ed6270c9f44afc90e1d0bc2a790c6ab7b9eb77438e24') throw Error('ASAR identity changed');
const entries = readAsar(bytes).entries;
const shared = { 'schema.js': 'schema.js', 'messages.js': 'messages.js', 'diagnostics.js': 'diagnostics.js',
  'walker.js': 'walker-model.js', 'hoenn.js': 'hoenn-model.js', 'alerts.js': 'alerts-model.js', 'healer.js': 'healer-model.js' };
const files = [];
let previous = { files: [] };
const manifestPath = path.join(app, 'asset-manifest.json');
if (fs.existsSync(manifestPath)) previous = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const previousHashes = new Map(previous.files.filter(file => !file.preserved).map(file => [file.path, file.sha256]));
const walkerFlags = fs.readFileSync(path.join(root, 'reconstruction/walker-flags.js'));
const walkerInputUi = fs.readFileSync(path.join(root, 'reconstruction/walker-input-ui.js'));
const combatReadiness = fs.readFileSync(path.join(root, 'reconstruction/combat-readiness.js'));
for (const entry of entries) {
  let target;
  if (entry.relative.startsWith('renderer/')) target = entry.relative.slice('renderer/'.length);
  else if (entry.relative.startsWith('shared/')) target = shared[entry.relative.slice('shared/'.length)];
  else if (entry.relative.startsWith('assets/alerts/')) target = 'alerts-audio/' + entry.relative.slice('assets/alerts/'.length);
  if (!target) continue;
  const output = path.resolve(app, 'ui', target);
  if (!output.startsWith(path.join(app, 'ui') + path.sep)) throw Error('Unsafe output path');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  let generated = entry.bytes;
  if (target === 'diagnostics.js') generated = Buffer.concat([entry.bytes, Buffer.from('\n'), combatReadiness]);
  if (target === 'walker-model.js') generated = Buffer.concat([entry.bytes, Buffer.from('\n'), walkerFlags,
    Buffer.from('\n'), walkerInputUi]);
  if (target === 'walker.js') generated = Buffer.from(entry.bytes.toString('utf8')
    .replace('if(6&a)throw Error', 'if(!window.PkaWalker.canStand(a))throw Error')
    .replace('dynRel.addEventListener("input",()=>{const v=L();Number.isInteger(v.frontRegroupMargin)&&Number.isInteger(v.frontRegroupSteps)&&v.frontRegroupSteps>=v.frontRegroupMargin&&(v.frontRegroupSteps=Math.max(1,v.frontRegroupMargin-1),dynRel.value=String(v.frontRegroupSteps),e.changed())});',
      'dynRel.addEventListener("input",()=>{const v=L();Number.isInteger(v.frontRegroupMargin)&&Number.isInteger(v.frontRegroupSteps)&&v.frontRegroupSteps>=v.frontRegroupMargin&&(v.frontRegroupSteps=Math.max(1,v.frontRegroupMargin-1),dynRel.value=String(v.frontRegroupSteps),e.changed())});const leashEls=z(be);u.leashSettings=leashEls;oe(leashEls,"Coleira: pausar se o Pokémon ficar atrás além de (SQM)","leashMaxSqm",2,16,L(),"O Walker só pausa por causa do Pokémon quando ele fica para TRÁS além desta distância. Se o Pokémon está à frente, na direção da rota, o treinador continua andando para alcançá-lo."),oe(leashEls,"Coleira: retomar quando voltar a (SQM)","leashResumeSqm",1,15,L(),"Depois de pausar pela coleira, o treinador só volta a andar quando o Pokémon chega a esta distância (ou menos). Histerese para não ficar andando e parando na borda do raio.");'));
  if (target === 'schema.js') generated = Buffer.from(entry.bytes.toString('utf8')
    .replace('r("useNativeSequence","Sequência nativa"),', '$&o("nativeHotkey","Hotkey AutoCombo"),a("autocomboBootstrap","Disparos de !autocombo na ativação",1,0,2),')
    .replace('r("usePokeStop","PokeStop"),', '$&o("pokestopHotkey","Hotkey PokeStop"),')
    .replace('o("returnPokemonName","Pokémon de retorno")', '$&,o("healPokemonHotkey","Tecla de troca · Pokémon de cura"),o("returnPokemonHotkey","Tecla de troca · Pokémon de caça"),a("healResolveMs","Espera da skill de cura (ms)",3000,1000,15000)')
    .replace('a("frontRegroupSteps","Liberar (SQM)",3,1,7),', '$&a("leashMaxSqm","Coleira: pausar se o Pokémon ficar atrás além de (SQM)",6,2,16),a("leashResumeSqm","Coleira: retomar quando voltar a (SQM)",4,1,15),')
    .replace('r("bestTileEnabled","Best Tile"),', '$&d(r("clusterLureEnabled","Agrupamento inteligente (Cluster)",!0),"ON (padrão): junta os monstros em um cluster denso, ignora desgarrados presos e solta o combo quando o grupo converge. OFF: comportamento antigo (contagem bruta da tela)."),')
    .replace('t("lowHpComboPercent","HP de emergência do combo %",0),', 't("lowHpComboPercent","HP de emergência do treinador %",0),')
    .replace('t("perfectingLureHpPercent","HP de segurança do Perfect %",30),', 't("perfectingLureHpPercent","HP de segurança do Perfect % (HP restante do Pokémon)",30),'));
  if (target === 'target.js') generated = Buffer.from(entry.bytes.toString('utf8')
    .replace('const T=k(R);function H()', 'const ACombo=k(R), comboKey=h(ACombo,"Hotkey AutoCombo",c,"nativeHotkey","text",0,0,"Tecla configurada no AutoCombo do cliente.");comboKey.value=c.nativeHotkey??"";comboKey.placeholder="Ex.: C";(()=>{const ab=h(ACombo,"Disparos de !autocombo na ativação (0-2)",c,"autocomboBootstrap","number",0,2,"Quantas vezes mandar !autocombo ao ATIVAR o combate (não a cada alvo). Padrão 1 por segurança: o servidor pode tratar como liga/desliga. Só use 2 se souber que não é toggle.");ab.value=Number.isInteger(c.autocomboBootstrap)?c.autocomboBootstrap:1;})();const T=k(R);function H()')
    .replace('T.hidden="manual"!==e,', 'ACombo.hidden="native"!==e,T.hidden="manual"!==e,')
    .replace('S(N,"PokeStop",c,"usePokeStop","Manda !pokestop antes do combo, para o seu Pokémon ficar parado no lugar enquanto a box fecha."),S(N,"Medicine antes"',
      'S(N,"PokeStop",c,"usePokeStop","Manda !pokestop antes do combo para o Pokémon ficar parado enquanto a box fecha. Com hotkey vazia vai pelo chat (atômico, sem travar o Walker); com hotkey preenchida usa a tecla da action bar."),N=k(F),(()=>{const ph=h(N,"Hotkey PokeStop",c,"pokestopHotkey","text",0,0,"OPCIONAL. Vazio (padrão): envia !pokestop pelo chat, de forma atômica, sem travar o Walker. Preenchido: usa a tecla da action bar (sem abrir chat).");ph.value=c.pokestopHotkey??"";ph.placeholder="Ex.: F10 (opcional)";})(),S(N,"Medicine antes"')
    .replace('h(N,"Espera após Medicine (ms)",c,"medicineDelayMs","number",0,36e5,"Espera depois da Medicine antes do combo.")',
      '$&,(()=>{const sl=h(N,"Skills de 2 tempos (trava do Revive)",c,"skillLockMoves","text",0,0,"Slots (m1) ou nomes de skill que resolvem o dano depois, como Dig. Enquanto a janela abaixo durar, o Revive espera para não cancelar a skill. Vazio desliga.");sl.value=c.skillLockMoves??"";sl.placeholder="Ex.: m5 (Dig)";const sw=h(N,"Janela da trava (ms)",c,"skillLockMs","number",0,15000,"Tempo de silêncio após disparar a skill de 2 tempos antes de liberar o Revive.");sw.value=Number.isInteger(c.skillLockMs)?c.skillLockMs:3000;})()')
    .replace('h(N,"Perfect: soltar com HP até %",c,"perfectingLureHpPercent","number",0,100,"Ao atingir este HP ou menos, encerra o ajuste do Best Tile e libera o combo, com a box fechada ou não. 0 desliga a liberação por HP.")',
      'h(N,"Perfect: soltar com HP do Pokémon até % (HP restante)",c,"perfectingLureHpPercent","number",0,100,"HP RESTANTE DO SEU POKÉMON: ao cair para este valor ou menos, encerra o ajuste do Best Tile e libera o combo, com a box fechada ou não. 0 desliga a liberação por HP.")')
    .replace('h(N,"Emergência HP do Pokémon %",s,"lowHpComboPercent","number",0,100,"Com o seu Pokémon abaixo deste HP, um monstro no alcance já basta para parar e atacar, sem esperar o Min Count. 0 desliga.")',
      'h(N,"Emergência HP do treinador %",s,"lowHpComboPercent","number",0,100,"HP DO TREINADOR (você): abaixo deste valor, um monstro no alcance já basta para parar e atacar, sem esperar o Min Count. 0 desliga.")'));
  const asset = planAsset(entry.bytes, generated, fs.existsSync(output) ? fs.readFileSync(output) : null,
    previousHashes.get(target));
  if (!asset.preserved) fs.writeFileSync(output, asset.bytes);
  files.push({ path: target, original: entry.relative, sha256: asset.sha256,
    original_sha256: asset.original_sha256, preserved: asset.preserved });
}
const api = fs.readFileSync(path.join(root, 'reconstruction/renderer-api.cjs'), 'utf8');
const diagnosticsApi = fs.readFileSync(path.join(root, 'reconstruction/diagnostics-api.cjs'), 'utf8');
// Renderer files superseded by the 3.3.1 extraction. The 3.1.9 ASAR copy of
// alert-audio.js has neither window.PkaModuleAudio (app.js calls it unguarded on
// pka:module-sound) nor the {repeat} option app.js passes to play(). Override wins
// over both the ASAR bytes and any preserved local copy.
const overrides = { 'alert-audio.js': 'extracted_v3.3.1/renderer/alert-audio.js' };
for (const [target, source] of Object.entries(overrides)) {
  const sourcePath = path.join(root, source);
  if (!fs.existsSync(sourcePath)) continue;
  const bytes = fs.readFileSync(sourcePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(app, 'ui', target), bytes);
  const record = files.find(file => file.path === target);
  const entry = { path: target, original: source, sha256, original_sha256: record?.original_sha256 ?? null,
    preserved: false };
  if (record) Object.assign(record, entry); else files.push(entry);
}
// Local, non-ASAR overlays that must stay published (e.g. the simulation toggle).
// config-sharing.js is a 3.3.1 renderer file with no 3.1.9 ASAR counterpart; app.js
// requires window.PkaConfigShareUI.create, so it must be served by the pka:// handler.
for (const extra of ['sim.js', 'config-sharing.js']) {
  const overlay = path.join(app, 'ui', extra);
  if (!fs.existsSync(overlay)) continue;
  if (files.some(file => file.path === extra)) continue;
  files.push({ path: extra, original: null, preserved: true,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(overlay)).digest('hex'),
    original_sha256: null });
}
const preload = "const {contextBridge,ipcRenderer}=require('electron');\n" + api + "\n" + diagnosticsApi +
  "\nconst exposed=createRendererApis(ipcRenderer);\ncontextBridge.exposeInMainWorld('pka',exposed.pka);\n"
  + "if(typeof process!=='undefined'&&Array.isArray(process.argv)&&diagnosticsEnabled(process.env||{},process.argv)){\n"
  + "  contextBridge.exposeInMainWorld('pkaDiag',createDiagnosticApis(ipcRenderer).pkaDiag);\n}\n";
fs.writeFileSync(path.join(app, 'preload.cjs'), preload);
// Preload for the separate "look" overlay window (namespace `pkaLook`).
const lookPreload = "const {contextBridge,ipcRenderer}=require('electron');\n" + api +
  "\nconst exposed=createRendererApis(ipcRenderer);\ncontextBridge.exposeInMainWorld('pkaLook',exposed.pkaLook);\n";
fs.writeFileSync(path.join(app, 'ui', 'look-preload.cjs'), lookPreload);
fs.writeFileSync(path.join(app, 'asset-manifest.json'), JSON.stringify({ archive_sha256: digest, files }, null, 2) + '\n');
console.log(JSON.stringify({ app, copied_original_files: files.length, archive_sha256: digest }));
