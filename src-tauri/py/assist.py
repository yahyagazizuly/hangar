"""Hangar Python language service: one JSON request per stdin line, one JSON reply per stdout line.

Backed by jedi (completion, hover, signatures, go-to-definition, references) and pyflakes
(diagnostics). Runs in the Hangar venv so pymavlink, numpy, hangar_hal and the project's own
modules are all understood.
"""

import ast
import json
import os
import sys
import traceback

try:
    import jedi
except Exception:  # pragma: no cover
    jedi = None
try:
    from pyflakes import checker as flakes
except Exception:  # pragma: no cover
    flakes = None

_projects = {}
_last_completions = []

WARN = {
    "UnusedImport", "UnusedVariable", "UnusedAnnotation", "RedefinedWhileUnused", "ImportShadowedByLoopVar",
    "ImportStarUsed", "ImportStarUsage", "RedefinedInListComp", "UnusedIndirectAssignment",
}
UNNECESSARY = {"UnusedImport", "UnusedVariable", "UnusedAnnotation", "UnusedIndirectAssignment"}


def project(root):
    if not root:
        return None
    p = _projects.get(root)
    if p is None:
        env_path = None
        for cand in (".venv", "venv", "env"):
            py = os.path.join(root, cand, "bin", "python")
            if os.path.exists(py):
                env_path = os.path.join(root, cand)
                break
        kw = {"added_sys_path": [root]}
        if env_path:
            kw["environment_path"] = env_path
        try:
            p = jedi.Project(path=root, **kw)
        except Exception:
            p = jedi.Project(path=root, added_sys_path=[root])
        _projects[root] = p
    return p


def script(req):
    return jedi.Script(code=req["source"], path=req.get("path") or None, project=project(req.get("root")))


def short_doc(name, limit=1800):
    try:
        d = name.docstring(raw=True) or ""
    except Exception:
        d = ""
    return d[:limit]


def signature_text(name):
    try:
        sigs = name.get_signatures()
        if sigs:
            return "\n".join(s.to_string() for s in sigs[:3])
    except Exception:
        pass
    try:
        return name.description
    except Exception:
        return name.name


def op_complete(req):
    global _last_completions
    comps = script(req).complete(req["line"], req["column"], fuzzy=False)
    _last_completions = comps[:400]
    out = []
    for i, c in enumerate(_last_completions):
        out.append({"i": i, "name": c.name, "type": c.type, "complete": c.complete, "detail": c.description})
    return out


def op_resolve(req):
    i = req["i"]
    if 0 <= i < len(_last_completions):
        c = _last_completions[i]
        return {"signature": signature_text(c), "doc": short_doc(c)}
    return None


def where(n):
    return {
        "path": str(n.module_path) if n.module_path else None,
        "line": n.line,
        "column": n.column,
        "name": n.name,
        "module": n.module_name,
    }


def op_hover(req):
    s = script(req)
    names = s.help(req["line"], req["column"])
    if not names:
        names = s.infer(req["line"], req["column"])
    if not names:
        return None
    n = names[0]
    kind = n.type
    head = signature_text(n)
    if kind == "module":
        head = f"module {n.full_name or n.name}"
    elif kind == "instance":
        try:
            inf = s.infer(req["line"], req["column"])
            if inf:
                head = f"{n.name}: {inf[0].name}"
        except Exception:
            pass
    return {"kind": kind, "signature": head, "doc": short_doc(n, 3000), "module": n.module_name}


def op_signature(req):
    sigs = script(req).get_signatures(req["line"], req["column"])
    out = []
    for sg in sigs[:4]:
        out.append(
            {
                "label": sg.to_string(),
                "params": [p.to_string() for p in sg.params],
                "index": sg.index,
                "doc": short_doc(sg, 1200),
            }
        )
    return out


def op_definition(req):
    s = script(req)
    names = s.goto(req["line"], req["column"], follow_imports=True, follow_builtin_imports=True)
    if not names:
        names = s.infer(req["line"], req["column"])
    return [where(n) for n in names if n.module_path and n.line]


def op_references(req):
    names = script(req).get_references(req["line"], req["column"])
    return [where(n) for n in names if n.module_path and n.line][:500]


def op_symbols(req):
    out = []
    try:
        for n in script(req).get_names(all_scopes=True, definitions=True, references=False):
            if n.type in ("function", "class") or (n.type == "statement" and n.parent().type == "module"):
                out.append({"name": n.name, "type": n.type, "line": n.line, "column": n.column})
    except Exception:
        pass
    return out


def op_diagnostics(req):
    src = req["source"]
    path = req.get("path") or "<buffer>"
    out = []
    try:
        tree = ast.parse(src, filename=path)
    except SyntaxError as e:
        line = e.lineno or 1
        col = (e.offset or 1) - 1
        end_line = getattr(e, "end_lineno", None) or line
        end_col = (getattr(e, "end_offset", None) or (col + 2)) - 1
        out.append({"line": line, "col": col, "endLine": end_line, "endCol": max(end_col, col + 1),
                    "severity": "error", "code": "SyntaxError", "message": e.msg})
        return out
    if flakes is not None:
        w = flakes.Checker(tree, filename=path)
        for m in w.messages:
            name = type(m).__name__
            out.append({
                "line": m.lineno, "col": getattr(m, "col", 0) or 0,
                "severity": "warning" if name in WARN else "error",
                "unnecessary": name in UNNECESSARY,
                "code": name, "message": m.message % m.message_args,
            })
    return out


def op_mavlink(req):
    """MAVLink vocabulary for string completions: message names, copter/plane modes."""
    out = {"messages": {}, "modes": {}}
    try:
        from pymavlink.dialects.v20 import ardupilotmega as mav
        for mid, cls in mav.mavlink_map.items():
            name = getattr(cls, "msgname", None) or cls.__name__.replace("MAVLink_", "").replace("_message", "").upper()
            out["messages"][name] = {"id": mid, "fields": list(getattr(cls, "fieldnames", []))}
    except Exception:
        pass
    try:
        from pymavlink import mavutil
        out["modes"]["copter"] = list(mavutil.mode_mapping_acm.values())
        out["modes"]["plane"] = list(mavutil.mode_mapping_apm.values())
        out["modes"]["rover"] = list(mavutil.mode_mapping_rover.values())
    except Exception:
        pass
    return out


OPS = {
    "mavlink": op_mavlink,
    "complete": op_complete, "resolve": op_resolve, "hover": op_hover, "signature": op_signature,
    "definition": op_definition, "references": op_references, "symbols": op_symbols,
    "diagnostics": op_diagnostics,
    "ping": lambda r: {"jedi": getattr(jedi, "__version__", None), "pyflakes": flakes is not None,
                       "python": sys.version.split()[0], "exe": sys.executable},
}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            op = req.get("op")
            if jedi is None and op not in ("diagnostics", "ping"):
                res = {"ok": False, "error": "jedi is not installed (pip install jedi pyflakes)"}
            else:
                res = {"ok": True, "result": OPS[op](req)}
        except Exception as e:
            res = {"ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc(limit=3)}
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
