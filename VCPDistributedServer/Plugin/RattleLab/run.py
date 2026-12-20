import ctypes as c
import hashlib
from pathlib import Path
import platform
import sys

if sys.platform != 'win32' or c.sizeof(c.c_void_p) != 8 or platform.machine().lower() not in ('amd64', 'x86_64'):
    raise RuntimeError('Windows x64 required')
_, digest, name, *args = sys.argv
arity = {'pack':2, 'wide':2, 'pick':2, 'five':5}[name]
bits = 8 if name == 'pack' else 64
values = [int(x) for x in args]
if len(values) != arity or any(not 0 <= x < 2**bits for x in values):
    raise ValueError('invalid arguments')
p = Path(__file__).with_name('lab.dll')
if hashlib.sha256(p.read_bytes()).hexdigest() != digest:
    raise ValueError('DLL mismatch')
dll = c.CDLL(str(p))
fn = getattr(dll, name)
fn.argtypes = [c.c_uint8 if bits == 8 else c.c_uint64] * arity
fn.restype = c.c_uint32 if bits == 8 else c.c_uint64
print(fn(*values))
