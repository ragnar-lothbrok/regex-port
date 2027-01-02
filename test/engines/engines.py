"""Runs patterns on Python's re module, on the third-party regex module, or on PCRE2 (through ctypes).

Reads one JSON array of jobs from the file given as argument and writes one JSON array of results.
Job:    {"engine": "python"|"pyregex"|"pcre2", "pattern": str, "flags": str, "input": str, "replacement"?: str}
Result: {"matches": [[[start, end] | null, ...groups], ...]} | {"output": str} | {"error": str}
Offsets are code point offsets into the input.
"""
import ctypes
import ctypes.util
import json
import os
import re
import signal
import sys
import warnings

try:
    import regex
except ImportError:
    regex = None

warnings.simplefilter("ignore")
sys.setrecursionlimit(10000)


def on_alarm(*_):
    raise TimeoutError("time limit")


def run_python(job):
    """Python has no backtracking limit of its own, so use a timer."""
    signal.signal(signal.SIGALRM, on_alarm)
    signal.setitimer(signal.ITIMER_REAL, 2)
    try:
        try:
            return python_matches(job)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
    except (TimeoutError, MemoryError) as e:
        return {"error": str(e) or "out of memory"}


def python_matches(job):
    mod = regex if job["engine"] == "pyregex" else re
    flags = 0
    for f in job["flags"]:
        flags |= mod.VERSION1 if f == "V" else getattr(mod, f.upper())
    try:
        rx = mod.compile(job["pattern"], flags)
    except (mod.error, ValueError, OverflowError, RecursionError, Warning) as e:
        return {"error": str(e)}
    except (AttributeError, TypeError, KeyError, IndexError) as e:  # a mistake inside the regex module, which shows up as a pattern that does not compile
        return {"error": f"internal error: {e}"}
    if "replacement" in job:
        try:
            return {"output": rx.sub(job["replacement"], job["input"])}
        except (mod.error, IndexError) as e:
            return {"error": str(e)}
    out = []
    # The timer cannot stop the regex module in the middle of a match, but the module has a limit of its own.
    limit = {"timeout": 2} if mod is regex else {}
    for m in rx.finditer(job["input"], **limit):
        out.append([None if m.start(g) < 0 else [m.start(g), m.end(g)] for g in range(rx.groups + 1)])
    return {"matches": out}


_lib = None


def pcre():
    global _lib
    if _lib is None:
        name = os.environ.get("PCRE2_LIB") or ctypes.util.find_library("pcre2-8")
        if not name:
            for p in ("/opt/homebrew/lib/libpcre2-8.dylib", "/usr/local/lib/libpcre2-8.so"):
                if os.path.exists(p):
                    name = p
        if not name:
            raise RuntimeError("libpcre2-8 not found, set PCRE2_LIB")
        L = ctypes.CDLL(name)
        L.pcre2_compile_8.restype = ctypes.c_void_p
        L.pcre2_compile_8.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint32,
                                      ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p]
        L.pcre2_match_data_create_from_pattern_8.restype = ctypes.c_void_p
        L.pcre2_match_data_create_from_pattern_8.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        L.pcre2_match_8.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_size_t,
                                    ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p]
        L.pcre2_get_ovector_pointer_8.restype = ctypes.POINTER(ctypes.c_size_t)
        L.pcre2_get_ovector_pointer_8.argtypes = [ctypes.c_void_p]
        L.pcre2_get_ovector_count_8.restype = ctypes.c_uint32
        L.pcre2_get_ovector_count_8.argtypes = [ctypes.c_void_p]
        L.pcre2_code_free_8.argtypes = [ctypes.c_void_p]
        L.pcre2_match_data_free_8.argtypes = [ctypes.c_void_p]
        L.pcre2_get_error_message_8.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_size_t]
        L.pcre2_config_8.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
        L.pcre2_substitute_8.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_size_t,
                                         ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p,
                                         ctypes.c_size_t, ctypes.c_char_p, ctypes.POINTER(ctypes.c_size_t)]
        _lib = L
    return _lib


def pcre_config(what):
    buf = ctypes.create_string_buffer(64)
    pcre().pcre2_config_8(what, buf)
    return buf.value.decode()


ANCHORED = 0x80000000
UTF, UCP = 0x00080000, 0x00020000
# Letters follow PHP's pattern modifiers.
PCRE_FLAGS = {"i": 0x8, "m": 0x400, "s": 0x20, "x": 0x80, "n": 0x2000, "U": 0x40000, "J": 0x40,
              "D": 0x10, "A": ANCHORED, "u": UTF | UCP}
NOTEMPTY_ATSTART = 0x8
SUBSTITUTE_GLOBAL, SUBSTITUTE_UNSET_EMPTY = 0x100, 0x400


def err(code):
    buf = ctypes.create_string_buffer(256)
    pcre().pcre2_get_error_message_8(code, buf, 256)
    return buf.value.decode()


def run_pcre(job):
    L = pcre()
    opts = 0
    for f in job["flags"]:
        opts |= PCRE_FLAGS[f]
    pat = job["pattern"].encode("utf-8")
    if job.get("noAutoPossess"):
        opts |= 0x4000
    ec, eo = ctypes.c_int(), ctypes.c_size_t()
    code = L.pcre2_compile_8(pat, len(pat), opts, ctypes.byref(ec), ctypes.byref(eo), None)
    if not code:
        return {"error": err(ec.value)}
    text = job["input"]
    subj = text.encode("utf-8")
    if "replacement" in job:
        rep = job["replacement"].encode("utf-8")
        size = ctypes.c_size_t(65536)
        buf = ctypes.create_string_buffer(65536)
        rc = L.pcre2_substitute_8(code, subj, len(subj), 0, SUBSTITUTE_GLOBAL | SUBSTITUTE_UNSET_EMPTY, None, None,
                                  rep, len(rep), buf, ctypes.byref(size))
        L.pcre2_code_free_8(code)
        return {"error": err(rc)} if rc < 0 else {"output": buf.raw[:size.value].decode("utf-8", "replace")}
    to_cp = {}
    b = 0
    for i, ch in enumerate(text):
        w = len(ch.encode("utf-8"))
        for k in range(w):
            to_cp[b + k] = i + k / w
        b += w
    to_cp[b] = len(text)
    utf = bool(opts & UTF) or b"(*UTF)" in pat[:40]
    md = L.pcre2_match_data_create_from_pattern_8(code, None)
    ov = L.pcre2_get_ovector_pointer_8(md)
    n = L.pcre2_get_ovector_count_8(md)
    out, pos, extra, error = [], 0, 0, None
    unset = ctypes.c_size_t(-1).value
    while pos <= len(subj):
        # The subject was encoded above, so skip PCRE2's repeated UTF check.
        rc = L.pcre2_match_8(code, subj, len(subj), pos, extra | 0x40000000, md, None)
        if rc < -1:
            error = err(rc)
            break
        if rc == -1:
            if not extra:
                break
            pos += 1
            while utf and pos < len(subj) and (subj[pos] & 0xC0) == 0x80:
                pos += 1
            extra = 0
            continue
        out.append([None if ov[2 * g] == unset else [to_cp[ov[2 * g]], to_cp[ov[2 * g + 1]]] for g in range(n)])
        pos = ov[1]
        extra = (NOTEMPTY_ATSTART | ANCHORED) if ov[0] == ov[1] else 0
    L.pcre2_match_data_free_8(md)
    L.pcre2_code_free_8(code)
    return {"error": error} if error else {"matches": out}


if __name__ == "__main__":
    if sys.argv[1:] == ["--version"]:
        import unicodedata
        print(json.dumps({"python": sys.version.split()[0], "pythonUnicode": unicodedata.unidata_version,
                          "pcre2": pcre_config(11), "pcre2Unicode": pcre_config(10)}))
    else:
        with open(sys.argv[1], "rb") as f:
            jobs = json.loads(f.read().decode("utf-8", "surrogatepass"))
        res = [run_python(j) if j["engine"] != "pcre2" else run_pcre(j) for j in jobs]
        sys.stdout.write(json.dumps(res))
