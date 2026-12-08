'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { createCombatInput } = require('../reconstruction/keyboard-combat.cjs');
const { createKeyboardInput } = require('../reconstruction/walker-input-runtime.cjs');

test('background wrappers accept queued-only responses without foreground and count useWith separately', async () => {
  for (const kind of ['key', 'attack', 'click', 'useWith', 'probe']) {
    let calls = 0;
    const eventsSent = kind === 'useWith' ? 4 : kind === 'probe' ? 0 : 2;
    const input = createCombatInput({ execFile: (_exe, _args, _options, callback) => {
      calls++;
      callback(null, JSON.stringify({ success: true, pid: 42, eventsSent, foreground: false,
        transport: 'PostMessageW', effectVerified: false }));
    } });
    assert.equal((await input(42, { kind })).eventsSent, eventsSent);
    assert.equal(calls, 1);
  }
  const probe = createKeyboardInput({ execFile: (_exe, args, _options, callback) => {
    assert.equal(args.at(-1), '--focus');
    callback(null, JSON.stringify({ success: true, pid: 42, eventsSent: 0, foreground: false,
      transport: 'PostMessageW', effectVerified: false }));
  } });
  await probe(42, null, true);
});

test('wrappers retain partial dispatch evidence and never retry uncertain operations', async () => {
  for (const eventsSent of [0, 1, 2, 3, 4]) {
    let calls = 0;
    const result = { success: false, pid: 42, eventsSent, pointerEventsSent: 1, error: 'partial',
      transport: 'PostMessageW', effectVerified: false, win32Error: 5 };
    const input = createCombatInput({ execFile: (_exe, _args, _options, callback) => {
      calls++;
      callback(Error('exit 1'), JSON.stringify(result));
    } });
    await assert.rejects(input(42, { kind: 'useWith' }), error => {
      assert.deepEqual(error.result, result);
      assert.equal(error.retrySafe, false);
      return true;
    });
    assert.equal(calls, 1);
  }
  for (const response of ['null', 'bad', '{"success":true,"pid":42,"eventsSent":2}']) {
    const input = createCombatInput({ execFile: (_exe, _args, _options, callback) => callback(null, response) });
    await assert.rejects(input(42, { kind: 'key' }), error => error.retrySafe === false);
  }
});

test('Win32 helpers validate background dispatch, useWith guards, pointer errors and release without real input', t => {
  if (process.platform !== 'win32') return t.skip('ctypes Windows ABI');
  const script = String.raw`
import sys, ctypes, types, hashlib
from pathlib import Path
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker
import combat_actuator as combat
from ctypes import wintypes

user = Mock()
walker.configure_user(user)
assert user.PostMessageW.argtypes == [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
assert user.PostMessageW.restype == wintypes.BOOL
assert user.GetWindowThreadProcessId.argtypes[0] == wintypes.HWND

def owner(hwnd, pointer):
    pointer._obj.value = 42
    return 1
user.GetWindowThreadProcessId.side_effect = owner
user.PostMessageW.return_value = True
user.MapVirtualKeyW.return_value = 0x3B
user.GetForegroundWindow.return_value = 999
kernel = Mock()
kernel.OpenProcess.return_value = 123

def result():
    return dict(pid=42, success=False, eventsSent=0, pointerEventsSent=0,
                transport='PostMessageW', effectVerified=False, retrySafe=False)

for direction in range(4):
    scan, extended = walker.movement_scan(direction)
    messages = walker.key_messages([0x26,0x27,0x28,0x25][direction], scan, extended)
    assert messages[0][2] & (1 << 24)
    assert messages[1][2] & 0xC0000000 == 0xC0000000
    user.PostMessageW.reset_mock()
    outcome = result()
    with patch('walker_input.time.sleep'):
        walker.send_tap(user, 77, messages, outcome)
    assert outcome['eventsSent'] == 2
    assert [call.args for call in user.PostMessageW.call_args_list] == [(77,*message) for message in messages]

messages = walker.key_messages(0x70, 0x3B)
for acceptance, count, calls in [([False],0,1), ([True,False],1,2)]:
    user.PostMessageW.reset_mock()
    user.PostMessageW.side_effect = acceptance
    outcome = result()
    with patch('walker_input.time.sleep'), patch('walker_input.ctypes.get_last_error', return_value=5):
        try: walker.send_tap(user, 77, messages, outcome)
        except walker.DispatchError: pass
        else: raise AssertionError('partial accepted')
    assert outcome['eventsSent'] == count and outcome['win32Error'] == 5
    assert user.PostMessageW.call_count == calls
user.PostMessageW.side_effect = None
user.PostMessageW.return_value = True
outcome = result()
with patch('walker_input.time.sleep', side_effect=RuntimeError('interrupted')):
    try: walker.send_tap(user, 77, messages, outcome)
    except walker.DispatchError: pass
    else: raise AssertionError('interruption accepted')
assert outcome['eventsSent'] == 2 and outcome['success'] is False

item = types.ModuleType('item_identity')
item.validate_capture_guard = Mock()
sys.modules['item_identity'] = item
request = dict(kind='useWith', key='F1', x=123, y=234, width=800, height=600,
               itemId=15650, targetId=4029,
               playerName='Ash', itemGuard=dict(pid=42, generatedAt='fixture', profile={}, item=dict(id=4029)))
config_file = Path('tests/fixtures/capture-client.otml').resolve()
request['ballGuard'] = dict(configFile=str(config_file), configSha256=hashlib.sha256(config_file.read_bytes()).hexdigest(),
                           itemId=15650, key='F1', mode='useWith', source='live-confirmation')
trace = []
def post(hwnd, message, wparam, lparam):
    trace.append(message)
    return True
def guard(handle, value, now):
    assert handle == 123 and value is request['itemGuard'] and type(now) is int
    trace.append('guard')
user.PostMessageW.side_effect = post
item.validate_capture_guard.side_effect = guard
with patch('combat_actuator.window_details', return_value=('PokeAlliance - Ash',800,600)), patch('walker_input.time.sleep') as sleep:
    outcome = combat.dispatch(user, kernel, 42, 77, request, result())
assert trace == ['guard',0x100,0x101,'guard',0x200,0x201,0x202], trace
assert outcome['eventsSent'] == 4 and outcome['pointerEventsSent'] == 1
assert outcome['effectVerified'] is False and outcome['foreground'] is False
assert outcome['queuedAtMs'] >= outcome['startedAtMs']
assert [call.args[0] for call in sleep.call_args_list] == [0.005,0.08,0.005]

for failed_guard, emitted in [(1,0),(2,2)]:
    trace.clear()
    checks = [0]
    def reject_guard(*args):
        checks[0] += 1
        if checks[0] == failed_guard: raise ValueError('stale item')
    item.validate_capture_guard.side_effect = reject_guard
    outcome = result()
    with patch('combat_actuator.window_details', return_value=('PokeAlliance - Ash',800,600)), patch('walker_input.time.sleep'):
        try: combat.dispatch(user,kernel,42,77,request,outcome)
        except walker.DispatchError: pass
        else: raise AssertionError('stale guard accepted')
    assert outcome['eventsSent'] == emitted
    assert 0x200 not in trace and 0x201 not in trace
    assert outcome['retrySafe'] is False and 'queuedAtMs' not in outcome

for failed_message, count, pointer_count in [(0x200,0,0),(0x201,0,1),(0x202,1,1)]:
    outcome = result()
    def fail_post(hwnd, message, *args): return message != failed_message
    user.PostMessageW.side_effect = fail_post
    with patch('combat_actuator.window_details', return_value=('PokeAlliance - Ash',800,600)), patch('walker_input.time.sleep'):
        try: combat.dispatch(user,kernel,42,77,dict(kind='click',x=1,y=1),outcome)
        except walker.DispatchError: pass
        else: raise AssertionError('mouse failure accepted')
    assert outcome['eventsSent'] == count and outcome['pointerEventsSent'] == pointer_count

user.PostMessageW.reset_mock()
with patch('combat_actuator.window_details', return_value=('PokeAlliance - Other',800,600)):
    try: combat.dispatch(user,kernel,42,77,request,result())
    except ValueError: pass
    else: raise AssertionError('wrong player accepted')
assert user.PostMessageW.call_count == 0

for direcao in range(4, 8):
    user.PostMessageW.reset_mock()
    with patch.object(sys,'argv',['walker_input.py','--pid','42','--release-direction',str(direcao)]), patch('walker_input.ctypes.WinDLL', side_effect=[user,kernel]), patch('walker_input.validate_process'), patch('walker_input.find_window',return_value=77), patch('walker_input.window_details',return_value=('PokeAlliance - Ash',800,600)):
        outcome = walker.main()
    assert outcome['success'] and outcome['eventsSent'] == 2
    assert [call.args[1] for call in user.PostMessageW.call_args_list] == [0x101, 0x101]

for operation in ['--focus','--probe']:
    user.PostMessageW.reset_mock()
    with patch.object(sys,'argv',['walker_input.py','--pid','42',operation]), patch('walker_input.ctypes.WinDLL', side_effect=[user,kernel]), patch('walker_input.validate_process'), patch('walker_input.find_window',return_value=77), patch('walker_input.window_details',return_value=('PokeAlliance - Ash',800,600)):
        outcome = walker.main()
    assert outcome['success'] and outcome['eventsSent'] == 0 and outcome['foreground'] is False
    assert user.PostMessageW.call_count == 0

# O daemon reutiliza a sessão Win32 e mantém as duas setas da diagonal.
import json
from contextlib import redirect_stdout
from io import StringIO
user.PostMessageW.reset_mock()
saida = StringIO()
entrada = StringIO('{"id":1,"direction":1}\n{"id":2,"direction":5}\n')
with redirect_stdout(saida), patch.object(sys, 'stdin', entrada), patch('walker_input.load_windows', return_value=(user,kernel,None)) as load, patch('walker_input.validate_process'), patch('walker_input.find_window',return_value=77), patch('walker_input.window_details',return_value=('PokeAlliance - Ash',800,600)), patch('walker_input.time.sleep'):
    walker.serve(42)
assert load.call_count == 1
respostas = [json.loads(linha) for linha in saida.getvalue().splitlines()]
assert respostas[0] == {'ready': True}
assert [(r['id'], r['success'], r['eventsSent']) for r in respostas[1:]] == [(1,True,2),(2,True,4)]
assert [call.args[1:3] for call in user.PostMessageW.call_args_list] == [
    (0x100,0x27),(0x101,0x27),(0x100,0x27),(0x100,0x28),(0x101,0x28),(0x101,0x27)]
user.PostMessageW.reset_mock()
with patch('walker_input.validate_process'), patch('walker_input.find_window', return_value=77), patch('walker_input.window_details', return_value=('PokeAlliance - Ash',800,600)), patch('walker_input.threading.Timer') as fake_timer:
    arrow = walker.HeldArrow(42, (user,kernel,None))
    assert arrow.repeat_ms == walker.DEFAULT_REPEAT_MS
    assert arrow.press(1, 470)['success']
    assert arrow.repeat_timer is not None
    assert arrow.press(1, 470, 0)['success']
    assert arrow.repeat_ms == walker.DEFAULT_REPEAT_MS
    user.PostMessageW.reset_mock()
    arrow.release()
    user.PostMessageW.reset_mock()
    assert arrow.press(1, 470)['success']
    timer_antigo = arrow.timer
    fake_timer.return_value = Mock() # A renovação registra um prazo diferente.
    assert arrow.press(1, 470)['success']
    arrow.expire(timer_antigo)
    assert arrow.held is not None
    arrow.expire(arrow.timer)
    assert arrow.held is None
calls = [call.args for call in user.PostMessageW.call_args_list]
assert [call[1] for call in calls] == [0x100,0x100,0x101]
assert (calls[0][3] & 0x40000000) == 0 and (calls[1][3] & 0x40000000) != 0
user.PostMessageW.reset_mock()
user.PostMessageW.side_effect = None
user.GetWindowThreadProcessId.side_effect = lambda hwnd, pointer: 0
try: walker.post_checked(user,77,messages[0],result(),'eventsSent')
except ValueError: pass
else: raise AssertionError('changed HWND accepted')
assert user.PostMessageW.call_count == 0
user.GetWindowThreadProcessId.side_effect = owner

def title(hwnd, buffer, size):
    buffer.value = 'PokeAlliance - Ash'
    return len(buffer.value)
def rect(hwnd, pointer):
    pointer._obj.right, pointer._obj.bottom = 800,600
    return 1
user.GetWindowTextW.side_effect = title
user.GetClientRect.side_effect = rect
assert walker.window_details(user,77,42) == ('PokeAlliance - Ash',800,600)
user.GetClientRect.side_effect = lambda hwnd,pointer: 0
try: walker.window_details(user,77,42)
except ValueError: pass
else: raise AssertionError('invalid dimensions accepted')

def image(handle,flags,buffer,size):
    buffer.value = 'C:/client/PokeAlliance_dx.exe'
    return 1
kernel.QueryFullProcessImageNameW.side_effect = image
walker.validate_process(kernel,42)
assert kernel.ReadProcessMemory.argtypes[0] == wintypes.HANDLE
assert kernel.ReadProcessMemory.argtypes[1] == ctypes.c_void_p
assert kernel.OpenProcess.restype == wintypes.HANDLE
def wrong_image(handle,flags,buffer,size):
    buffer.value = 'C:/client/other.exe'
    return 1
kernel.QueryFullProcessImageNameW.side_effect = wrong_image
try: walker.validate_process(kernel,42)
except ValueError: pass
else: raise AssertionError('wrong image accepted')

user.GetClientRect.side_effect = rect
item.validate_capture_guard.side_effect = None
user.PostMessageW.return_value = True
outcome = result()
with patch('combat_actuator.window_details', side_effect=[('PokeAlliance - Ash',800,600)]*3 + [('PokeAlliance - Ash',801,600)]), patch('walker_input.time.sleep'):
    try: combat.dispatch(user,kernel,42,77,request,outcome)
    except walker.DispatchError: pass
    else: raise AssertionError('resized window accepted before click')
assert outcome['eventsSent'] == 2 and outcome['pointerEventsSent'] == 0

from creature_identity import TargetMovedError
with patch('combat_actuator.window_details',return_value=('PokeAlliance - Ash',800,600)), patch('creature_identity.validate_guard',side_effect=TargetMovedError('moved')), patch.object(sys,'argv',['combat_actuator.py','42','--request','{"kind":"attack","x":1,"y":1,"targetGuard":{}}']), patch('combat_actuator.ctypes.WinDLL',side_effect=[user,kernel]), patch('combat_actuator.validate_process'), patch('combat_actuator.find_window',return_value=77):
    outcome = combat.main()
assert outcome['errorCode'] == 'COMBAT_TARGET_MOVED' and outcome['eventsSent'] == 0

# The actuator, not caller-controlled flags inside the guard, chooses whether
# validation is positional. Healing validates only player + own identity.
for request, positional, require_target in [
    ({'kind':'key', 'key':'F1', 'targetGuard':{}}, False, True),
    ({'kind':'attack', 'x':1, 'y':1, 'targetGuard':{}}, True, True),
    ({'kind':'key', 'key':'F3', 'ownGuard':{}}, False, False),
]:
    with patch('combat_actuator.window_details', return_value=('PokeAlliance - Ash',800,600)), patch('creature_identity.validate_guard', return_value={}) as guard, patch('walker_input.time.sleep'):
        combat.dispatch(user,kernel,42,77,request,result())
        assert guard.call_args.kwargs['positional'] is positional
        assert guard.call_args.kwargs['require_target'] is require_target
print('mocked background transport OK')
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('walker_input: MapVirtualKeyW no lParam, 3 estados de janela e key-up garantido sem vazamento', () => {
  const script = String.raw`
import sys
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker

user = Mock()
walker.configure_user(user)
assert hasattr(walker.configure_user(Mock()), '__name__') or True
assert user.IsWindow.argtypes == [walker.wintypes.HWND]
user.IsWindow.return_value = True
user.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
user.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance'), 12)[1]
user.GetClientRect.side_effect = lambda h, r: (setattr(r._obj, 'right', 800), setattr(r._obj, 'bottom', 600), 1)[2]
user.MapVirtualKeyW.side_effect = lambda vk, mode: {0x26: 0x48, 0x27: 0x4D, 0x28: 0x50, 0x25: 0x4B}.get(vk, 0)
user.PostMessageW.return_value = True
user.IsIconic.return_value = False
user.GetForegroundWindow.return_value = 999
kernel = Mock()
kernel.OpenProcess.return_value = 123
kernel.QueryFullProcessImageNameW.side_effect = lambda h, f, b, s: (setattr(b, 'value', 'C:\\PokeAlliance_dx.exe'), 1)[1]

# 1. lParam com MapVirtualKeyW + bit estendido 24 + bits 30/31 no WM_KEYUP
msgs = walker.movement_keys(4, user) if 'user' in walker.movement_keys.__code__.co_varnames else walker.movement_keys(4)
arrow = walker.HeldArrow(42, (user, kernel, walker.WNDENUMPROC if hasattr(walker, 'WNDENUMPROC') else walker.configure_user(user)))
specs = arrow._specs(4)
assert len(specs) == 2
assert user.MapVirtualKeyW.called
for vk, down, up in specs:
    assert down[0] == 0x0100 and (down[2] & (1 << 24))
    assert up[0] == 0x0101 and (up[2] & 0xC0000000) == 0xC0000000

# 2. 3 estados da janela (background, focused, minimized)
with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'):
    res_bg = arrow.press(1, 400)
    assert res_bg['success'] is True
    assert res_bg['focused'] is False and res_bg['minimized'] is False and res_bg['windowState'] == 'background'

    user.GetForegroundWindow.return_value = 77
    res_fg = arrow.press(1, 400)
    assert res_fg['focused'] is True and res_fg['minimized'] is False and res_fg['windowState'] == 'focused'

    user.GetForegroundWindow.return_value = 999
    user.IsIconic.return_value = True
    res_min = arrow.press(1, 400)
    assert res_min['focused'] is False and res_min['minimized'] is True and res_min['windowState'] == 'minimized'
    arrow.release()

# 3. Falha parcial no PostMessageW em diagonal: tenta WM_KEYUP da primeira tecla e nao deixa heldDirection sujo
user.IsIconic.return_value = False
user.PostMessageW.reset_mock()
user.PostMessageW.side_effect = [True, False, True]  # 1o keydown ok, 2o keydown falha, keyup limpeza ok
with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'), \
     patch('walker_input.ctypes.get_last_error', return_value=5):
    res_fail = arrow.press(4, 400)
    assert res_fail['success'] is False
    assert '5' in res_fail['error']
    assert res_fail['heldDirection'] is None
    assert arrow.held is None
    sent_msgs = [c.args[1] for c in user.PostMessageW.call_args_list]
    assert 0x0101 in sent_msgs, 'WM_KEYUP de limpeza precisa ser enviado para tecla que ja recebeu WM_KEYDOWN'

# 4. _release_keys nao aborta a segunda tecla se a primeira falhar
user.PostMessageW.reset_mock()
user.PostMessageW.side_effect = [False, True]
res_rel = {'pid': 42, 'eventsSent': 0}
arrow._release_keys(77, specs, res_rel)
assert user.PostMessageW.call_count == 2
assert res_rel['eventsSent'] == 1

# 5. dispatch com --release-direction usa MapVirtualKeyW no lParam do WM_KEYUP
user.PostMessageW.reset_mock()
user.PostMessageW.side_effect = None
user.PostMessageW.return_value = True
user.MapVirtualKeyW.reset_mock()
user.MapVirtualKeyW.side_effect = lambda vk, mode: {0x27: 0x55}.get(vk, 0)
with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'):
    args_rel = walker.SimpleNamespace(
        pid=42, direction=None, release_direction=1, click=None,
        click_tile=None, attack_tile=None, talk=None, potion=None,
    )
    res_rel_dir = walker.dispatch(args_rel, (user, kernel, walker.configure_user(user)))
    assert res_rel_dir['success'] is True
    assert user.MapVirtualKeyW.called
    msg_up = user.PostMessageW.call_args_list[-1].args
    assert msg_up[1] == 0x0101
    assert ((msg_up[3] >> 16) & 0xFF) == 0x55
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('input-sink e chain-adapter propagam focused, minimized e windowState sem contaminar proximo envio', async () => {
  const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');

  let call = 0;
  const sink = createLiveSink({
    pid: 1234,
    persistent: false,
    execFileImpl: (_exe, _args, _opts, cb) => {
      call += 1;
      if (call === 1) {
        return cb(null, JSON.stringify({
          success: false, transient: true, error: 'PostMessageW rejeitado: Win32 error 5.',
          minimized: false, focused: false, windowState: 'background',
        }), '');
      }
      return cb(null, JSON.stringify({
        success: true, transport: 'PostMessageW', eventsSent: 2,
        minimized: false, focused: true, windowState: 'focused',
      }), '');
    },
  });

  const adapter = await openChainAdapter({
    pid: 1234,
    provider: { start() {}, stop() {} },
    sink,
    now: () => 10000,
  });

  const failAck = await adapter.command('walk', 1);
  assert.equal(failAck.delivered, false);
  assert.equal(failAck.transient, true);
  assert.equal(failAck.focused, false);
  assert.equal(failAck.minimized, false);
  assert.equal(failAck.windowState, 'background');
  assert.match(failAck.error, /Win32 error 5/);

  const okAck = await adapter.command('walk', 1);
  assert.equal(okAck.delivered, true);
  assert.equal(okAck.focused, true);
  assert.equal(okAck.minimized, false);
  assert.equal(okAck.windowState, 'focused');
  assert.equal(okAck.error, undefined);
});

test('window_state_fields: fallbacks SW_SHOWMINIMIZED, rect 0x0 e !IsWindowVisible sem falsos positivos', () => {
  const script = String.raw`
import sys, ctypes
from unittest.mock import Mock
sys.path.insert(0, 'tools')
import walker_input as walker

def make_user(iconic=False, vis=True, rect=(0, 0, 800, 600), show_cmd=1, fg=999):
    u = Mock()
    walker.configure_user(u)
    u.IsIconic.return_value = iconic
    u.IsWindowVisible.return_value = vis
    u.GetForegroundWindow.return_value = fg
    def fill_rect(hwnd, r_ptr):
        r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
        r.left, r.top, r.right, r.bottom = rect
        return True
    def fill_wp(hwnd, wp_ptr):
        wp = ctypes.cast(wp_ptr, ctypes.POINTER(walker.WINDOWPLACEMENT)).contents
        wp.showCmd = show_cmd
        return True
    u.GetClientRect.side_effect = fill_rect
    u.GetWindowPlacement.side_effect = fill_wp
    return u

# 1. Background normal visivel nunca vira minimized
u_bg = make_user()
st_bg = walker.window_state_fields(u_bg, 77)
assert st_bg == {'minimized': False, 'focused': False, 'windowState': 'background'}, st_bg

# 2. Mocks parciais nao configurados nao geram falso minimized=True
u_partial = Mock()
u_partial.IsIconic.return_value = False
u_partial.GetForegroundWindow.return_value = 999
assert walker.window_state_fields(u_partial, 77) == {'minimized': False, 'focused': False, 'windowState': 'background'}

# 3. Fallback GetWindowPlacement showCmd == 2 (SW_SHOWMINIMIZED) com IsIconic == False
st_wp = walker.window_state_fields(make_user(iconic=False, show_cmd=2), 77)
assert st_wp == {'minimized': True, 'focused': False, 'windowState': 'minimized'}, st_wp

# 4. Fallback GetClientRect 0x0 com IsIconic == False
st_rect = walker.window_state_fields(make_user(iconic=False, rect=(0, 0, 0, 0)), 77)
assert st_rect == {'minimized': True, 'focused': False, 'windowState': 'minimized'}, st_rect

# 5. Fallback IsWindowVisible == False com IsIconic == False
st_vis = walker.window_state_fields(make_user(iconic=False, vis=False), 77)
assert st_vis == {'minimized': True, 'focused': False, 'windowState': 'minimized'}, st_vis
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('HeldArrow: cancela repeat_timer na troca de direcao, na expiracao e ao minimizar', () => {
  const script = String.raw`
import sys, time, ctypes
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker

user = Mock()
walker.configure_user(user)
user.IsWindow.return_value = True
user.IsIconic.return_value = False
user.IsWindowVisible.return_value = True
user.GetForegroundWindow.return_value = 999
user.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
user.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance'), 12)[1]
def fill_rect(hwnd, r_ptr):
    r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
    r.left, r.top, r.right, r.bottom = 0, 0, 800, 600
    return True
user.GetClientRect.side_effect = fill_rect
user.PostMessageW.return_value = True
kernel = Mock()
arrow = walker.HeldArrow(42, (user, kernel, walker.configure_user(user)))

with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'):
    timers = []
    class FakeTimer:
        def __init__(self, interval, fn):
            self.interval = interval
            self.fn = fn
            self.daemon = False
            self.started = False
            self.cancelled = False
            timers.append(self)
        def start(self):
            self.started = True
        def cancel(self):
            self.cancelled = True
        def fire(self):
            if not self.cancelled:
                self.fn()

    with patch('walker_input.threading.Timer', FakeTimer):
        # 1. Inicia hold para Leste (dir=1 -> VK_RIGHT 0x27) com repeat 20ms
        arrow.press(1, 500, repeat_ms=20)
        expire_1 = arrow.timer
        repeat_1 = arrow.repeat_timer
        assert expire_1 is not None and repeat_1 is not None
        assert expire_1.started and repeat_1.started

        # 2. Troca para Sul (dir=2 -> VK_DOWN 0x28): ambos os timers anteriores cancelam antes dos novos
        arrow.press(2, 120, repeat_ms=20)
        expire_2 = arrow.timer
        repeat_2 = arrow.repeat_timer
        assert expire_1.cancelled and repeat_1.cancelled
        assert expire_2 is not None and repeat_2 is not None
        assert repeat_1 is not repeat_2

        # Invocar _repeat com timer antigo nao pode emitir VK_RIGHT nem reagendar
        user.PostMessageW.reset_mock()
        arrow._repeat(repeat_1)
        assert user.PostMessageW.call_count == 0
        assert arrow.repeat_timer is repeat_2

        # 3. Minimizar durante hold ativo: proximo disparo de _repeat cancela repeat_timer
        #    mas preserva arrow.timer de expiracao; expiracao solta a tecla com WM_KEYUP.
        user.IsIconic.return_value = True
        repeat_2.fire()
        assert arrow.repeat_timer is None
        assert arrow.timer is expire_2
        assert arrow.held is not None
        assert user.PostMessageW.call_count == 0

        expire_2.fire()
        assert arrow.held is None
        assert arrow.timer is None
        assert arrow.repeat_timer is None
        up_msgs = [c.args[1] for c in user.PostMessageW.call_args_list]
        assert 0x0101 in up_msgs, f'WM_KEYUP esperado na expiracao: {up_msgs}'

        # 4. Novo press ja minimizado: nao agenda repeat_timer, mas agenda expiracao funcional
        res_min = arrow.press(1, 200, repeat_ms=20)
        assert res_min['minimized'] is True
        assert arrow.repeat_timer is None
        assert arrow.timer is not None
        arrow.timer.fire()
        assert arrow.held is None
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('chain-adapter anexa minimized, focused e windowState ao erro lancado em falha nao-transiente de walk', async () => {
  const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');

  const sink = createLiveSink({
    pid: 1234,
    persistent: false,
    execFileImpl: (_exe, _args, _opts, cb) => cb(null, JSON.stringify({
      success: false,
      error: 'PostMessageW rejeitado: Win32 error 5.',
      minimized: true,
      focused: false,
      windowState: 'minimized',
    }), ''),
  });

  const adapter = await openChainAdapter({
    pid: 1234,
    provider: { start() {}, stop() {} },
    sink,
    now: () => 10000,
  });
  const faults = [];
  adapter.on('fault', err => faults.push(err));

  await assert.rejects(
    () => adapter.command('walk', 1),
    err => err.message === 'PostMessageW rejeitado: Win32 error 5.'
      && err.minimized === true
      && err.focused === false
      && err.windowState === 'minimized',
  );
  assert.equal(faults.length, 1);
  assert.equal(faults[0].minimized, true);
  assert.equal(faults[0].focused, false);
  assert.equal(faults[0].windowState, 'minimized');
});

test('window_details aceita 0x0 minimizado por GetWindowPlacement/GetWindowRect offscreen e rejeita visivel 0x0 restaurado', () => {
  const script = String.raw`
import sys, ctypes
from unittest.mock import Mock
sys.path.insert(0, 'tools')
import walker_input as walker

def base_user(rect=(0, 0, 0, 0), iconic=False, vis=True, show_cmd=1, wrect=(0, 0, 800, 600)):
    u = Mock()
    walker.configure_user(u)
    u.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
    u.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance'), 12)[1]
    u.IsIconic.return_value = iconic
    u.IsWindowVisible.return_value = vis
    def fill_crect(hwnd, r_ptr):
        r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
        r.left, r.top, r.right, r.bottom = rect
        return True
    def fill_wrect(hwnd, r_ptr):
        r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
        r.left, r.top, r.right, r.bottom = wrect
        return True
    def fill_wp(hwnd, wp_ptr):
        wp = ctypes.cast(wp_ptr, ctypes.POINTER(walker.WINDOWPLACEMENT)).contents
        wp.showCmd = show_cmd
        return True
    u.GetClientRect.side_effect = fill_crect
    u.GetWindowRect.side_effect = fill_wrect
    u.GetWindowPlacement.side_effect = fill_wp
    return u

# 1. IsIconic=False, mas GetWindowPlacement showCmd=2 (SW_SHOWMINIMIZED): aceita 0x0
assert walker.window_details(base_user(show_cmd=2), 77, 42) == ('PokeAlliance', 0, 0)

# 2. IsIconic=False, mas GetWindowRect offscreen (-32000, -32000): aceita 0x0
assert walker.window_details(base_user(wrect=(-32000, -32000, -31840, -31972)), 77, 42) == ('PokeAlliance', 0, 0)

# 3. Janela visivel e restaurada com rect 0x0 sem sinais de minimizado continua rejeitada
try:
    walker.window_details(base_user(), 77, 42)
    raise AssertionError('deveria rejeitar janela visivel restaurada 0x0')
except ValueError as err:
    assert 'Dimensoes do cliente invalidas' in str(err), str(err)
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('HeldArrow: transicao de foco/minimizado em press e _repeat solta e envia WM_KEYDOWN limpo sem 0x40000000', () => {
  const script = String.raw`
import sys, ctypes
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker

class FakeTimer:
    def __init__(self, delay, fn):
        self.fn = fn
        self.cancelled = False
    def start(self): pass
    def cancel(self): self.cancelled = True
    def fire(self):
        if not self.cancelled: self.fn()

user = Mock()
walker.configure_user(user)
user.IsWindow.return_value = True
user.IsIconic.return_value = False
user.IsWindowVisible.return_value = True
user.GetForegroundWindow.return_value = 999  # background
user.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
user.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance'), 12)[1]
def fill_rect(hwnd, r_ptr):
    r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
    r.left, r.top, r.right, r.bottom = 0, 0, 800, 600
    return True
user.GetClientRect.side_effect = fill_rect
user.PostMessageW.return_value = True
kernel = Mock()
arrow = walker.HeldArrow(42, (user, kernel, walker.configure_user(user)))

with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'), \
     patch('walker_input.threading.Timer', FakeTimer):
    # 1. Inicia hold em background
    r1 = arrow.press(1, 400, repeat_ms=20)
    assert r1['windowState'] == 'background' and r1['windowStateChanged'] is False

    # 2. Mesma direcao em transicao background -> focused: precisa WM_KEYUP + WM_KEYDOWN limpo (bit 30 = 0)
    user.PostMessageW.reset_mock()
    user.GetForegroundWindow.return_value = 77
    r2 = arrow.press(1, 400, repeat_ms=20)
    assert r2['windowState'] == 'focused' and r2['windowStateChanged'] is True
    calls2 = [(c.args[1], c.args[3] & 0x40000000) for c in user.PostMessageW.call_args_list]
    assert calls2 == [(0x0101, 0x40000000), (0x0100, 0)], f'press background->focused incorreto: {calls2}'

    # 3. Transicao focused -> background durante _repeat: envia WM_KEYUP + WM_KEYDOWN limpo (sem 0x40000000)
    user.PostMessageW.reset_mock()
    user.GetForegroundWindow.return_value = 999
    arrow.repeat_timer.fire()
    calls3 = [(c.args[1], c.args[3] & 0x40000000) for c in user.PostMessageW.call_args_list]
    assert calls3 == [(0x0101, 0x40000000), (0x0100, 0)], f'_repeat focused->background incorreto: {calls3}'
    assert arrow.held_window_state == 'background'

    # 4. Transicao minimized -> focused em press na mesma direcao: envia WM_KEYUP + WM_KEYDOWN limpo
    user.IsIconic.return_value = True
    r4 = arrow.press(1, 400, repeat_ms=20)
    assert r4['windowState'] == 'minimized' and r4['windowStateChanged'] is True
    user.PostMessageW.reset_mock()
    user.IsIconic.return_value = False
    user.GetForegroundWindow.return_value = 77
    r5 = arrow.press(1, 400, repeat_ms=20)
    assert r5['windowState'] == 'focused' and r5['windowStateChanged'] is True
    calls5 = [(c.args[1], c.args[3] & 0x40000000) for c in user.PostMessageW.call_args_list]
    assert calls5 == [(0x0101, 0x40000000), (0x0100, 0)], f'press minimized->focused incorreto: {calls5}'
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('input-sink e chain-adapter propagam windowStateChanged no ACK de walk', async () => {
  const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');

  const sink = createLiveSink({
    pid: 1234,
    persistent: false,
    execFileImpl: (_exe, _args, _opts, cb) => cb(null, JSON.stringify({
      success: true, transport: 'PostMessageW', eventsSent: 2,
      minimized: false, focused: true, windowState: 'focused', windowStateChanged: true,
    }), ''),
  });
  const adapter = await openChainAdapter({
    pid: 1234,
    provider: { start() {}, stop() {} },
    sink,
    now: () => 10000,
  });
  const ack = await adapter.command('walk', 1);
  assert.equal(ack.delivered, true);
  assert.equal(ack.windowStateChanged, true);
  assert.equal(ack.windowState, 'focused');
});

test('HeldArrow Bloqueante #3: preserva windowStateChanged em troca A->B->A e apos release/expire em _repeat', () => {
  const script = String.raw`
import sys, ctypes
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker

class FakeTimer:
    def __init__(self, delay, fn):
        self.fn = fn
        self.cancelled = False
    def start(self): pass
    def cancel(self): self.cancelled = True
    def fire(self):
        if not self.cancelled: self.fn()

user = Mock()
walker.configure_user(user)
user.IsWindow.return_value = True
user.IsIconic.return_value = False
user.IsWindowVisible.return_value = True
user.GetForegroundWindow.return_value = 999  # background
user.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
user.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance'), 12)[1]
def fill_rect(hwnd, r_ptr):
    r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
    r.left, r.top, r.right, r.bottom = 0, 0, 800, 600
    return True
user.GetClientRect.side_effect = fill_rect
user.PostMessageW.return_value = True
kernel = Mock()
arrow = walker.HeldArrow(42, (user, kernel, walker.configure_user(user)))

with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'), \
     patch('walker_input.threading.Timer', FakeTimer):
    # Cenario 1: press(background) -> _repeat(focused) -> _repeat(background) -> press(background) -> press(background)
    r1 = arrow.press(1, 400, repeat_ms=20)
    assert r1['windowState'] == 'background' and r1['windowStateChanged'] is False

    user.GetForegroundWindow.return_value = 77   # focused
    arrow.repeat_timer.fire()
    user.GetForegroundWindow.return_value = 999  # voltou para background
    arrow.repeat_timer.fire()

    r2 = arrow.press(1, 400, repeat_ms=20)
    assert r2['windowState'] == 'background'
    assert r2['windowStateChanged'] is True, f'esperado True apos A->B->A em _repeat: {r2}'

    r3 = arrow.press(1, 400, repeat_ms=20)
    assert r3['windowStateChanged'] is False, f'esperado False no press seguinte sem transicao: {r3}'

    # Cenario 2: press(background) -> _repeat(minimized) -> release()/expire() -> press(background) -> press(background)
    user.IsIconic.return_value = True
    arrow.repeat_timer.fire()
    assert arrow.repeat_timer is None
    arrow.timer.fire()  # expire() / release()
    assert arrow.held is None

    user.IsIconic.return_value = False
    user.GetForegroundWindow.return_value = 999
    r4 = arrow.press(1, 400, repeat_ms=20)
    assert r4['windowState'] == 'background'
    assert r4['windowStateChanged'] is True, f'esperado True apos _repeat(minimized)+expire: {r4}'

    r5 = arrow.press(1, 400, repeat_ms=20)
    assert r5['windowStateChanged'] is False, f'esperado False apos limpeza de pending_state_change: {r5}'
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('resolve_tile_point usa viewport_file, escala proporcionalmente e faz fallback sem arquivo', () => {
  const script = `
import os, sys, tempfile
sys.path.insert(0, 'tools')
import walker_input

vp_path = os.path.join('local-data', 'keyboard-combat.json')
# Dimensao exata do viewport: centerX=959, centerY=404, tileSize=72.36
x0, y0 = walker_input.resolve_tile_point(1, 0, 0, viewport_file=vp_path, width=1920, height=1009)
assert (x0, y0) == (959, 404), (x0, y0)
x1, y1 = walker_input.resolve_tile_point(1, 1, -1, viewport_file=vp_path, width=1920, height=1009)
assert (x1, y1) == (round(959 + 72.36), round(404 - 72.36)), (x1, y1)

# Escala proporcional (metade da largura)
xs, ys = walker_input.resolve_tile_point(1, 1, 0, viewport_file=vp_path, width=960, height=504)
assert xs == round(959 * 0.5 + 72.36 * 0.5), xs

# Fallback quando viewport_file e None, ausente ou invalido
xf, yf = walker_input.resolve_tile_point(1, 2, -1, viewport_file=None, width=800, height=600)
assert (xf, yf) == (400 + 64, 300 - 32), (xf, yf)
xm, ym = walker_input.resolve_tile_point(1, 1, 1, viewport_file='nao-existe.json', width=800, height=600)
assert (xm, ym) == (432, 332), (xm, ym)
with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as tf:
    tf.write('{bad json')
    bad_path = tf.name
try:
    xb, yb = walker_input.resolve_tile_point(1, -1, 2, viewport_file=bad_path, width=800, height=600)
    assert (xb, yb) == (368, 364), (xb, yb)
finally:
    os.unlink(bad_path)
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('dispatch recusa click-tile e attack-tile quando a janela esta minimizada', () => {
  const script = `
import ctypes, sys
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
sys.path.insert(0, 'tools')
import walker_input

def make_user():
    user = MagicMock()
    user.IsIconic.return_value = True
    user.GetForegroundWindow.return_value = 77
    user.IsWindowVisible.return_value = False
    user.PostMessageW.return_value = 1
    user.GetWindowTextW.side_effect = lambda hwnd, buf, n: setattr(buf, 'value', 'PokeAlliance') or 12
    def get_client_rect(hwnd, rect_ptr):
        rect = ctypes.cast(rect_ptr, ctypes.POINTER(ctypes.wintypes.RECT)).contents
        rect.left = rect.top = rect.right = rect.bottom = 0
        return 1
    user.GetClientRect.side_effect = get_client_rect
    return user

kernel = MagicMock()
for flag in ('click_tile', 'attack_tile'):
    user = make_user()
    args = SimpleNamespace(
        pid=1234, direction=None, release_direction=None, probe=False, focus=False,
        click=None, talk=None, potion=None, daemon=False, viewport_file=None,
        click_tile=[1, 0] if flag == 'click_tile' else None,
        attack_tile=[1, 0] if flag == 'attack_tile' else None,
    )
    with patch('walker_input.validate_process'), \\
         patch('walker_input.find_window', return_value=101), \\
         patch('walker_input.window_details', return_value=('PokeAlliance', 0, 0)):
        res = walker_input.dispatch(args, windows=(user, kernel, ctypes.WINFUNCTYPE(ctypes.c_bool)))
    assert res['success'] is False, res
    assert 'minimizada' in res['error'].lower(), res
    assert user.PostMessageW.call_count == 0, res
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', script], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('input-sink passa --viewport-file em clickTile e attackTile', () => {
  const path = require('node:path');
  const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
  const calls = [];
  const sink = createLiveSink({
    pid: 4242,
    persistent: false,
    viewportFile: 'C:\\fake\\keyboard-combat.json',
    spawnSyncImpl: (_cmd, args) => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ success: true }), stderr: '' };
    },
  });
  const r1 = sink.clickTile(1, -2);
  const r2 = sink.attackTile(-1, 3);
  assert.equal(r1.accepted, true);
  assert.equal(r2.accepted, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('--click-tile'));
  assert.ok(calls[0].includes('--viewport-file'));
  assert.ok(calls[0].includes('C:\\fake\\keyboard-combat.json'));
  assert.ok(calls[1].includes('--attack-tile'));
  assert.ok(calls[1].includes('--viewport-file'));
  const defaultSink = createLiveSink({
    pid: 4242,
    persistent: false,
    spawnSyncImpl: (_cmd, args) => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ success: true }), stderr: '' };
    },
  });
  defaultSink.clickTile(0, 0);
  const idx = calls[2].indexOf('--viewport-file');
  assert.notEqual(idx, -1);
  assert.ok(calls[2][idx + 1].endsWith(path.join('local-data', 'keyboard-combat.json')));
});

test('chain-adapter.getSnapshot expoe healthPercent na raiz e normaliza roster/ownPokemon/wildCount', async () => {
  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
  let emit = null;
  const adapter = await openChainAdapter({
    pid: 1234,
    now: () => 1050,
    provider: { start(cb) { emit = cb; }, stop() {} },
    sink: { close() {} },
  });
  emit({
    sampledAtMs: 1000,
    player: { id: 10, name: 'Ash', hp: 82, pos: { x: 100, y: 200, z: 7 } },
    creaturesAvailable: true,
    creatures: [
      { id: (8 << 28) + 1, name: 'Pikachu', hp: 65, pos: { x: 101, y: 200, z: 7 }, type: 0 },
      { id: 2001, name: 'Rattata', hp: 100, pos: { x: 102, y: 200, z: 7 }, type: 1 },
      { id: 2002, name: 'Pidgey', hp: 0, pos: { x: 103, y: 200, z: 7 }, type: 1 },
    ],
  });
  const snap1 = adapter.getSnapshot();
  assert.equal(snap1.healthPercent, 82);
  assert.equal(snap1.telemetry.healthPercent, 82);
  assert.equal(snap1.telemetry.playerId, 10);
  assert.equal(snap1.telemetry.pokemonName, 'Pikachu');
  assert.deepEqual(snap1.telemetry.ownPokemon, { name: 'Pikachu', healthPercent: 65, pos: { x: 101, y: 200, z: 7 } });
  assert.ok(Array.isArray(snap1.telemetry.roster));
  assert.equal(snap1.telemetry.roster.length, 1);
  assert.equal(snap1.telemetry.wildCount, 1);

  emit({ sampledAtMs: 1100, player: null, creaturesAvailable: false, creatures: null });
  const snap2 = adapter.getSnapshot();
  assert.equal(snap2.healthPercent, null);
  assert.ok(Array.isArray(snap2.telemetry.roster));
  assert.equal(snap2.telemetry.roster.length, 0);
  assert.equal(snap2.telemetry.ownPokemon, null);
  assert.equal(snap2.telemetry.pokemonName, null);
  assert.equal(snap2.telemetry.playerId, null);
  assert.equal(snap2.telemetry.wildCount, 0);
  await adapter.close();
});

test('executable-profile expoe creatureChainRva 0x3a2f940 para b2d5c5ea; chain-adapter normaliza Diglett type=3 e canAttack norte', async () => {
  const { creatureChainRvaFor } = require('../reconstruction/executable-profile.cjs');
  assert.equal(
    creatureChainRvaFor('b2d5c5eafdf1e59a39e6e4f431c51e793e35a47c4c5dda54200f9ada4cc14583'),
    '0x3a2f940'
  );

  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
  let emit = null;
  const adapter = await openChainAdapter({
    pid: 10472,
    now: () => 2050,
    provider: { start(cb) { emit = cb; }, stop() {} },
    sink: { close() {} },
  });
  emit({
    sampledAtMs: 2000,
    player: { id: 268442202, name: 'Peganapicaa', hp: 100, pos: { x: 956, y: 1404, z: 6 } },
    creaturesAvailable: true,
    creatures: [
      { id: 0x404ac3f8, name: 'Diglett', hp: 100, pos: { x: 956, y: 1406, z: 6 }, type: 3, struct_va: '0x1cb1637f030' },
      { id: 0x40000111, name: 'Golbat', hp: 100, pos: { x: 957, y: 1404, z: 6 }, type: 1, canAttack: false, struct_va: '0x1cb1637f200' },
      { id: 0x40000112, name: 'Zubat', hp: 0, pos: { x: 958, y: 1404, z: 6 }, type: 1, canAttack: false, struct_va: '0x1cb1637f400' },
    ],
  });
  const snap = adapter.getSnapshot();
  assert.deepEqual(snap.telemetry.ownPokemon, { name: 'Diglett', healthPercent: 100, pos: { x: 956, y: 1406, z: 6 } });
  assert.equal(snap.telemetry.creatures[0].ownPokemon, true);
  assert.equal(snap.telemetry.creatures[1].canAttack, true, 'monstro vivo de struct_va olhando ao Norte deve ficar atacavel');
  assert.equal(snap.telemetry.creatures[2].canAttack, false, 'monstro morto com hp 0 nao deve ficar atacavel');
  assert.equal(snap.telemetry.wildCount, 1);
  await adapter.close();

  const pyScript = `
import struct, sys
from pathlib import Path
sys.path.insert(0, str(Path('tools').resolve()))
import chain_sampler as cs

blk = bytearray(0x180)
struct.pack_into('<iih', blk, cs.CREATURE_POS, 957, 1404, 6)
struct.pack_into('<I', blk, cs.CREATURE_ID, 0x40000222)
blk[cs.CREATURE_HP] = 100
blk[cs.CREATURE_CANATTACK] = 0  # direcao Norte = 0
blk[cs.CREATURE_TYPE] = 1
heap_ptr = 0x20000000
heap_bytes = b'Shiny Electabuzz\\x00'
struct.pack_into('<QQQ', blk, cs.CREATURE_NAME, heap_ptr, 0, len(b'Shiny Electabuzz'))
# Corrigir campos SSO MSVC x64: +0x10 = length, +0x18 = capacity (>=16)
struct.pack_into('<QQQQ', blk, cs.CREATURE_NAME, heap_ptr, 0, len(b'Shiny Electabuzz'), 31)

mem = {0x10000000: bytes(blk), heap_ptr: heap_bytes}
read = lambda va, n: mem.get(va, b'')[:n]
ent = cs.read_creature(read, 0x10000000)
assert ent['name'] == 'Shiny Electabuzz', ent
assert ent['canAttack'] is True, ent
assert ent['ownPokemon'] is False, ent

blk2 = bytearray(0x180)
struct.pack_into('<iih', blk2, cs.CREATURE_POS, 956, 1406, 6)
struct.pack_into('<I', blk2, cs.CREATURE_ID, 0x404ac3f8)
blk2[cs.CREATURE_HP] = 100
blk2[cs.CREATURE_CANATTACK] = 0
blk2[cs.CREATURE_TYPE] = 3
u8 = 'Nidoran♀'.encode('utf-8')
blk2[cs.CREATURE_NAME:cs.CREATURE_NAME+len(u8)] = u8
struct.pack_into('<QQ', blk2, cs.CREATURE_NAME + 0x10, len(u8), 15)
mem[0x10001000] = bytes(blk2)
ent2 = cs.read_creature(read, 0x10001000)
assert ent2['name'] == 'Nidoran♀', ent2
assert ent2['ownPokemon'] is True, ent2
assert ent2['canAttack'] is False, ent2

blk3 = bytearray(0x180)
struct.pack_into('<iih', blk3, cs.CREATURE_POS, 958, 1404, 6)
struct.pack_into('<I', blk3, cs.CREATURE_ID, 0x40000223)
blk3[cs.CREATURE_HP] = 100
blk3[cs.CREATURE_TYPE] = 1
struct.pack_into('<QQQQ', blk3, cs.CREATURE_NAME, 0x41424344, 0, 20, 31)
mem[0x10002000] = bytes(blk3)
ent3 = cs.read_creature(read, 0x10002000)
assert ent3['name'] is None, ent3
assert ent3['canAttack'] is True, ent3

blk4 = bytearray(0x180)
struct.pack_into('<iih', blk4, cs.CREATURE_POS, 959, 1404, 6)
struct.pack_into('<I', blk4, cs.CREATURE_ID, 0x40000224)
blk4[cs.CREATURE_HP] = 100
blk4[cs.CREATURE_TYPE] = 1
struct.pack_into('<QQQQ', blk4, cs.CREATURE_NAME, 0x41424344, 0, 0, 31)
mem[0x10003000] = bytes(blk4)
ent4 = cs.read_creature(read, 0x10003000)
assert ent4['name'] is None, ent4
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', pyScript], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('order_tile envia WM_MBUTTONDOWN/UP no ponto calibrado, rejeita minimizado e chain-adapter roteia order sem fault quando minimizado', async () => {
  const pyOrder = `
import os, sys, ctypes
from types import SimpleNamespace
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker

user = Mock()
walker.configure_user(user)
user.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
user.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance - Char'), 19)[1]
user.IsWindow.return_value = True
user.IsIconic.return_value = False
user.IsWindowVisible.return_value = True
user.GetForegroundWindow.return_value = 999
def fill_rect(hwnd, r_ptr):
    r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
    r.left, r.top, r.right, r.bottom = 0, 0, 1920, 1009
    return True
user.GetClientRect.side_effect = fill_rect
user.PostMessageW.return_value = True
kernel = Mock()

with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'):
    res = walker.dispatch(SimpleNamespace(
        pid=42, direction=None, release_direction=None, probe=False, focus=False,
        click=None, click_tile=None, attack_tile=None, order_tile=(1, -1),
        viewport_file=os.path.join('local-data', 'keyboard-combat.json'),
        talk=None, potion=None,
    ), windows=(user, kernel, walker.configure_user(user)))
    assert res['success'] is True, res
    assert res['pointerEventsSent'] == 3, res
    assert res['click'] == {'x': round(959 + 72.36), 'y': round(404 - 72.36), 'dx': 1, 'dy': -1}, res
    msgs = [c.args[1] for c in user.PostMessageW.call_args_list]
    assert msgs == [0x0200, 0x0207, 0x0208], msgs
    assert user.PostMessageW.call_args_list[1].args[2] == 0x0010

    user.IsIconic.return_value = True
    res_min = walker.dispatch(SimpleNamespace(
        pid=42, direction=None, release_direction=None, probe=False, focus=False,
        click=None, click_tile=None, attack_tile=None, order_tile=(1, 0),
        viewport_file=os.path.join('local-data', 'keyboard-combat.json'),
        talk=None, potion=None,
    ), windows=(user, kernel, walker.configure_user(user)))
    assert res_min['success'] is False and 'minimizada' in res_min['error'], res_min
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', pyOrder], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);

  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
  let providerCb = null;
  const orderCalls = [];
  let minimizedMode = false;
  const adapter = await openChainAdapter({
    pid: 42,
    provider: { start(cb) { providerCb = cb; }, stop() {} },
    sink: {
      releaseWalk: async () => true,
      orderTile(dx, dy) {
        orderCalls.push({ dx, dy });
        return minimizedMode
          ? { accepted: false, minimized: true, error: 'Janela minimizada' }
          : { accepted: true, queuedAtMs: 55 };
      },
    },
    now: () => 10000,
  });
  const faults = [];
  adapter.on('fault', err => faults.push(err));
  providerCb({ seq: 1, sampledAtMs: 10000, player: { id: 1, name: 'Char', pos: { x: 100, y: 200, z: 7 }, hp: 100 } });
  assert.ok(adapter.supportedCommands.includes('order'));

  const ok = await adapter.command('order', { pos: { x: 102, y: 199, z: 7 } });
  assert.equal(ok.delivered, true);
  assert.deepEqual(orderCalls, [{ dx: 2, dy: -1 }]);

  minimizedMode = true;
  const minAck = await adapter.command('order', { pos: { x: 101, y: 200, z: 7 } });
  assert.equal(minAck.delivered, false);
  assert.equal(minAck.transient, true);
  assert.equal(faults.length, 0);
  await adapter.close();
});

test('viewport map bounds: attack_tile e order_tile recusam tiles fora da area visivel com outOfViewport e chain-adapter trata sem fault', async () => {
  const pyBounds = `
import os, sys, ctypes
from types import SimpleNamespace
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker

user = Mock()
walker.configure_user(user)
user.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
user.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance - Char'), 19)[1]
user.IsWindow.return_value = True
user.IsIconic.return_value = False
user.IsWindowVisible.return_value = True
user.GetForegroundWindow.return_value = 999
def fill_rect(hwnd, r_ptr):
    r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
    r.left, r.top, r.right, r.bottom = 0, 0, 1920, 1009
    return True
user.GetClientRect.side_effect = fill_rect
user.PostMessageW.return_value = True
kernel = Mock()

with patch('walker_input.find_window', return_value=77), patch('walker_input.validate_process'):
    vp = os.path.join('local-data', 'keyboard-combat.json')
    res_atk = walker.dispatch(SimpleNamespace(
        pid=42, direction=None, release_direction=None, probe=False, focus=False,
        click=None, click_tile=None, attack_tile=(0, 6), order_tile=None,
        viewport_file=vp, talk=None, potion=None,
    ), windows=(user, kernel, walker.configure_user(user)))
    assert res_atk['success'] is False, res_atk
    assert res_atk.get('outOfViewport') is True, res_atk
    assert res_atk['pointerEventsSent'] == 0, res_atk

    res_ord = walker.dispatch(SimpleNamespace(
        pid=42, direction=None, release_direction=None, probe=False, focus=False,
        click=None, click_tile=None, attack_tile=None, order_tile=(0, -6),
        viewport_file=vp, talk=None, potion=None,
    ), windows=(user, kernel, walker.configure_user(user)))
    assert res_ord['success'] is False, res_ord
    assert res_ord.get('outOfViewport') is True, res_ord
    assert res_ord['pointerEventsSent'] == 0, res_ord
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', pyBounds], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);

  const { openChainAdapter } = require('../reconstruction/telemetry/chain-adapter.cjs');
  let providerCb = null;
  const orderCalls = [];
  const adapter = await openChainAdapter({
    pid: 42,
    provider: { start(cb) { providerCb = cb; }, stop() {} },
    sink: {
      releaseWalk: async () => true,
      attackTile() { return { accepted: false, outOfViewport: true, error: 'Tile fora do mapa' }; },
      orderTile(dx, dy) {
        orderCalls.push({ dx, dy });
        if (Math.abs(dy) > 5) return { accepted: false, outOfViewport: true, error: 'Tile fora do mapa' };
        return { accepted: true, queuedAtMs: 99 };
      },
    },
    now: () => 10000,
  });
  const faults = [];
  adapter.on('fault', err => faults.push(err));
  providerCb({ seq: 1, sampledAtMs: 10000, player: { id: 1, name: 'Char', pos: { x: 100, y: 200, z: 7 }, hp: 100 } });

  const atkOob = await adapter.command('attack', { pos: { x: 100, y: 206, z: 7 } });
  assert.equal(atkOob.delivered, false);
  assert.equal(atkOob.transient, true);
  assert.equal(atkOob.outOfViewport, true);

  const ordOob = await adapter.command('order', { pos: { x: 100, y: 206, z: 7 } });
  assert.equal(ordOob.delivered, false);
  assert.equal(ordOob.transient, true);
  assert.equal(ordOob.outOfViewport, true);

  const ordDelta = await adapter.command('order', { pos: { x: 112, y: 201, z: 7 }, dx: 2, dy: 1 });
  assert.equal(ordDelta.delivered, true);
  assert.deepEqual(orderCalls.at(-1), { dx: 2, dy: 1 });
  assert.equal(faults.length, 0);
  await adapter.close();
});

test('resident daemon orderTile preserva heldDirection sem soltar seta e input-sink usa orderTileAsync', async () => {
  const pyDaemonOrder = `
import io, json, sys, ctypes
from unittest.mock import Mock, patch
sys.path.insert(0, 'tools')
import walker_input as walker

user = Mock()
walker.configure_user(user)
user.GetWindowThreadProcessId.side_effect = lambda h, p: (setattr(p._obj, 'value', 42), 1)[1]
user.GetWindowTextW.side_effect = lambda h, b, n: (setattr(b, 'value', 'PokeAlliance - Char'), 19)[1]
user.IsWindow.return_value = True
user.IsIconic.return_value = False
user.IsWindowVisible.return_value = True
user.GetForegroundWindow.return_value = 999
def fill_rect(hwnd, r_ptr):
    r = ctypes.cast(r_ptr, ctypes.POINTER(walker.wintypes.RECT)).contents
    r.left, r.top, r.right, r.bottom = 0, 0, 1920, 1009
    return True
user.GetClientRect.side_effect = fill_rect
user.PostMessageW.return_value = True
user.MapVirtualKeyW.return_value = 0x4D
kernel = Mock()

reqs = [
    json.dumps({'id': 1, 'direction': 1, 'holdMs': 500, 'repeatMs': 0}),
    json.dumps({'id': 2, 'orderTile': [2, 0]}),
    json.dumps({'id': 3, 'orderTile': ['bad', 0]}),
]
fake_in = io.StringIO('\\n'.join(reqs) + '\\n')
fake_out = io.StringIO()
with patch('walker_input.load_windows', return_value=(user, kernel, walker.configure_user(user))), \
     patch('walker_input.find_window', return_value=77), \
     patch('walker_input.validate_process'), \
     patch.object(sys, 'stdin', fake_in), \
     patch.object(sys, 'stdout', fake_out):
    walker.serve(42)

lines = [json.loads(l) for l in fake_out.getvalue().strip().splitlines()]
assert lines[0] == {'ready': True}, lines
assert lines[1]['id'] == 1 and lines[1]['success'] is True and lines[1]['heldDirection'] == 1, lines[1]
assert lines[2]['id'] == 2 and lines[2]['success'] is True and lines[2]['pointerEventsSent'] == 3 and lines[2]['heldDirection'] == 1, lines[2]
assert lines[3]['id'] == 3 and lines[3]['success'] is False, lines[3]
`;
  const run = spawnSync(process.env.PKA_PYTHON || 'python', ['-B', '-c', pyDaemonOrder], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);

  const { createInputSink } = require('../reconstruction/telemetry/input-sink.cjs');
  const { PassThrough } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const writes = [];
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin: {
      write(chunk, cb) {
        writes.push(JSON.parse(chunk));
        cb?.();
        const req = writes.at(-1);
        stdout.write(JSON.stringify({ id: req.id, success: true, pointerEventsSent: 3, heldDirection: 1 }) + '\n');
      },
      end() { child.emit('close'); },
      on() {},
    },
    stdout,
    kill() { child.emit('close'); },
  });
  let spawned = 0;
  const sink = createInputSink({
    mode: 'live',
    pid: 42,
    spawnImpl: () => {
      spawned += 1;
      process.nextTick(() => stdout.write(JSON.stringify({ ready: true }) + '\n'));
      return child;
    },
    execFileImpl: () => { throw Error('fallback nao deve rodar com daemon disponivel'); },
    persistent: true,
    now: () => 1000,
  });
  const res = await sink.orderTileAsync(3, 0);
  assert.equal(spawned, 1);
  assert.equal(res.accepted, true);
  assert.equal(writes[0].orderTile[0], 3);
  assert.equal(writes[0].orderTile[1], 0);
  await sink.close();
});

const asyncActions = [
  ['potionAsync', ['f4'], { potion: 'f4' }, ['--potion', 'f4']],
  ['attackTileAsync', [2, -1], { attackTile: [2, -1] }, ['--attack-tile', '2', '-1']],
  ['clickTileAsync', [-2, 3], { clickTile: [-2, 3] }, ['--click-tile', '-2', '3']],
  ['useWithTileAsync', [' F9 ', 1, 0], { useWithTile: { key: 'F9', dx: 1, dy: 0 } }, ['--use-with-tile', 'F9', '1', '0']],
];

test('acoes assincronas compartilham o daemon e aguardam a resposta anterior', async () => {
  const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
  const { PassThrough, Writable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const writes = [];
  let inFlight = false;
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    assert.equal(inFlight, false);
    const { id, ...payload } = JSON.parse(chunk);
    writes.push(payload);
    inFlight = true;
    setImmediate(() => {
      inFlight = false;
      child.stdout.write(JSON.stringify({ id, success: true, queuedAtMs: 42, heldDirection: 1 }) + '\n');
    });
    done();
  } });
  child.stdin.on('finish', () => child.emit('close'));
  child.kill = () => child.emit('close');
  let spawned = 0;
  const sink = createLiveSink({ pid: 42, persistent: true, viewportFile: 'mapa.json',
    spawnImpl: () => { spawned++; queueMicrotask(() => child.stdout.write('{"ready":true}\n')); return child; },
    execFileImpl: () => assert.fail('daemon disponivel deve processar a acao'),
  });
  try {
    const replies = await Promise.all(asyncActions.map(([method, args]) => sink[method](...args)));
    assert.equal(spawned, 1);
    assert.deepEqual(writes, asyncActions.map(([_method, _args, payload]) => payload.potion
      ? payload : { ...payload, viewportFile: 'mapa.json' }));
    assert.ok(replies.every(reply => reply.accepted && reply.queuedAtMs === 42 && reply.heldDirection === 1));
  } finally { await sink.close(); }
});

test('acoes assincronas usam execFile quando o daemon nao inicia', async () => {
  const { createLiveSink } = require('../reconstruction/telemetry/input-sink.cjs');
  const calls = [];
  let starts = 0;
  const sink = createLiveSink({ pid: 42, persistent: true, viewportFile: 'mapa.json', now: () => 500,
    spawnImpl: () => { starts++; throw Error('daemon indisponivel'); },
    spawnSyncImpl: () => assert.fail('a acao assincrona nao deve chamar spawnSync'),
    execFileImpl(_exe, args, _options, done) {
      calls.push(args.slice(3));
      done(null, '{"success":true}', '');
    },
  });
  try {
    for (const [method, args] of asyncActions) assert.equal((await sink[method](...args)).accepted, true);
    assert.equal(starts, 1);
    assert.deepEqual(calls, asyncActions.map(([_method, _args, payload, flags]) => payload.potion
      ? flags : [...flags, '--viewport-file', 'mapa.json']));
  } finally { await sink.close(); }
});
