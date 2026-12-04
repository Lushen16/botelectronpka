'use strict';

/**
 * Roda o check estrutural do HeldArrow/type_text do `walker_input.py`.
 *
 * O envio de texto plug-and-play depende de dois contratos no worker Python:
 *   1. `type_text` posta as teclas em RAJADA (sem sleep por caractere), para
 *      `!pokestop`/`!autocombo` nao travarem o HeldArrow do Walker;
 *   2. `HeldArrow.reassert()` reposta a WM_KEYDOWN da seta mantida depois de um
 *      talk (preserva o passo em andamento).
 *
 * O check em si e' Python (precisa importar o modulo); aqui so' garantimos que
 * ele roda na suite Node e falha o teste se o contrato quebrar. Se o Python
 * nao estiver disponivel no ambiente, o teste e' PULADO (nao mascara falha).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'walker_input_heldarrow_check.py');

test('walker_input.py: type_text atomico e HeldArrow.reassert preservam a seta', (t) => {
  const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  let last = null;
  for (const exe of candidates) {
    const result = spawnSync(exe, [script], { encoding: 'utf8', timeout: 30000 });
    if (result.error && result.error.code === 'ENOENT') { last = result; continue; }
    assert.equal(result.status, 0, `${exe} falhou:\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /ALL OK/u, 'check do HeldArrow nao completou: ' + result.stdout);
    return;
  }
  t.skip('Python indisponivel para o check do walker_input.py');
});
