#!/usr/bin/env python3
"""ProjectForge L3 persistent Lean 4 hot verification & ScratchPool daemon.

Communicates over stdio NDJSON (1 JSON object per line on stdin -> 1 on stdout).
All operational logs strictly go to stderr.
Exits cleanly when stdin reaches EOF or upon receiving {"op": "shutdown"}.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# Ensure UTF-8 stdio on Windows
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

try:
    from leanclient.aio import AsyncLeanLSPClient, LeanClientError, ScratchPool
except Exception as exc:  # pragma: no cover - surfaced to Node bridge cleanly
    sys.stdout.write(
        json.dumps(
            {
                "type": "unavailable",
                "protocolVersion": 1,
                "reason": f"leanclient.aio unavailable ({exc}). Install via `pip install leanclient` or configure PROJECTFORGE_LEAN_PYTHON in Plugin/ProjectForge/config.env.",
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    sys.stdout.flush()
    sys.exit(0)

# Reuse lean_lsp_mcp pure helpers when installed in the same venv, with self-contained fallbacks.
try:
    from lean_lsp_mcp.diagnostic_utils import (
        diagnostic_category as _mcp_diag_category,
        diagnostic_hint as _mcp_diag_hint,
    )
    from lean_lsp_mcp.verify import (
        classify_axioms as _mcp_classify_axioms,
        parse_axioms as _mcp_parse_axioms,
    )

    HAS_LSP_MCP_HELPERS = True
except Exception:
    HAS_LSP_MCP_HELPERS = False
    _mcp_diag_category = None
    _mcp_diag_hint = None
    _mcp_classify_axioms = None
    _mcp_parse_axioms = None

DIAG_SEVERITY = {1: "error", 2: "warning", 3: "info", 4: "hint"}
LEAN_TAGS = {1: "unsolvedGoals", 2: "goalsAccomplished"}
STANDARD_AXIOMS = frozenset({"propext", "Classical.choice", "Quot.sound"})
INCOMPLETE_AXIOMS = frozenset({"sorryAx"})
NATIVE_AXIOMS = frozenset({"Lean.ofReduceBool", "Lean.trustCompiler"})
NATIVE_DECIDE_RE = re.compile(r"(?:^|\.)_native\.native_decide\.ax(?:_\d+)*$")

MAX_WORKSPACES = 2
MAX_OPEN_WORKERS = 6


def _classify_category(severity: str, message: str) -> str:
    if _mcp_diag_category is not None:
        cat = _mcp_diag_category(severity, message)
        return getattr(cat, "value", str(cat))
    if "declaration uses 'sorry'" in message or "declaration uses `sorry`" in message:
        return "sorry"
    if "Try this:" in message:
        return "suggestion"
    if severity == "warning" and (
        "this linter can be disabled" in message
        or "unused variable" in message
        or "automatically included section variable" in message
    ):
        return "linter"
    return "diagnostic"


def _diag_hint(severity: str, message: str) -> str | None:
    if _mcp_diag_hint is not None:
        return _mcp_diag_hint(severity, message)
    if severity == "error" and "DecidableEq" in message:
        return "add `classical` locally, or supply the `DecidableEq` instance"
    return None


def _parse_axioms(diagnostics: list[dict[str, Any]]) -> list[str]:
    if _mcp_parse_axioms is not None:
        return list(_mcp_parse_axioms(diagnostics))
    axioms: list[str] = []
    for diag in diagnostics:
        if diag.get("severity") != 3:
            continue
        msg = str(diag.get("message", "")).replace("\n", " ")
        m = re.search(r"depends on axioms:\s*\[(.+?)\]", msg)
        if m:
            axioms.extend(a.strip() for a in m.group(1).split(",") if a.strip())
    return axioms


def _classify_axioms(axioms: list[str]) -> tuple[str, list[str]]:
    if _mcp_classify_axioms is not None:
        return _mcp_classify_axioms(axioms)
    non_standard = [a for a in axioms if a not in STANDARD_AXIOMS]
    if any(a in INCOMPLETE_AXIOMS for a in axioms):
        return "incomplete", non_standard
    if any(a in NATIVE_AXIOMS or NATIVE_DECIDE_RE.search(a) for a in axioms):
        return "native", non_standard
    if non_standard:
        return "custom", non_standard
    return "standard", non_standard


def _bound(text: str, limit: int = 1200) -> str:
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[: limit - 1] + "…"


def _extract_try_this(message: str) -> str | None:
    m = re.search(r"Try this:\s*(.+)", message)
    if not m:
        return None
    return _bound(m.group(1).strip(), 180)


def _normalize_rel(lake_root: Path, file_path: str) -> str:
    p = Path(file_path)
    if p.is_absolute():
        rel = p.resolve().relative_to(lake_root.resolve())
        return rel.as_posix()
    return file_path.replace("\\", "/").lstrip("./")


def _build_attempt_text(
    lines: list[str], line_1based: int, tactic: str
) -> tuple[str, int, int]:
    """Replace the target line's body (or sorry/placeholder) with `tactic` preserving indent."""
    idx = max(0, min(line_1based - 1, len(lines) - 1)) if lines else 0
    raw_line = lines[idx] if lines else ""
    if raw_line.strip():
        indent_len = len(raw_line) - len(raw_line.lstrip(" \t"))
        indent = raw_line[:indent_len]
    else:
        indent = ""
        for prev_i in range(idx - 1, -1, -1):
            if lines[prev_i].strip():
                p_len = len(lines[prev_i]) - len(lines[prev_i].lstrip(" \t"))
                indent = lines[prev_i][:p_len]
                break
        indent_len = len(indent)

    # If the line ends with `:= by sorry` or contains standalone `sorry`, replace only `sorry`
    m_sorry = re.search(r"\bsorry\b", raw_line)
    tactic_lines = tactic.rstrip("\n").split("\n") or [""]
    if m_sorry and m_sorry.start() > indent_len:
        prefix = raw_line[: m_sorry.start()]
        suffix = raw_line[m_sorry.end() :]
        col_indent = " " * len(prefix)
        if len(tactic_lines) == 1:
            replaced = [prefix + tactic_lines[0] + suffix]
        else:
            replaced = [
                prefix + tactic_lines[0],
                *[col_indent + part for part in tactic_lines[1:-1]],
                col_indent + tactic_lines[-1] + suffix,
            ]
    else:
        replaced = [indent + part for part in tactic_lines]

    new_lines = lines[:idx] + replaced + lines[idx + 1 :]
    goal_line_0 = idx + len(replaced) - 1
    goal_col_0 = len(replaced[-1])
    return "\n".join(new_lines) + "\n", goal_line_0, goal_col_0


@dataclass
class WorkspaceSlot:
    root: Path
    client: AsyncLeanLSPClient
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    opened: set[str] = field(default_factory=set)
    scratch_pool: ScratchPool | None = None
    last_used: float = field(default_factory=time.monotonic)

    def get_scratch_pool(self) -> ScratchPool:
        if self.scratch_pool is None:
            self.scratch_pool = ScratchPool(self.client, header="", size=3)
        return self.scratch_pool

    async def close_resources(self) -> None:
        if self.scratch_pool is not None:
            try:
                await self.scratch_pool.close()
            except Exception:
                pass
            self.scratch_pool = None
        try:
            await self.client.close()
        except Exception:
            pass


class LeanWorkspaceHub:
    def __init__(self) -> None:
        self._slots: dict[str, WorkspaceSlot] = {}
        self._hub_lock = asyncio.Lock()

    async def get_slot(self, lake_root: str) -> WorkspaceSlot:
        resolved = Path(lake_root).resolve()
        key = str(resolved).lower() if os.name == "nt" else str(resolved)
        async with self._hub_lock:
            slot = self._slots.get(key)
            if slot is not None and slot.client.alive:
                slot.last_used = time.monotonic()
                return slot
            if slot is not None:
                await slot.close_resources()
                self._slots.pop(key, None)

            while len(self._slots) >= MAX_WORKSPACES:
                oldest_key = min(
                    self._slots.keys(), key=lambda k: self._slots[k].last_used
                )
                old_slot = self._slots.pop(oldest_key)
                await old_slot.close_resources()

            client = AsyncLeanLSPClient(
                str(resolved),
                max_workers=MAX_OPEN_WORKERS,
                request_timeout=120.0,
                report_delay_ms=0,
            )
            await client.start()
            slot = WorkspaceSlot(root=resolved, client=client)
            self._slots[key] = slot
            return slot

    async def close_all(self) -> None:
        async with self._hub_lock:
            for slot in list(self._slots.values()):
                await slot.close_resources()
            self._slots.clear()


HUB = LeanWorkspaceHub()


async def _run_incremental_lake_build(
    lake_root: Path, modules: list[str], timeout_s: float
) -> tuple[bool, bool, bool, str]:
    """Run incremental `lake build <modules...>`.

    Returns: (ok, busy, timed_out, tail_output)
    """
    if not modules:
        return True, False, False, ""
    cmd = ["lake", "build", *modules]
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        cwd=str(lake_root),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    try:
        raw, _ = await asyncio.wait_for(proc.communicate(), timeout=max(1.0, timeout_s))
        text = raw.decode("utf-8", errors="replace")
        busy = bool(re.search(r"waiting for lock|lock held by|another lake", text, re.I))
        return proc.returncode == 0, busy, False, text[-2000:]
    except asyncio.TimeoutError:
        try:
            proc.terminate()
            await asyncio.wait_for(proc.wait(), timeout=2.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        return False, True, True, "lake build timed out within write-feedback budget"


async def _fetch_goal_near(
    client: AsyncLeanLSPClient,
    rel: str,
    lines: list[str],
    line_0: int,
    col_0: int,
) -> list[str]:
    """Query `client.goal` at the diagnostic location, falling back to line end / start."""
    candidates: list[tuple[int, int]] = [(line_0, col_0)]
    if 0 <= line_0 < len(lines):
        raw = lines[line_0]
        indent = len(raw) - len(raw.lstrip(" \t"))
        candidates.append((line_0, indent))
        candidates.append((line_0, len(raw)))
    seen: set[tuple[int, int]] = set()
    for l0, c0 in candidates:
        pos = (max(0, l0), max(0, c0))
        if pos in seen:
            continue
        seen.add(pos)
        try:
            res = await asyncio.wait_for(
                client.goal(rel, pos[0], pos[1], fresh=True), timeout=2.5
            )
            if res and res.status == "goals" and res.goals:
                return [_bound(g, 700) for g in res.goals[:3]]
        except Exception:
            continue
    return []


async def handle_check_after_write(req: dict[str, Any]) -> dict[str, Any]:
    t0 = time.monotonic()
    lake_root = Path(req["lakeRoot"]).resolve()
    changed_raw = req.get("changedFiles") or []
    upstream_modules = [str(m) for m in (req.get("upstreamModules") or []) if m]
    upstream_files = {
        _normalize_rel(lake_root, f) for f in (req.get("upstreamFiles") or [])
    }
    max_goals = max(1, min(16, int(req.get("maxGoals", 6))))
    timeout_s = max(2.0, min(60.0, float(req.get("timeoutMs", 12000)) / 1000.0))

    changed = [_normalize_rel(lake_root, f) for f in changed_raw]
    slot = await HUB.get_slot(str(lake_root))

    async with slot.lock:
        slot.last_used = time.monotonic()
        mode = "warm_lsp"
        external_busy = False
        timed_out = False
        upstream_failed = False
        build_output = ""

        # Lane B: multi-file DAG incremental .olean refresh when upstream modules changed
        if len(changed) > 1 and upstream_modules:
            mode = "dag_incremental_plus_lsp"
            build_budget = min(timeout_s * 0.65, 12.0)
            ok, busy, b_to, build_output = await _run_incremental_lake_build(
                lake_root, upstream_modules, build_budget
            )
            if busy:
                external_busy = True
            if b_to:
                timed_out = True
            if not ok:
                upstream_failed = True

        file_reports: list[dict[str, Any]] = []
        goals_fetched = 0

        for rel in changed:
            remaining = timeout_s - (time.monotonic() - t0)
            if remaining <= 0.4:
                timed_out = True
                file_reports.append(
                    {
                        "path": rel,
                        "verdict": "SKIPPED_BUDGET",
                        "errors": 0,
                        "sorries": 0,
                        "linters": 0,
                        "items": [],
                    }
                )
                continue

            # If upstream build failed, avoid flooding model with cascading errors on downstream files
            if upstream_failed and upstream_files and rel not in upstream_files:
                file_reports.append(
                    {
                        "path": rel,
                        "verdict": "BLOCKED_BY_UPSTREAM",
                        "errors": 0,
                        "sorries": 0,
                        "linters": 0,
                        "items": [],
                    }
                )
                continue

            abs_path = lake_root / rel
            if not abs_path.is_file():
                continue
            disk_text = abs_path.read_text(encoding="utf-8", errors="replace")
            lines = disk_text.splitlines()

            try:
                if rel in slot.opened:
                    if mode == "dag_incremental_plus_lsp":
                        await slot.client.restart_file(rel, wait=False)
                    else:
                        await slot.client.reload_from_disk(rel, wait=False)
                else:
                    await slot.client.open(rel, wait=False)
                    slot.opened.add(rel)

                report = await slot.client.diagnostics(
                    rel,
                    fresh=True,
                    timeout=max(1.5, remaining),
                    partial_ok=True,
                )
            except asyncio.TimeoutError:
                timed_out = True
                file_reports.append(
                    {
                        "path": rel,
                        "verdict": "PARTIAL",
                        "errors": 0,
                        "sorries": 0,
                        "linters": 0,
                        "items": [],
                    }
                )
                continue
            except LeanClientError as exc:
                file_reports.append(
                    {
                        "path": rel,
                        "verdict": "LSP_ERROR",
                        "errors": 1,
                        "sorries": 0,
                        "linters": 0,
                        "items": [
                            {
                                "line": 1,
                                "column": 1,
                                "severity": "error",
                                "category": "lsp",
                                "message": _bound(str(exc), 400),
                            }
                        ],
                    }
                )
                continue

            if report.partial:
                timed_out = True

            errors = 0
            sorries = 0
            linters = 0
            suggestions: list[dict[str, Any]] = []
            items: list[dict[str, Any]] = []
            seen: set[tuple[str, int, int, str]] = set()

            for diag in report.items:
                rng = diag.get("fullRange") or diag.get("range")
                if not rng:
                    continue
                start = rng.get("start") or {}
                l0 = int(start.get("line", 0))
                c0 = int(start.get("character", 0))
                sev_num = int(diag.get("severity", 1))
                sev = DIAG_SEVERITY.get(sev_num, "info")
                full_msg = str(diag.get("message", ""))
                cat = _classify_category(sev, full_msg)
                ident = (sev, l0, c0, full_msg)
                if ident in seen:
                    continue
                seen.add(ident)

                if cat == "linter":
                    linters += 1
                    continue
                if cat == "suggestion":
                    try_this = _extract_try_this(full_msg)
                    if try_this and len(suggestions) < 4:
                        suggestions.append({"line": l0 + 1, "suggestion": try_this})
                    continue

                if cat == "sorry":
                    sorries += 1
                elif sev == "error":
                    errors += 1
                else:
                    # Non-blocking info/warning beyond sorry/suggestion: keep concise
                    continue

                raw_tags = diag.get("leanTags") or []
                tag_names = [LEAN_TAGS.get(t, str(t)) for t in raw_tags]
                item: dict[str, Any] = {
                    "line": l0 + 1,
                    "column": c0 + 1,
                    "severity": sev,
                    "category": "unsolvedGoals"
                    if "unsolvedGoals" in tag_names
                    else cat,
                    "message": _bound(full_msg, 500),
                }
                hint = _diag_hint(sev, full_msg)
                if hint:
                    item["hint"] = hint

                want_goal = (
                    goals_fetched < max_goals
                    and (time.monotonic() - t0) < timeout_s - 0.5
                    and (
                        cat == "sorry"
                        or "unsolvedGoals" in tag_names
                        or "unsolved goals" in full_msg
                        or sev == "error"
                    )
                )
                if want_goal:
                    goals = await _fetch_goal_near(slot.client, rel, lines, l0, c0)
                    if goals:
                        item["goals"] = goals
                        goals_fetched += 1

                if len(items) < 12:
                    items.append(item)

            if report.partial:
                verdict = "PARTIAL"
            elif errors > 0 or report.fatal_error:
                verdict = "ERRORS"
            elif sorries > 0:
                verdict = "SORRY"
            else:
                verdict = "PROVED"

            file_reports.append(
                {
                    "path": rel,
                    "verdict": verdict,
                    "errors": errors,
                    "sorries": sorries,
                    "linters": linters,
                    "suggestions": suggestions,
                    "items": items,
                }
            )

        return {
            "ok": True,
            "mode": mode,
            "elapsedMs": round((time.monotonic() - t0) * 1000),
            "externalBuildBusy": external_busy,
            "timedOut": timed_out,
            "upstreamBuildFailed": upstream_failed,
            **({"buildOutputTail": _bound(build_output, 800)} if upstream_failed and build_output else {}),
            "files": file_reports,
        }


async def handle_eval_symbol(req: dict[str, Any]) -> dict[str, Any]:
    t0 = time.monotonic()
    lake_root = Path(req["lakeRoot"]).resolve()
    rel = _normalize_rel(lake_root, req["relPath"])
    abs_path = lake_root / rel
    if not abs_path.is_file():
        return {"ok": False, "status": "environment_error", "error": f"File not found: {rel}"}

    raw_bytes = abs_path.read_bytes()
    actual_hash = hashlib.sha256(raw_bytes).hexdigest()
    expected_hash = req.get("sourceHash")
    if expected_hash and actual_hash != expected_hash:
        return {"ok": False, "status": "source_changed", "error": "Target changed on disk before evaluation"}

    text = raw_bytes.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    lines = text.splitlines()

    symbol = str(req.get("symbol") or "").strip()
    short_symbol = symbol.rsplit(".", 1)[-1] if "." in symbol else symbol
    start_line = max(1, int(req.get("startLine") or 1))
    end_line = max(start_line, min(len(lines), int(req.get("endLine") or len(lines))))
    mode = str(req.get("mode") or "axioms")
    timeout_s = max(2.0, min(1800.0, float(req.get("timeoutMs", 1800000)) / 1000.0))

    slot = await HUB.get_slot(str(lake_root))
    async with slot.lock:
        slot.last_used = time.monotonic()
        if mode == "tactics":
            tactics = [str(t) for t in (req.get("tactics") or []) if str(t).strip()]
            if not tactics:
                return {"ok": False, "status": "invalid_arguments", "error": "tactics list is empty"}
            target_line = req.get("line")
            if target_line is not None:
                target_line = max(1, min(len(lines), int(target_line)))
            else:
                # Auto-locate first `sorry` or `?_` inside symbol range
                found = None
                for ln in range(start_line, end_line + 1):
                    if re.search(r"\b(sorry|admit)\b|\?_", lines[ln - 1]):
                        found = ln
                        break
                target_line = found or end_line

            prepared = [_build_attempt_text(lines, target_line, tac) for tac in tactics]
            pool = slot.get_scratch_pool()
            trials = await pool.run_texts(
                [p[0] for p in prepared],
                want_goal_at=[(p[1], p[2]) for p in prepared],
                timeout=timeout_s,
            )

            attempts: list[dict[str, Any]] = []
            winning_tactic: str | None = None
            for tac, (_, goal_l0, _), trial in zip(tactics, prepared, trials):
                sym_errors: list[str] = []
                for d in trial.diagnostics.items:
                    if int(d.get("severity", 1)) != 1:
                        continue
                    d_line = int((d.get("range") or {}).get("start", {}).get("line", 0)) + 1
                    if start_line <= d_line <= end_line + max(4, tac.count("\n") + 2):
                        sym_errors.append(_bound(str(d.get("message", "")), 300))
                goals = (
                    [_bound(g, 500) for g in trial.goal.goals]
                    if trial.goal and trial.goal.status == "goals"
                    else []
                )
                solved = (
                    len(sym_errors) == 0
                    and len(goals) == 0
                    and (trial.goal is None or trial.goal.status in ("complete", "no_goal"))
                )
                if solved and winning_tactic is None:
                    winning_tactic = tac
                attempts.append(
                    {
                        "tactic": tac,
                        "solved": solved,
                        "remainingGoals": goals,
                        "errors": sym_errors[:4],
                    }
                )

            return {
                "ok": True,
                "status": "passed" if winning_tactic is not None else "test_failed",
                "durationMs": round((time.monotonic() - t0) * 1000),
                "checks": {
                    "passed": sum(1 for a in attempts if a["solved"]),
                    "failed": sum(1 for a in attempts if not a["solved"]),
                },
                "value": {
                    "mode": "tactics",
                    "line": target_line,
                    "winningTactic": winning_tactic,
                    "attempts": attempts,
                },
            }

        if mode == "eval":
            setup = str(req.get("setup") or "").strip()
            if not setup:
                return {"ok": False, "status": "invalid_arguments", "error": "setup expression required for eval mode"}
            cmd_line = setup if setup.startswith("#") else f"#eval {setup}"
            probe_lines = lines[:end_line] + [cmd_line] + lines[end_line:]
            probe_line_0 = end_line
            pool = slot.get_scratch_pool()
            trials = await pool.run_texts(["\n".join(probe_lines) + "\n"], timeout=timeout_s)
            diags = trials[0].diagnostics.items if trials else []
            errors = [
                _bound(str(d.get("message", "")), 500)
                for d in diags
                if int(d.get("severity", 1)) == 1
                and int((d.get("range") or {}).get("start", {}).get("line", 0)) >= probe_line_0
            ]
            infos = [
                _bound(str(d.get("message", "")), 1200)
                for d in diags
                if int(d.get("severity", 1)) == 3
                and int((d.get("range") or {}).get("start", {}).get("line", 0)) >= probe_line_0
            ]
            if errors:
                return {
                    "ok": True,
                    "status": "compile_error",
                    "durationMs": round((time.monotonic() - t0) * 1000),
                    "error": {"message": "; ".join(errors[:3])},
                }
            return {
                "ok": True,
                "status": "returned",
                "durationMs": round((time.monotonic() - t0) * 1000),
                "value": {"mode": "eval", "command": cmd_line, "output": "\n".join(infos)},
            }

        # Default mode: "axioms" — check elaborated type + #print axioms inside the exact symbol scope
        probe_block = [f"#check @{short_symbol}", f"#print axioms {short_symbol}"]
        probe_start_0 = end_line
        probe_lines = lines[:end_line] + probe_block + lines[end_line:]
        pool = slot.get_scratch_pool()
        trials = await pool.run_texts(["\n".join(probe_lines) + "\n"], timeout=timeout_s)

        diags = trials[0].diagnostics.items if trials else []
        probe_diags = [
            d
            for d in diags
            if int((d.get("range") or {}).get("start", {}).get("line", 0)) >= probe_start_0
        ]
        symbol_errors = [
            _bound(str(d.get("message", "")), 400)
            for d in diags
            if int(d.get("severity", 1)) == 1
            and start_line - 1 <= int((d.get("range") or {}).get("start", {}).get("line", 0)) <= probe_start_0 + 2
        ]
        if symbol_errors:
            return {
                "ok": True,
                "status": "compile_error",
                "durationMs": round((time.monotonic() - t0) * 1000),
                "error": {"message": "; ".join(symbol_errors[:3])},
            }

        axioms = _parse_axioms(probe_diags)
        verdict, non_standard = _classify_axioms(axioms)
        checked_type = None
        for d in probe_diags:
            if int(d.get("severity", 1)) == 3:
                msg = str(d.get("message", ""))
                if "depends on axioms:" not in msg and "does not depend on any axioms" not in msg:
                    checked_type = _bound(msg, 600)
                    break

        is_passed = verdict == "standard"
        status = "passed" if is_passed else ("incomplete" if verdict == "incomplete" else "non_standard_axioms")
        return {
            "ok": True,
            "status": status,
            "durationMs": round((time.monotonic() - t0) * 1000),
            "checks": {"passed": 1 if is_passed else 0, "failed": 0 if is_passed else 1},
            "value": {
                "mode": "axioms",
                "symbol": symbol,
                "type": checked_type,
                "axioms": axioms,
                "axiomVerdict": verdict,
                "nonStandardAxioms": non_standard,
            },
            **(
                {"error": {"message": f"Non-standard axioms ({verdict}): {', '.join(non_standard) or 'sorryAx'}"}}
                if not is_passed
                else {}
            ),
        }


async def dispatch(req: dict[str, Any]) -> dict[str, Any]:
    op = req.get("op")
    if op == "ping":
        return {"ok": True, "pong": True, "hasLspMcpHelpers": HAS_LSP_MCP_HELPERS}
    if op == "check_after_write":
        return await handle_check_after_write(req)
    if op == "eval_symbol":
        return await handle_eval_symbol(req)
    if op == "shutdown":
        await HUB.close_all()
        return {"ok": True, "shutdown": True}
    return {"ok": False, "error": f"Unknown op: {op}"}


async def main() -> None:
    sys.stdout.write(
        json.dumps(
            {
                "type": "ready",
                "protocolVersion": 1,
                "backend": "leanclient-aio",
                "hasLspMcpHelpers": HAS_LSP_MCP_HELPERS,
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    sys.stdout.flush()

    loop = asyncio.get_running_loop()
    try:
        while True:
            raw = await loop.run_in_executor(None, sys.stdin.readline)
            if not raw:
                break
            line = raw.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get("id")
                res = await dispatch(req)
                res["id"] = req_id
                sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
                sys.stdout.flush()
                if req.get("op") == "shutdown":
                    break
            except Exception as exc:
                sys.stdout.write(
                    json.dumps(
                        {"id": req_id, "ok": False, "error": str(exc)},
                        ensure_ascii=False,
                    )
                    + "\n"
                )
                sys.stdout.flush()
    finally:
        await HUB.close_all()


if __name__ == "__main__":
    asyncio.run(main())