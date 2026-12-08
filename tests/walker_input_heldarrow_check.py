"""Check estrutural do HeldArrow/type_text do walker_input.py (sem Win32 real).

Não abre o jogo, não posta tecla: usa um `user` falso que registra as mensagens
postadas. Prova que:
  - `type_text` posta as teclas em RAJADA (todos os WM_CHAR em sequência, sem
    sleep por caractere) e mantém Enter no início/fim;
  - `HeldArrow.reassert()` reposta a(s) WM_KEYDOWN da direção mantida depois de
    um talk (preserva a seta do Walker), e é no-op sem seta mantida.
"""
import os
import sys
import io
import json
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'tools'))
import walker_input as wi  # noqa: E402


class FakeUser:
    def __init__(self):
        self.posted = []

    def PostMessageW(self, hwnd, msg, wparam, lparam):
        self.posted.append((msg, wparam, lparam))
        return True
    PostMessageA = PostMessageW

    def IsWindow(self, hwnd):
        return True

    def GetWindowThreadProcessId(self, hwnd, out):
        # O post_checked valida que o PID do HWND bate com result['pid'] (4242).
        import ctypes
        out._obj.value = 4242
        return 1

    def MapVirtualKeyW(self, vk, flag):
        return 0x1C

    def VkKeyScanW(self, ch):
        return ord(ch) & 0xFF


def build_arrow():
    user = FakeUser()
    kernel = object()
    # HeldArrow.__init__ só guarda as referências; a postagem usa `self.user`.
    arrow = wi.HeldArrow(4242, (user, kernel, object()))
    return arrow, user


def test_type_text_is_atomic_full_word_burst():
    user = FakeUser()
    timeline = []
    orig_post = user.PostMessageW

    def recording_post(hwnd, msg, wparam, lparam):
        timeline.append(('post', msg, wparam))
        return orig_post(hwnd, msg, wparam, lparam)

    user.PostMessageW = recording_post
    user.PostMessageA = recording_post

    def fake_sleep(seconds):
        timeline.append(('sleep', seconds))

    def no_validate():
        return None

    orig_sleep = wi.time.sleep
    orig_env = os.environ.get('PKA_TALK_OPEN_MS')
    wi.time.sleep = fake_sleep
    try:
        os.environ.pop('PKA_TALK_OPEN_MS', None)
        result = {'eventsSent': 0}
        wi.type_text(user, 1, '#s m4', result, validate=no_validate)
        chars = [p for p in user.posted if p[0] == 0x0102]
        enters = [p for p in user.posted if p[0] == 0x0100 or p[0] == 0x0101]
        assert len(chars) == len('#s m4'), 'todos os caracteres em WM_CHAR: %d' % len(chars)
        assert ''.join(chr(p[1] & 0xFF) for p in chars) == '#s m4'
        assert len(enters) == 4, 'Enter abre e fecha (down+up x2): %d' % len(enters)
        assert result.get('delivery') == 'atomic-burst'

        # Dois eventos de Enter, um sleep de 5 ms e uma rajada sem pausas.
        first_char_idx = next(i for i, item in enumerate(timeline) if item[0] == 'post' and item[1] == 0x0102)
        sleeps_before_burst = [item for item in timeline[:first_char_idx] if item[0] == 'sleep']
        sleeps_in_burst = [item for item in timeline[first_char_idx:] if item[0] == 'sleep']
        assert len(sleeps_before_burst) == 1 and abs(sleeps_before_burst[0][1] - 0.005) < 1e-6, (
            'esperava apenas 1 sleep de abertura (5 ms): %r' % sleeps_before_burst
        )
        assert sleeps_in_burst == [], 'nenhum sleep permitido entre primeiro WM_CHAR e Enter final: %r' % sleeps_in_burst

        # PKA_TALK_OPEN_MS=0 -> zero sleeps no disparo inteiro.
        os.environ['PKA_TALK_OPEN_MS'] = '0'
        user.posted.clear()
        timeline.clear()
        result2 = {'eventsSent': 0}
        wi.type_text(user, 1, '!pokestop', result2, validate=no_validate)
        assert [item for item in timeline if item[0] == 'sleep'] == []
        assert ''.join(chr(p[1] & 0xFF) for p in user.posted if p[0] == 0x0102) == '!pokestop'
        assert result2.get('delivery') == 'atomic-burst'
    finally:
        wi.time.sleep = orig_sleep
        if orig_env is None:
            os.environ.pop('PKA_TALK_OPEN_MS', None)
        else:
            os.environ['PKA_TALK_OPEN_MS'] = orig_env
    print('OK type_text atomic full-word burst verified')


def test_daemon_actions_lock_and_reassert_held_arrow():
    arrow, _user = build_arrow()
    arrow.held = (1, 3, [])
    windows = object()
    actions = [
        ({'talk': '#s m4'}, 'talk', '#s m4', None),
        ({'potion': 'f4'}, 'potion', 'f4', None),
        ({'potion': {'key': 'ctrl+f4'}}, 'potion', 'ctrl+f4', None),
        ({'potion': True, 'hotkey': 'f5'}, 'potion', 'f5', None),
        ({'attackTile': [1, -2], 'viewportFile': 'mapa.json'}, 'attack_tile', [1, -2], 'mapa.json'),
        ({'clickTile': [2, 0], 'viewportFile': 'mapa.json'}, 'click_tile', [2, 0], 'mapa.json'),
        ({'orderTile': [0, 2]}, 'order_tile', [0, 2], None),
        ({'useWithTile': {'key': ' f9 ', 'dx': 0, 'dy': -1}}, 'use_with_tile', ['f9', 0, -1], None),
    ]
    requests = [dict(id=i, **payload) for i, (payload, *_expected) in enumerate(actions)]
    requests.append({'id': len(actions), 'attackTile': [True, 0]})
    timeline = []

    def dispatch(args, win):
        assert arrow.lock._is_owned(), 'dispatch sem arrow.lock'
        assert win is windows and args.pid == 4242
        assert args.direction is None
        active = [name for name in ('talk', 'potion', 'attack_tile', 'click_tile', 'order_tile', 'use_with_tile')
                  if getattr(args, name) is not None]
        assert len(active) == 1, active
        timeline.append((active[0], getattr(args, active[0]), args.viewport_file))
        return {'success': True}

    def reassert():
        assert arrow.lock._is_owned(), 'reassert sem arrow.lock'
        timeline.append('reassert')
        return 3

    stdin = io.StringIO('\n'.join(map(json.dumps, requests)))
    stdout = io.StringIO()
    with patch.object(wi.os, 'name', 'nt'), patch.object(wi.sys, 'stdin', stdin), \
            patch.object(wi.sys, 'stdout', stdout), patch.object(wi, 'load_windows', return_value=windows), \
            patch.object(wi, 'HeldArrow', return_value=arrow), patch.object(arrow, 'release'), \
            patch.object(wi, 'dispatch', side_effect=dispatch), patch.object(arrow, 'reassert', side_effect=reassert):
        wi.serve(4242)

    for i, (_payload, field, value, viewport) in enumerate(actions):
        assert timeline[2 * i:2 * i + 2] == [(field, value, viewport), 'reassert']
    assert len(timeline) == 2 * len(actions)
    ready, *replies, invalid = map(json.loads, stdout.getvalue().splitlines())
    assert ready == {'ready': True}
    assert replies == [{'id': i, 'success': True, 'heldDirection': 3, 'reasserted': 3} for i in range(len(actions))]
    assert invalid['success'] is False and 'attackTile' in invalid['error']
    print('OK daemon actions lock, dispatch, and reassert in order')


def test_reassert_represses_held_direction():
    arrow, user = build_arrow()
    # Simula uma seta ja' mantida (leste = dir 1) sem disparar timers reais.
    specs = arrow._specs(1)
    arrow.held = (1, 1, specs)
    user.posted.clear()
    direction = arrow.reassert()
    assert direction == 1, 'reassert devolve a direcao mantida'
    downs = [p for p in user.posted if p[0] == 0x0100]
    assert down_count(downs) >= 1, 'reposta WM_KEYDOWN da seta mantida'
    print('OK reassert reposted', len(downs), 'keydown(s) for held dir 1')


def down_count(downs):
    return len(downs)


def test_reassert_noop_without_held():
    arrow, user = build_arrow()
    user.posted.clear()
    assert arrow.reassert() is None, 'sem seta mantida e no-op'
    assert user.posted == [], 'nao posta nada sem seta mantida'
    print('OK reassert no-op sem seta')


if __name__ == '__main__':
    test_type_text_is_atomic_full_word_burst()
    test_reassert_represses_held_direction()
    test_daemon_actions_lock_and_reassert_held_arrow()
    test_reassert_noop_without_held()
    print('ALL OK')
