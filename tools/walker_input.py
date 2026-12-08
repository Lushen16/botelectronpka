"""PID-bound background transport; queued messages never verify game effects."""

import argparse
import ctypes
import json
import os
import sys
import threading
import time
from ctypes import wintypes
from types import SimpleNamespace


class WINDOWPLACEMENT(ctypes.Structure):
    _fields_ = [
        ('length', wintypes.UINT),
        ('flags', wintypes.UINT),
        ('showCmd', wintypes.UINT),
        ('ptMinPosition', wintypes.POINT),
        ('ptMaxPosition', wintypes.POINT),
        ('rcNormalPosition', wintypes.RECT),
    ]


class DispatchError(ValueError):
    def __init__(self, message, result):
        super().__init__(message)
        self.result = result


def configure_user(user):
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    signatures = {
        'EnumWindows': ([callback_type, wintypes.LPARAM], wintypes.BOOL),
        'GetWindowThreadProcessId': ([wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], wintypes.DWORD),
        'IsWindowVisible': ([wintypes.HWND], wintypes.BOOL),
        'IsWindow': ([wintypes.HWND], wintypes.BOOL),
        'IsIconic': ([wintypes.HWND], wintypes.BOOL),
        'GetWindow': ([wintypes.HWND, wintypes.UINT], wintypes.HWND),
        'GetForegroundWindow': ([], wintypes.HWND),
        'GetClientRect': ([wintypes.HWND, ctypes.POINTER(wintypes.RECT)], wintypes.BOOL),
        'GetWindowPlacement': ([wintypes.HWND, ctypes.POINTER(WINDOWPLACEMENT)], wintypes.BOOL),
        'GetWindowRect': ([wintypes.HWND, ctypes.POINTER(wintypes.RECT)], wintypes.BOOL),
        'GetWindowTextW': ([wintypes.HWND, wintypes.LPWSTR, ctypes.c_int], ctypes.c_int),
        'MapVirtualKeyW': ([wintypes.UINT, wintypes.UINT], wintypes.UINT),
        'VkKeyScanW': ([wintypes.WCHAR], wintypes.SHORT),
        'PostMessageW': ([wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM], wintypes.BOOL),
        'OpenWindowStationW': ([wintypes.LPCWSTR, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE),
        'SetProcessWindowStation': ([wintypes.HANDLE], wintypes.BOOL),
        'OpenDesktopW': ([wintypes.LPCWSTR, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE),
        'SetThreadDesktop': ([wintypes.HANDLE], wintypes.BOOL),
        'EnumDesktopWindows': ([wintypes.HANDLE, callback_type, wintypes.LPARAM], wintypes.BOOL),
        'CloseWindowStation': ([wintypes.HANDLE], wintypes.BOOL),
    }
    for name, (arguments, result) in signatures.items():
        function = getattr(user, name, None)
        if function is not None:
            function.argtypes = arguments
            function.restype = result
    return callback_type


def bind_desktop(user):
    cached = vars(user).get('_pka_desktop_binding')
    if cached is not None:
        return cached
    hwinsta = None
    hdesk = None
    issues = []
    try:
        open_station = getattr(user, 'OpenWindowStationW', None)
        set_station = getattr(user, 'SetProcessWindowStation', None)
        if open_station and set_station:
            hwinsta = open_station('WinSta0', False, 0x037F)
            if not hwinsta:
                issues.append(('OpenWindowStationW', ctypes.get_last_error()))
            elif not set_station(hwinsta):
                issues.append(('SetProcessWindowStation', ctypes.get_last_error()))
                user.CloseWindowStation(hwinsta)
                hwinsta = None
    except Exception as error:
        issues.append(('WindowStation', str(error)))
    try:
        open_desk = getattr(user, 'OpenDesktopW', None)
        set_desk = getattr(user, 'SetThreadDesktop', None)
        if hwinsta and open_desk and set_desk:
            hdesk = open_desk('Default', 0, False, 0x01FF)
            if not hdesk:
                issues.append(('OpenDesktopW', ctypes.get_last_error()))
            elif not set_desk(hdesk):
                issues.append(('SetThreadDesktop', ctypes.get_last_error()))
    except Exception as error:
        issues.append(('Desktop', str(error)))
    user._pka_desktop_binding = (hwinsta, hdesk)
    user._pka_desktop_issues = issues
    return user._pka_desktop_binding


def validate_process(kernel, pid):
    kernel.ReadProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
    kernel.ReadProcessMemory.restype = wintypes.BOOL
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel.QueryFullProcessImageNameW.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    handle = kernel.OpenProcess(0x1000, False, pid)
    if not handle:
        raise ValueError('Processo do cliente indisponivel.')
    try:
        image = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(image))
        if not kernel.QueryFullProcessImageNameW(handle, 0, image, ctypes.byref(size)):
            raise ValueError('Falha ao identificar o executavel do cliente.')
        if os.path.basename(image.value).lower() != 'pokealliance_dx.exe':
            raise ValueError('PID nao pertence ao cliente PokeAlliance_dx.exe.')
    finally:
        kernel.CloseHandle(handle)


def window_details(user, hwnd, pid):
    owner = wintypes.DWORD()
    if not user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner)) or owner.value != pid:
        raise ValueError('Identidade HWND/PID mudou antes do envio.')
    title = ctypes.create_unicode_buffer(1024)
    if not user.GetWindowTextW(hwnd, title, len(title)) or 'pokealliance' not in title.value.lower():
        raise ValueError('Titulo da janela do cliente invalido.')
    rect = wintypes.RECT()
    if not user.GetClientRect(hwnd, ctypes.byref(rect)):
        raise ValueError('Dimensoes do cliente indisponiveis.')
    width, height = rect.right - rect.left, rect.bottom - rect.top
    if 0 < width <= 32767 and 0 < height <= 32767:
        return title.value, width, height
    if _is_window_minimized(user, hwnd):
        # Janela minimizada: o Win32 devolve 0x0 no client rect mesmo com o
        # cliente vivo. Foco e visibilidade nunca foram pre-requisito para
        # `PostMessageW` (ver AGENTS.md); minimizar tambem nao e'. Aceita 0x0
        # e deixa a checagem de dimensao para o caminho que realmente precisa
        # (clique em coordenada de cliente).
        return title.value, max(0, width), max(0, height)
    raise ValueError('Dimensoes do cliente invalidas.')


def raw_window_title(user, hwnd, pid):
    """Titulo e dono, sem exigir tamanho de cliente (janela pode estar 0x0)."""
    owner = wintypes.DWORD()
    if not user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner)) or owner.value != pid:
        raise ValueError('Identidade HWND/PID mudou antes do envio.')
    title = ctypes.create_unicode_buffer(1024)
    if not user.GetWindowTextW(hwnd, title, len(title)):
        raise ValueError('Titulo da janela indisponivel.')
    return title.value, 0, 0


def find_window(user, pid, callback_type):
    windows = []

    @callback_type
    def visit(hwnd, _parameter):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user.IsWindowVisible(hwnd) and not user.GetWindow(hwnd, 4):
            try:
                title, width, height = window_details(user, hwnd, pid)
                windows.append((width * height, hwnd, title))
            except ValueError:
                pass
        return True

    try:
        user.EnumWindows(visit, 0)
    except OSError:
        pass

    hwinsta, hdesk = bind_desktop(user)
    if not windows and hdesk and hasattr(user, 'EnumDesktopWindows'):
        try:
            user.EnumDesktopWindows(hdesk, visit, 0)
        except OSError:
            pass

    if not windows:
        @callback_type
        def loose(hwnd, _parameter):
            owner = wintypes.DWORD()
            user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            if owner.value == pid:
                try:
                    title, width, height = window_details(user, hwnd, pid)
                    windows.append((width * height, hwnd, title))
                except ValueError:
                    pass
            return True
        try:
            user.EnumWindows(loose, 0)
        except OSError:
            pass

    if not windows:
        # MINIMIZADA: `IsWindowVisible` pode voltar falso (janela oculta pelo
        # minimizar) e o client rect vira 0x0 — a enumeracao "visible" perde o
        # cliente e todo passo falha. Medido 2026-11-30 com o jogo minimizado:
        # nem o fallback `loose` achava. Ja' era regra (AGENTS.md) que foco nao
        # e' pre-requisito; minimizar tambem nao pode ser. Aqui aceitamos a
        # janela do PID pelo titulo, minimizada ou nao.
        @callback_type
        def minimizada(hwnd, _parameter):
            owner = wintypes.DWORD()
            user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            if owner.value != pid:
                return True
            title = ctypes.create_unicode_buffer(1024)
            if not user.GetWindowTextW(hwnd, title, len(title)) or 'pokealliance' not in title.value.lower():
                return True
            if user.GetWindow(hwnd, 4):   # janela filha/popup, nao o cliente
                return True
            windows.append((1, hwnd, title.value))
            return True
        try:
            user.EnumWindows(minimizada, 0)
        except OSError:
            pass

    if not windows:
        issues = vars(user).get('_pka_desktop_issues', [])
        detail = f' Desktop: {issues}.' if issues else ''
        raise ValueError('Falha ao enumerar janelas do cliente.' + detail)
    windows.sort(reverse=True)
    return windows[0][1]


DIRECTION_KEYS = {
    0: ((0x26, 0x48),),
    1: ((0x27, 0x4D),),
    2: ((0x28, 0x50),),
    3: ((0x25, 0x4B),),
    4: ((0x26, 0x48), (0x27, 0x4D)),
    5: ((0x27, 0x4D), (0x28, 0x50)),
    6: ((0x28, 0x50), (0x25, 0x4B)),
    7: ((0x25, 0x4B), (0x26, 0x48)),
}

# Teto do hold contínuo. Cobre a janela de 5 s inteira com folga: a seta
# atravessa várias tiles por auto-repeat e só é solta quando a rota parar,
# quando o combate mandar parar ou quando a janela de telemetria virar.
HOLD_MAX_MS = 6500
# Repetição do `WM_KEYDOWN`, como um teclado físico (~22 Hz).
DEFAULT_REPEAT_MS = 45


def _is_win32_bool(value):
    return isinstance(value, (bool, int))


def _is_window_minimized(user, hwnd):
    iconic = user.IsIconic(hwnd) if hasattr(user, 'IsIconic') else False
    if _is_win32_bool(iconic) and iconic:
        return True
    if hasattr(user, 'GetWindowPlacement'):
        wp = WINDOWPLACEMENT()
        wp.length = ctypes.sizeof(WINDOWPLACEMENT)
        try:
            ok = user.GetWindowPlacement(hwnd, ctypes.byref(wp))
            if _is_win32_bool(ok) and ok and wp.showCmd == 2:
                return True
        except Exception:
            pass
    if hasattr(user, 'IsWindowVisible'):
        try:
            vis = user.IsWindowVisible(hwnd)
            if _is_win32_bool(vis) and not vis:
                return True
        except Exception:
            pass
    if hasattr(user, 'GetWindowRect'):
        wrect = wintypes.RECT()
        try:
            ok = user.GetWindowRect(hwnd, ctypes.byref(wrect))
            if (_is_win32_bool(ok) and ok
                    and isinstance(wrect.left, int) and isinstance(wrect.top, int)
                    and wrect.left <= -30000 and wrect.top <= -30000):
                return True
        except Exception:
            pass
    return False


def window_state_fields(user, hwnd):
    minimized = _is_window_minimized(user, hwnd)
    if not minimized and hasattr(user, 'GetClientRect'):
        rect = wintypes.RECT()
        try:
            ok = user.GetClientRect(hwnd, ctypes.byref(rect))
            if _is_win32_bool(ok) and ok and (rect.right - rect.left <= 0 or rect.bottom - rect.top <= 0):
                minimized = True
        except Exception:
            pass
    fg = user.GetForegroundWindow() if hasattr(user, 'GetForegroundWindow') else None
    focused = bool(_is_win32_bool(fg) and fg == hwnd)
    state = 'minimized' if minimized else ('focused' if focused else 'background')
    return {'minimized': minimized, 'focused': focused, 'windowState': state}


def movement_scan(direction):
    if type(direction) is not int or direction not in range(4):
        raise ValueError('Walker teclado aceita somente setas cardinais.')
    return (0x48, 0x4D, 0x50, 0x4B)[direction], True


def resolve_scan(vk, fallback, user=None):
    map_vk = getattr(user, 'MapVirtualKeyW', None) if user is not None else None
    if callable(map_vk):
        try:
            mapped = int(map_vk(vk, 0) or 0)
            if 0 < mapped <= 0xFF:
                return mapped
        except Exception:
            pass
    return fallback


def movement_keys(direction, user=None):
    if type(direction) is not int or direction not in DIRECTION_KEYS:
        raise ValueError('Walker teclado aceita direcoes 0..7.')
    return tuple((vk, resolve_scan(vk, scan, user)) for vk, scan in DIRECTION_KEYS[direction]), True


def key_messages(vk, scan, extended=False):
    if not scan or scan > 0xFF:
        raise ValueError('Scan code de teclado invalido.')
    lparam = 1 | (scan << 16) | (int(extended) << 24)
    return [(0x0100, vk, lparam), (0x0101, vk, lparam | 0xC0000000)]


def post_checked(user, hwnd, message, result, counter):
    if result.get('pid') is not None:
        owner = wintypes.DWORD()
        if not user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner)) or owner.value != result['pid']:
            raise ValueError('Identidade HWND/PID mudou durante o envio.')
    ctypes.set_last_error(0)
    accepted = bool(user.PostMessageW(hwnd, *message))
    error = ctypes.get_last_error()
    if not accepted:
        result['win32Error'] = error
        raise ValueError(f'PostMessageW rejeitado: Win32 error {error}.')
    result[counter] += 1


def send_tap(user, hwnd, messages, result, pointer=None, validate=None):
    keys = messages if isinstance(messages, list) and messages and isinstance(messages[0], list) else [messages]
    try:
        if validate is not None:
            validate()
        if pointer is not None:
            post_checked(user, hwnd, pointer, result, 'pointerEventsSent')
        for down, _up in keys:
            post_checked(user, hwnd, down, result, 'eventsSent')
        try:
            time.sleep(0.005)
        finally:
            for _down, up in reversed(keys):
                post_checked(user, hwnd, up, result, 'eventsSent')
    except Exception as error:
        result.update(success=False, error=str(error), errorCode='INPUT_DISPATCH_FAILED', retrySafe=False)
        raise DispatchError(str(error), result) from error
    result['queuedAtMs'] = time.time_ns() // 1000000
    return result


def _mouse_click_client(user, hwnd, x, y, result, down_msg, down_flag, up_msg, validate=None):
    """Envia clique em coordenada de CLIENTE (WM_MOUSEMOVE + down/up)."""
    rect = wintypes.RECT()
    if not user.GetClientRect(hwnd, ctypes.byref(rect)):
        raise ValueError('GetClientRect falhou.')
    largura = rect.right - rect.left
    altura = rect.bottom - rect.top
    if not (0 <= x < largura and 0 <= y < altura):
        raise ValueError('Coordenada de cliente fora da janela (%dx%d).' % (largura, altura))
    lparam = (int(y) << 16) | (int(x) & 0xFFFF)
    try:
        if validate is not None:
            validate()
        post_checked(user, hwnd, (0x0200, 0, lparam), result, 'pointerEventsSent')   # WM_MOUSEMOVE
        time.sleep(0.01)
        post_checked(user, hwnd, (down_msg, down_flag, lparam), result, 'pointerEventsSent')
        time.sleep(0.015)
        post_checked(user, hwnd, (up_msg, 0, lparam), result, 'pointerEventsSent')
    except Exception as error:
        result.update(success=False, error=str(error), errorCode='INPUT_DISPATCH_FAILED', retrySafe=False)
        raise DispatchError(str(error), result) from error
    result['queuedAtMs'] = time.time_ns() // 1000000
    return result


def click_client(user, hwnd, x, y, result, validate=None):
    """Clique esquerdo em coordenada de CLIENTE (nao de tela)."""
    return _mouse_click_client(user, hwnd, x, y, result, 0x0201, 0x0001, 0x0202, validate=validate)


def right_click_client(user, hwnd, x, y, result, validate=None):
    """Clique direito em coordenada de CLIENTE (WM_RBUTTONDOWN/UP) para atacar no OTClient."""
    return _mouse_click_client(user, hwnd, x, y, result, 0x0204, 0x0002, 0x0205, validate=validate)


def middle_click_client(user, hwnd, x, y, result, validate=None):
    """Clique do meio em coordenada de CLIENTE (WM_MBUTTONDOWN/UP) para Order (ACTION_BAR_ORDER) no OTClient."""
    return _mouse_click_client(user, hwnd, x, y, result, 0x0207, 0x0010, 0x0208, validate=validate)


DEFAULT_TALK_OPEN_MS = 5


def _talk_open_delay_s():
    """Folga minima (ms) entre o Enter de abertura e a rajada de texto do talk."""
    raw = os.environ.get('PKA_TALK_OPEN_MS')
    if raw is None or not raw.strip():
        return DEFAULT_TALK_OPEN_MS / 1000.0
    try:
        ms = float(raw)
    except ValueError:
        return DEFAULT_TALK_OPEN_MS / 1000.0
    return max(0.0, min(0.1, ms / 1000.0))


def type_text(user, hwnd, text, result, validate=None):
    """Abre o chat, injeta a palavra inteira e confirma em rajada atomica unica.

    O Enter de abertura aguarda apenas `open_delay_s` (padrao 5 ms via
    `PKA_TALK_OPEN_MS`); em seguida TODOS os `WM_CHAR` da palavra e o Enter
    final sao postados em uma rajada continua sem nenhuma pausa entre teclas,
    para o console do cliente drenar palavra + envio dentro do mesmo frame."""
    if not isinstance(text, str) or not text or len(text) > 200:
        raise ValueError('texto invalido (1..200 caracteres).')
    for ch in text:
        if ord(ch) < 0x20 or ord(ch) > 0x7e:
            raise ValueError('texto fora de ASCII imprimivel.')
    try:
        if validate is not None:
            validate()
        enter_down, enter_up = key_messages(0x0D, 0x1C)
        post_checked(user, hwnd, enter_down, result, 'eventsSent')
        post_checked(user, hwnd, enter_up, result, 'eventsSent')
        open_delay_s = _talk_open_delay_s()
        if open_delay_s > 0:
            time.sleep(open_delay_s)
        for ch in text:
            post_checked(user, hwnd, (0x0102, ord(ch), 1), result, 'eventsSent')       # WM_CHAR
        post_checked(user, hwnd, enter_down, result, 'eventsSent')
        post_checked(user, hwnd, enter_up, result, 'eventsSent')
    except Exception as error:
        result.update(success=False, error=str(error), errorCode='INPUT_DISPATCH_FAILED', retrySafe=False)
        raise DispatchError(str(error), result) from error
    result['delivery'] = 'atomic-burst'
    result['queuedAtMs'] = time.time_ns() // 1000000
    return result


def press_hotkey(user, hwnd, spec, result, validate=None):
    """Hotkey tipo 'F8', 'Ctrl+F8', '1'. Usa WM_KEYDOWN/UP via MapVirtualKeyW."""
    if not isinstance(spec, str) or not spec.strip():
        raise ValueError('hotkey vazia.')
    mouse_button = {'mousex1': 1, 'mousex2': 2}.get(spec.strip().lower())
    if mouse_button:
        button_word = mouse_button << 16
        release = (0x020C, button_word, 0)  # WM_XBUTTONUP
        pressed = False
        try:
            if validate is not None:
                validate()
            # WM_XBUTTONDOWN: XBUTTON no HIWORD e MK_XBUTTON no LOWORD.
            post_checked(user, hwnd, (0x020B, button_word | (0x0010 << mouse_button), 0), result, 'eventsSent')
            pressed = True
            time.sleep(0.005)
            post_checked(user, hwnd, release, result, 'eventsSent')
        except Exception as error:
            if pressed:
                result['cleanupEventsSent'] = 0
                try:
                    post_checked(user, hwnd, release, result, 'cleanupEventsSent')
                except Exception:
                    pass
            result.update(success=False, error=str(error), errorCode='INPUT_DISPATCH_FAILED', retrySafe=False)
            raise DispatchError(str(error), result) from error
        result['queuedAtMs'] = time.time_ns() // 1000000
        return result
    partes = [p.strip() for p in spec.split('+') if p.strip()]
    if not partes or len(partes) > 3:
        raise ValueError('hotkey invalida.')
    MODS = {'ctrl': (0x11, 0x1D), 'alt': (0x12, 0x38), 'shift': (0x10, 0x2A)}
    NOMES = {'F1': 0x70, 'F2': 0x71, 'F3': 0x72, 'F4': 0x73, 'F5': 0x74, 'F6': 0x75,
             'F7': 0x76, 'F8': 0x77, 'F9': 0x78, 'F10': 0x79, 'F11': 0x7A, 'F12': 0x7B,
             'TAB': 0x09, 'ENTER': 0x0D, 'SPACE': 0x20, 'ESC': 0x1B}
    modificadores = []
    tecla = None
    for parte in partes:
        baixo = parte.lower()
        if baixo in MODS:
            modificadores.append(MODS[baixo])
        else:
            if baixo in (k.lower() for k in NOMES):
                tecla = next(v for k, v in NOMES.items() if k.lower() == baixo)
                scan = user.MapVirtualKeyW(tecla, 0)
            elif len(parte) == 1:
                tecla = user.VkKeyScanW(ctypes.c_wchar(parte)) & 0xFF if hasattr(user, 'VkKeyScanW') else ord(parte.upper())
                scan = user.MapVirtualKeyW(tecla, 0)
            else:
                raise ValueError('tecla desconhecida: ' + parte)
    if tecla is None:
        raise ValueError('hotkey sem tecla final.')
    pressed = []
    try:
        if validate is not None:
            validate()
        for vk, sc in modificadores:
            post_checked(user, hwnd, (0x0100, vk, 1 | (sc << 16)), result, 'eventsSent')
            pressed.append((vk, sc))
            time.sleep(0.005)
        post_checked(user, hwnd, (0x0100, tecla, 1 | (scan << 16)), result, 'eventsSent')
        pressed.append((tecla, scan))
        time.sleep(0.005)
        post_checked(user, hwnd, (0x0101, tecla, (1 | (scan << 16)) | 0xC0000000), result, 'eventsSent')
        pressed.pop()
        for vk, sc in reversed(modificadores):
            post_checked(user, hwnd, (0x0101, vk, (1 | (sc << 16)) | 0xC0000000), result, 'eventsSent')
            pressed.pop()
    except Exception as error:
        result['cleanupEventsSent'] = 0
        for vk, sc in reversed(pressed):
            try:
                post_checked(user, hwnd, (0x0101, vk, (1 | (sc << 16)) | 0xC0000000), result, 'cleanupEventsSent')
            except Exception:
                pass
        result.update(success=False, error=str(error), errorCode='INPUT_DISPATCH_FAILED', retrySafe=False)
        raise DispatchError(str(error), result) from error
    result['queuedAtMs'] = time.time_ns() // 1000000
    return result


def resolve_tile_point(hwnd, tile_dx, tile_dy, viewport_file=None, user=None, width=None, height=None):
    if width is None or height is None:
        if user is None:
            user = ctypes.windll.user32
        rect = wintypes.RECT()
        if not user.GetClientRect(hwnd, ctypes.byref(rect)):
            raise ValueError('Nao foi possivel obter client rect para resolver tile.')
        cw = rect.right - rect.left
        ch = rect.bottom - rect.top
    else:
        cw = int(width)
        ch = int(height)

    if viewport_file and os.path.isfile(viewport_file):
        try:
            with open(viewport_file, 'r', encoding='utf-8-sig') as fh:
                data = json.load(fh)
            vp = data.get('viewport') if isinstance(data, dict) else None
            if isinstance(vp, dict):
                vp_w = float(vp['width'])
                vp_h = float(vp['height'])
                cx = float(vp['centerX'])
                cy = float(vp['centerY'])
                tile_sz = float(vp['tileSize'])
                if vp_w > 0 and vp_h > 0 and tile_sz > 0:
                    scale_x = cw / vp_w if cw != vp_w else 1.0
                    scale_y = ch / vp_h if ch != vp_h else 1.0
                    tx = int(round(cx * scale_x + tile_dx * (tile_sz * scale_x)))
                    ty = int(round(cy * scale_y + tile_dy * (tile_sz * scale_y)))
                    return tx, ty
        except (OSError, ValueError, TypeError, KeyError):
            pass

    return (cw // 2) + tile_dx * 32, (ch // 2) + tile_dy * 32


def is_tile_point_in_map(tx, ty, cw, ch, viewport_file=None):
    if not (0 <= tx < cw and 0 <= ty < ch):
        return False
    if viewport_file and os.path.isfile(viewport_file):
        try:
            with open(viewport_file, 'r', encoding='utf-8-sig') as fh:
                data = json.load(fh)
            vp = data.get('viewport') if isinstance(data, dict) else None
            bounds = vp.get('map') if isinstance(vp, dict) else None
            if isinstance(bounds, dict):
                vp_w = float(vp['width'])
                vp_h = float(vp['height'])
                left = float(bounds['left'])
                top = float(bounds['top'])
                right = float(bounds['right'])
                bottom = float(bounds['bottom'])
                if vp_w > 0 and vp_h > 0 and right > left and bottom > top:
                    scale_x = cw / vp_w if cw != vp_w else 1.0
                    scale_y = ch / vp_h if ch != vp_h else 1.0
                    return (left * scale_x <= tx <= right * scale_x
                            and top * scale_y <= ty <= bottom * scale_y)
        except (OSError, ValueError, TypeError, KeyError):
            pass
    return True


def dispatch(args, windows=None):
    result = {'success': False, 'pid': args.pid, 'eventsSent': 0, 'pointerEventsSent': 0,
              'transport': 'PostMessageW', 'effectVerified': False, 'retrySafe': False}
    try:
        if args.pid <= 0 or os.name != 'nt':
            raise ValueError('Windows e PID positivo sao obrigatorios.')
        user, kernel, callback_type = windows if windows else load_windows()
        validate_process(kernel, args.pid)
        hwnd = find_window(user, args.pid, callback_type)
        title, width, height = window_details(user, hwnd, args.pid)
        state_fields = window_state_fields(user, hwnd)
        result.update(hwnd=hex(hwnd), title=title, width=width, height=height,
                      foreground=state_fields['focused'], **state_fields)
        if args.direction is not None:
            pairs, extended = movement_keys(args.direction, user)
            messages = [key_messages(vk, scan, extended) for vk, scan in pairs]
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            send_tap(user, hwnd, messages, result, validate=validate)
        elif args.release_direction is not None:
            pairs, extended = movement_keys(args.release_direction, user)
            for vk, scan in reversed(pairs):
                post_checked(user, hwnd, key_messages(vk, scan, extended)[1], result, 'eventsSent')
        elif args.click is not None:
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            result['click'] = {'x': args.click[0], 'y': args.click[1]}
            click_client(user, hwnd, args.click[0], args.click[1], result, validate=validate)
        elif args.click_tile is not None:
            if state_fields.get('minimized'):
                raise ValueError('Janela minimizada; nao e possivel clicar em tile.')
            vp_file = getattr(args, 'viewport_file', None)
            tx, ty = resolve_tile_point(
                hwnd, args.click_tile[0], args.click_tile[1],
                viewport_file=vp_file,
                user=user, width=width, height=height,
            )
            if not is_tile_point_in_map(tx, ty, width, height, viewport_file=vp_file):
                result['outOfViewport'] = True
                raise ValueError('Tile fora da area visivel do mapa.')
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            result['click'] = {'x': tx, 'y': ty, 'dx': args.click_tile[0], 'dy': args.click_tile[1]}
            click_client(user, hwnd, tx, ty, result, validate=validate)
        elif args.attack_tile is not None:
            if state_fields.get('minimized'):
                raise ValueError('Janela minimizada; nao e possivel clicar em tile.')
            vp_file = getattr(args, 'viewport_file', None)
            tx, ty = resolve_tile_point(
                hwnd, args.attack_tile[0], args.attack_tile[1],
                viewport_file=vp_file,
                user=user, width=width, height=height,
            )
            if not is_tile_point_in_map(tx, ty, width, height, viewport_file=vp_file):
                result['outOfViewport'] = True
                raise ValueError('Tile fora da area visivel do mapa.')
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            result['click'] = {'x': tx, 'y': ty, 'dx': args.attack_tile[0], 'dy': args.attack_tile[1]}
            right_click_client(user, hwnd, tx, ty, result, validate=validate)
        elif getattr(args, 'order_tile', None) is not None:
            if state_fields.get('minimized'):
                raise ValueError('Janela minimizada; nao e possivel enviar order em tile.')
            vp_file = getattr(args, 'viewport_file', None)
            tx, ty = resolve_tile_point(
                hwnd, args.order_tile[0], args.order_tile[1],
                viewport_file=vp_file,
                user=user, width=width, height=height,
            )
            if not is_tile_point_in_map(tx, ty, width, height, viewport_file=vp_file):
                result['outOfViewport'] = True
                raise ValueError('Tile fora da area visivel do mapa.')
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            result['click'] = {'x': tx, 'y': ty, 'dx': args.order_tile[0], 'dy': args.order_tile[1]}
            middle_click_client(user, hwnd, tx, ty, result, validate=validate)
        elif args.talk is not None:
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            result['talk'] = args.talk
            type_text(user, hwnd, args.talk, result, validate=validate)
        elif args.potion is not None:
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            result['potion'] = args.potion
            press_hotkey(user, hwnd, args.potion, result, validate=validate)
        elif getattr(args, 'use_with_tile', None) is not None:
            key_raw, dx_raw, dy_raw = args.use_with_tile
            key = str(key_raw).strip()
            dx, dy = int(dx_raw), int(dy_raw)
            if not key:
                raise ValueError('useWithTile exige hotkey valida.')
            if state_fields.get('minimized'):
                raise ValueError('Janela minimizada; nao e possivel usar item em tile.')
            vp_file = getattr(args, 'viewport_file', None)
            tx, ty = resolve_tile_point(
                hwnd, dx, dy,
                viewport_file=vp_file,
                user=user, width=width, height=height,
            )
            if not is_tile_point_in_map(tx, ty, width, height, viewport_file=vp_file):
                result['outOfViewport'] = True
                raise ValueError('Tile fora da area visivel do mapa.')
            def validate():
                if window_details(user, hwnd, args.pid) != (title, width, height):
                    raise ValueError('Janela mudou antes do envio.')
            result['startedAtMs'] = time.time_ns() // 1000000
            result['potion'] = key
            result['click'] = {'x': tx, 'y': ty, 'dx': dx, 'dy': dy}
            press_hotkey(user, hwnd, key, result, validate=validate)
            time.sleep(0.015)
            click_client(user, hwnd, tx, ty, result, validate=validate)
        result['success'] = True
    except Exception as error:
        result.update(success=False, error=str(error), uncertain=result['eventsSent'] > 0 or result['pointerEventsSent'] > 0)
    return result


def load_windows():
    user = ctypes.WinDLL('user32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    return user, kernel, configure_user(user)


class HeldArrow:
    """Seta(s) mantida(s) com auto-repeat, como um teclado físico.

    POR QUE AUTO-REPEAT: um teclado real envia `WM_KEYDOWN` repetido a cada
    ~30 ms enquanto a tecla fica afundada. Mandar um único `WM_KEYDOWN` e
    esperar centenas de milissegundos faz o cliente encerrar o passo e ficar
    parado entre SQMs. Repetir a mensagem em ~45 ms reproduz o teclado: o
    cliente recebe o passo seguinte enquanto ainda está no atual e não há
    micro-parada na troca de tile.

    Diagonais usam DUAS setas afundadas ao mesmo tempo (o cliente deriva a
    direção da combinação de teclas). Uma troca de direção solta só as teclas
    que não continuam e afunda as novas — exatamente o que um jogador faz numa
    curva, sem soltar a tecla que segue valendo.
    """

    def __init__(self, pid, windows, repeat_ms=None):
        self.pid = pid
        self.user, self.kernel, self.callback = windows
        self.lock = threading.RLock()
        self.held = None          # (hwnd, direction, [(vk, down, up), ...])
        self.held_window_state = None
        self.last_window_state = None
        self.pending_state_change = False
        self.timer = None         # vencimento do hold
        self.repeat_timer = None  # auto-repeat do teclado
        self.repeat_ms = repeat_ms or DEFAULT_REPEAT_MS

    def _specs(self, direction):
        pairs, extended = movement_keys(direction, self.user)
        specs = []
        for vk, scan in pairs:
            down, up = key_messages(vk, scan, extended)
            specs.append((vk, down, up))
        return specs

    def _release_keys(self, hwnd, specs, result):
        if hasattr(self.user, 'IsWindow') and not self.user.IsWindow(hwnd):
            return
        for _vk, _down, up in reversed(specs):
            try:
                post_checked(self.user, hwnd, up, result, 'eventsSent')
            except ValueError:
                pass

    def release(self, result=None, timer=None):
        with self.lock:
            if timer is not None and timer is not self.timer:
                return
            if self.timer is not None:
                self.timer.cancel()
                self.timer = None
            if self.repeat_timer is not None:
                self.repeat_timer.cancel()
                self.repeat_timer = None
            if self.held is None:
                self.held_window_state = None
                return
            hwnd, _direction, specs = self.held
            self.held = None
            self.held_window_state = None
            self._release_keys(hwnd, specs, result if result is not None
                               else {'pid': self.pid, 'eventsSent': 0})

    def _cancel_timers(self):
        for attr in ('timer', 'repeat_timer'):
            timer = getattr(self, attr)
            if timer is not None:
                timer.cancel()
                setattr(self, attr, None)

    def _repeat(self, timer):
        with self.lock:
            if timer is not self.repeat_timer or self.held is None:
                return
            hwnd, _direction, specs = self.held
            result = {'pid': self.pid, 'eventsSent': 0}
            try:
                if hasattr(self.user, 'IsWindow') and not self.user.IsWindow(hwnd):
                    raise ValueError('Janela do cliente invalida.')
                cur_fields = window_state_fields(self.user, hwnd)
                cur_state = cur_fields['windowState']
                if cur_fields['minimized']:
                    if ((self.held_window_state is not None and cur_state != self.held_window_state)
                            or (self.last_window_state is not None and cur_state != self.last_window_state)):
                        self.pending_state_change = True
                    self.held_window_state = cur_state
                    self.last_window_state = cur_state
                    self.repeat_timer = None
                    return
                if self.held_window_state is not None and cur_state != self.held_window_state:
                    self.pending_state_change = True
                    self._release_keys(hwnd, specs, result)
                    for _vk, down, _up in specs:
                        post_checked(self.user, hwnd, down, result, 'eventsSent')
                else:
                    for _vk, down, _up in specs:
                        post_checked(self.user, hwnd, (down[0], down[1], down[2] | 0x40000000),
                                     result, 'eventsSent')
                self.held_window_state = cur_state
                self.last_window_state = cur_state
            except ValueError:
                self.release(result)
                return
            timer_novo = threading.Timer(self.repeat_ms / 1000, lambda: self._repeat(timer_novo))
            timer_novo.daemon = True
            self.repeat_timer = timer_novo
            timer_novo.start()

    def press(self, direction, hold_ms, repeat_ms=None):
        result = {'pid': self.pid, 'eventsSent': 0, 'success': False, 'transport': 'PostMessageW'}
        with self.lock:
            self._cancel_timers()
            pressed_specs = []
            target_hwnd = None
            try:
                validate_process(self.kernel, self.pid)
                hwnd = find_window(self.user, self.pid, self.callback)
                target_hwnd = hwnd
                window_details(self.user, hwnd, self.pid)
                state_fields = window_state_fields(self.user, hwnd)
                cur_state = state_fields['windowState']
                state_changed = bool(self.pending_state_change
                                     or (self.last_window_state is not None and cur_state != self.last_window_state))
                held_state_changed = (self.held is not None and self.held_window_state is not None
                                      and cur_state != self.held_window_state)
                result.update(state_fields)
                result['windowStateChanged'] = state_changed
                specs = self._specs(direction)
                manter = set()
                if self.held is not None and self.held[0] == hwnd:
                    if held_state_changed:
                        self._release_keys(hwnd, self.held[2], result)
                        self.held = None
                    else:
                        # Numa curva (leste -> sul) ou diagonal -> cardinal, solta
                        # SÓ a tecla que não continua: a comum fica afundada e o
                        # corpo não para no meio da troca.
                        manter = {spec[0] for spec in specs} & {spec[0] for spec in self.held[2]}
                        soltar = [spec for spec in self.held[2] if spec[0] not in manter]
                        if soltar:
                            self._release_keys(hwnd, soltar, result)
                        pressed_specs = [spec for spec in self.held[2] if spec[0] in manter]
                        self.held = None
                elif self.held is not None:
                    self.release(result)
                result['startedAtMs'] = time.time_ns() // 1000000
                for spec in specs:
                    if spec[0] in manter:
                        # Já afundada: só o auto-repeat, com o flag de repetição.
                        down = spec[1]
                        post_checked(self.user, hwnd, (down[0], down[1], down[2] | 0x40000000),
                                     result, 'eventsSent')
                        continue
                    post_checked(self.user, hwnd, spec[1], result, 'eventsSent')
                    pressed_specs.append(spec)
                self.held = (hwnd, direction, specs)
                self.held_window_state = cur_state
                self.last_window_state = cur_state
                self.repeat_ms = (repeat_ms or DEFAULT_REPEAT_MS) if repeat_ms is not None else self.repeat_ms
                timer = threading.Timer(hold_ms / 1000, lambda: self.expire(timer))
                timer.daemon = True
                self.timer = timer
                timer.start()
                if self.repeat_ms and not state_fields['minimized']:
                    repeat = threading.Timer(self.repeat_ms / 1000, lambda: self._repeat(repeat))
                    repeat.daemon = True
                    self.repeat_timer = repeat
                    repeat.start()
                result.update(success=True, heldDirection=direction, queuedAtMs=time.time_ns() // 1000000)
                self.pending_state_change = False
            except Exception as error:
                if target_hwnd is not None and pressed_specs and self.held is None:
                    self._release_keys(target_hwnd, pressed_specs, result)
                try:
                    self.release(result)
                except ValueError:
                    self.held = None
                result.update(error=str(error), heldDirection=self.held[1] if self.held else None)
        return result

    def expire(self, timer):
        try:
            self.release(timer=timer)
        except ValueError:
            # A sessão ainda tentará a soltura explícita ou no EOF.
            pass

    def reassert(self):
        """Reafirma o estado fisico da seta mantida (se houver).

        Abrir o chat com Enter + WM_CHAR pode fazer o cliente perder o passo
        em andamento (o console captura o foco de teclado). Depois de um `talk`
        atomico, repostamos o(s) WM_KEYDOWN da direcao mantida para o Walker
        nao micro-parar. Sem seta mantida, e' no-op. Usa o lock reentrante
        do HeldArrow para permitir a chamada durante o despacho."""
        with self.lock:
            if self.held is None:
                return None
            hwnd, direction, specs = self.held
            if hasattr(self.user, 'IsWindow') and not self.user.IsWindow(hwnd):
                return None
            result = {'pid': self.pid, 'eventsSent': 0}
            try:
                for _vk, down, _up in specs:
                    post_checked(self.user, hwnd, down, result, 'eventsSent')
            except ValueError:
                return None
            return direction


def dispatch_resident_action(arrow, windows, **action):
    fields = dict(pid=arrow.pid, direction=None, release_direction=None,
                  click=None, click_tile=None, attack_tile=None, order_tile=None,
                  viewport_file=None, talk=None, potion=None, use_with_tile=None)
    fields.update(action)
    with arrow.lock:
        result = dispatch(SimpleNamespace(**fields), windows)
        result['reasserted'] = arrow.reassert()
        result['heldDirection'] = arrow.held[1] if arrow.held else None
    return result


def request_viewport_file(request):
    vp_file = request.get('viewportFile')
    if vp_file is not None and not isinstance(vp_file, str):
        raise ValueError('viewportFile invalido.')
    return vp_file


RESIDENT_TILE_ACTIONS = {'orderTile': 'order_tile', 'attackTile': 'attack_tile', 'clickTile': 'click_tile'}


def serve(pid):
    if pid <= 0 or os.name != 'nt':
        raise ValueError('Windows e PID positivo sao obrigatorios.')
    windows = load_windows()
    arrow = HeldArrow(pid, windows)
    print(json.dumps({'ready': True}), flush=True)
    try:
        for line in sys.stdin:
            request_id = None
            try:
                request = json.loads(line)
                request_id = request['id']
                if type(request_id) is not int:
                    raise ValueError('Identificador de movimento invalido.')
                if request.get('release') is True:
                    result = {'success': True, 'heldDirection': None, 'pid': pid, 'eventsSent': 0}
                    arrow.release(result)
                elif request.get('talk') is not None:
                    text = request['talk']
                    if not isinstance(text, str) or not text or len(text) > 200:
                        raise ValueError('texto de talk invalido (1..200).')
                    result = dispatch_resident_action(arrow, windows, talk=text)
                elif request.get('potion') is not None:
                    potion = request['potion']
                    if isinstance(potion, dict):
                        potion = potion.get('hotkey') or potion.get('key')
                    elif potion is True:
                        potion = request.get('hotkey') or request.get('key')
                    if not isinstance(potion, str) or not potion.strip():
                        raise ValueError('hotkey vazia.')
                    result = dispatch_resident_action(arrow, windows, potion=potion)
                elif tile_action := next((key for key in RESIDENT_TILE_ACTIONS if request.get(key) is not None), None):
                    coords = request[tile_action]
                    if (not isinstance(coords, list) or len(coords) != 2
                            or type(coords[0]) is not int or type(coords[1]) is not int):
                        raise ValueError(f'Coordenadas de {tile_action} invalidas.')
                    result = dispatch_resident_action(arrow, windows, viewport_file=request_viewport_file(request),
                                                      **{RESIDENT_TILE_ACTIONS[tile_action]: coords})
                elif request.get('useWithTile') is not None:
                    payload = request['useWithTile']
                    if not isinstance(payload, dict):
                        raise ValueError('useWithTile invalido.')
                    key = payload.get('key')
                    dx = payload.get('dx')
                    dy = payload.get('dy')
                    if not isinstance(key, str) or not key.strip() or type(dx) is not int or type(dy) is not int:
                        raise ValueError('Parametros de useWithTile invalidos.')
                    result = dispatch_resident_action(arrow, windows, use_with_tile=[key.strip(), dx, dy],
                                                      viewport_file=request_viewport_file(request))
                else:
                    direction = request['direction']
                    hold_ms = request.get('holdMs', 0)
                    repeat_ms = request.get('repeatMs', 0)
                    if (type(direction) is not int or direction not in range(8) or type(hold_ms) is not int
                            or not 0 <= hold_ms <= HOLD_MAX_MS or type(repeat_ms) is not int
                            or not 0 <= repeat_ms <= 200):
                        raise ValueError('Pedido de movimento invalido.')
                    if hold_ms:
                        result = arrow.press(direction, hold_ms, repeat_ms)
                    else:
                        arrow.release()
                        result = dispatch(SimpleNamespace(pid=pid, direction=direction), windows)
                        result['heldDirection'] = None
            except (ValueError, KeyError, TypeError) as error:
                result = {'success': False, 'error': str(error), 'eventsSent': 0}
            print(json.dumps({'id': request_id, **result}), flush=True)
    finally:
        arrow.release()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--pid', type=int, required=True)
    operation = parser.add_mutually_exclusive_group(required=True)
    operation.add_argument('--direction', type=int, choices=range(8))
    operation.add_argument('--release-direction', type=int, choices=range(8))
    operation.add_argument('--probe', action='store_true')
    operation.add_argument('--focus', action='store_true')
    operation.add_argument('--click', nargs=2, type=int, metavar=('X', 'Y'))
    operation.add_argument('--click-tile', nargs=2, type=int, metavar=('DX', 'DY'))
    operation.add_argument('--attack-tile', nargs=2, type=int, metavar=('DX', 'DY'))
    operation.add_argument('--order-tile', nargs=2, type=int, metavar=('DX', 'DY'))
    operation.add_argument('--use-with-tile', nargs=3, metavar=('KEY', 'DX', 'DY'))
    parser.add_argument('--viewport-file')
    operation.add_argument('--talk')
    operation.add_argument('--potion')
    operation.add_argument('--daemon', action='store_true')
    args = parser.parse_args()
    if args.daemon:
        serve(args.pid)
        return None
    return dispatch(args)


if __name__ == '__main__':
    outcome = main()
    if outcome is not None:
        print(json.dumps(outcome))
        raise SystemExit(0 if outcome['success'] else 1)


