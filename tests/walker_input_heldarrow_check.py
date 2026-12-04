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
import types
import inspect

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


def test_type_text_is_batched():
    user = FakeUser()

    def no_validate():
        return None
    result = {'eventsSent': 0}
    wi.type_text(user, 1, '!pokestop', result, validate=no_validate)
    # Deve haver exatamente: 1 Enter-abre (down+up), 9 WM_CHAR, 1 Enter-fecha (down+up).
    chars = [p for p in user.posted if p[0] == 0x0102]
    enters = [p for p in user.posted if p[0] == 0x0100 or p[0] == 0x0101]
    assert len(chars) == len('!pokestop'), 'todos os caracteres em WM_CHAR: %d' % len(chars)
    assert ''.join(chr(p[1] & 0xFF) for p in chars) == '!pokestop'
    assert len(enters) == 4, 'Enter abre e fecha (down+up x2): %d' % len(enters)
    print('OK type_text batched:', len(chars), 'chars,', len(enters), 'enter msgs')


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


def test_daemon_order_reasserts_held_arrow():
    """O branch `orderTile` do daemon (mover Pokemon) tem que chamar
    arrow.reassert() logo apos o dispatch, senao o HeldArrow fica morto e o
    Walker para. Checagem estrutural do proprio fonte."""
    import io
    src = inspect.getsource(wi.serve)
    idx = src.find("orderTile")
    assert idx >= 0, 'branch orderTile ausente no daemon'
    tail = src[idx:idx + 1400]
    assert 'arrow.reassert()' in tail, 'orderTile precisa reafirmar a seta (reassert)'
    print('OK orderTile reasserts held arrow')


def test_reassert_noop_without_held():
    arrow, user = build_arrow()
    user.posted.clear()
    assert arrow.reassert() is None, 'sem seta mantida e no-op'
    assert user.posted == [], 'nao posta nada sem seta mantida'
    print('OK reassert no-op sem seta')


if __name__ == '__main__':
    test_type_text_is_batched()
    test_reassert_represses_held_direction()
    test_daemon_order_reasserts_held_arrow()
    test_reassert_noop_without_held()
    print('ALL OK')
