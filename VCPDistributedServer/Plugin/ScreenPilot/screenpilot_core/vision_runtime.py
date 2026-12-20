"""ScreenPilot worker: serialized ORT sessions, one-way fallback per model."""
import os
import sys
from pathlib import Path

CPU = 'CPUExecutionProvider'
DML = 'DmlExecutionProvider'
CUDA = 'CUDAExecutionProvider'


def runtime():
    if 'onnxruntime' not in sys.modules:
        root = Path(os.environ.get('LOCALAPPDATA', Path.home())) / 'VCP/ScreenPilot' / ('dml%d%d' % sys.version_info[:2])
        if os.getenv('SCREENPILOT_EP', 'auto').lower() in ('auto', 'dml') and (root / 'onnxruntime/__init__.py').is_file():
            sys.path.insert(0, str(root))
            try:
                import onnxruntime
            except (ImportError, OSError) as exc:
                print('SP2 isolated ORT unavailable:', exc, file=sys.stderr)
                for key in list(sys.modules):
                    if key == 'onnxruntime' or key.startswith('onnxruntime.'):
                        sys.modules.pop(key, None)
            finally:
                sys.path.remove(str(root))
    import onnxruntime as ort
    return ort


class Session:
    def __init__(self, path_or_bytes, sess_options=None, **kwargs):
        self.ort = runtime()
        self.path = path_or_bytes
        self.opts = sess_options or self.ort.SessionOptions()
        self.opts.intra_op_num_threads = min(4, os.cpu_count() or 4)
        self.opts.enable_mem_pattern = False
        self.opts.execution_mode = self.ort.ExecutionMode.ORT_SEQUENTIAL
        mode = os.getenv('SCREENPILOT_EP', 'auto').lower()
        order = {'auto': [CUDA, DML], 'cuda': [CUDA], 'dml': [DML], 'cpu': []}[mode]
        self.pending = [p for p in order if p in self.ort.get_available_providers()] + [CPU]
        self._open()

    def _open(self):
        while self.pending:
            ep = self.pending.pop(0)
            try:
                net = self.ort.InferenceSession(self.path, self.opts, providers=[ep] if ep == CPU else [ep, CPU])
                if net.get_providers()[0] != ep:
                    raise RuntimeError('provider not active')
                net.disable_fallback()
            except Exception as exc:
                if not self.pending:
                    raise
                print('SP2 init fallback', ep, str(exc)[:240], file=sys.stderr)
                continue
            self.net = net
            print('SP2 ORT', Path(self.path).name, ep, file=sys.stderr)
            return

    def __getattr__(self, key):
        return getattr(self.net, key)

    def run(self, *args, **kwargs):
        while True:
            try:
                return self.net.run(*args, **kwargs)
            except Exception as exc:
                if not self.pending:
                    raise
                print('SP2 inference fallback', str(exc)[:240], file=sys.stderr)
                self._open()
